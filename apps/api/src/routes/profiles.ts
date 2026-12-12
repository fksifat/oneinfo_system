import QRCode from "qrcode";
import { publicProfileAvailable } from "../domain/profile-visibility.js";
import { lockPrintedStock } from "../domain/printed-stock.js";
import { adminPage } from "../domain/admin-page.js";
import { ensureProfileHandle } from "../domain/profile-handles.js";
import { profileLinkRows } from "../domain/profile-link-rows.js";
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AssignCardSchema, contactVcard, ProfileHandleSchema, CreateAdminProfileSchema, UpdateAdminProfileSchema } from "@oneinfo/contracts";
import { and, asc, eq, getTableColumns, isNull, isNotNull, notExists, or, sql } from "drizzle-orm";
import { requireOperator, optionalOperator } from "../auth.js";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { auditLogs, cardBatches, customerAccounts, companies, companyEmployees, cardActivationSecrets, cardEvents, cards, customerProfiles, orderCardAllocations, orderActivationProfiles, profileHandleAliases, profileLinks, storeOrders } from "../db/schema.js";
import { parseBody, sendCreated } from "../http.js";

export const publicProfileFields = {
  id: customerProfiles.id, handle: customerProfiles.handle, publicSlug: customerProfiles.publicSlug, displayName: customerProfiles.displayName,
  headline: customerProfiles.headline, company: customerProfiles.company, bio: customerProfiles.bio,
  phone: customerProfiles.phone, email: customerProfiles.email, website: customerProfiles.website,
  avatarUrl: customerProfiles.avatarUrl, theme: customerProfiles.theme, profileMode: customerProfiles.profileMode, modeContent: customerProfiles.modeContent,
};

async function profileWithLinks(profileId: string) {
  const [profile] = await db.select().from(customerProfiles).where(eq(customerProfiles.id, profileId)).limit(1);
  if (!profile) throw Object.assign(new Error("Profile not found"), { statusCode: 404 });
  const links = await db
    .select()
    .from(profileLinks)
    .where(eq(profileLinks.profileId, profileId))
    .orderBy(asc(profileLinks.sortOrder));
  const assignedCards = await db.select().from(cards).where(eq(cards.profileId, profileId));
  const [pending] = await db.select({ id: orderActivationProfiles.id }).from(orderActivationProfiles)
    .where(and(eq(orderActivationProfiles.profileId, profileId), isNull(orderActivationProfiles.redeemedAt)));
  return { ...profile, temporary: Boolean(pending), links, cards: assignedCards };
}

export const profileRoutes: FastifyPluginAsync = async (app) => {
  app.get("/handle/:handle", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const handle = (request.params as { handle: string }).handle.normalize("NFC");
    if (!ProfileHandleSchema.safeParse(handle).success) return reply.code(404).send({ message: "Profile not found" });
    const operator = await optionalOperator(request);
    const [profile] = await db.select(publicProfileFields).from(customerProfiles)
      .where(and(or(sql`lower(${customerProfiles.handle}) = lower(${handle})`, sql`${customerProfiles.id} in (select ${profileHandleAliases.profileId} from ${profileHandleAliases} where lower(${profileHandleAliases.handle}) = lower(${handle}))`), operator ? undefined : publicProfileAvailable()));
    if (!profile) return reply.code(404).send({ message: "Profile not found" });
    const linked = await db.select({ publicSlug: cards.publicSlug, lifecycleStatus: cards.lifecycleStatus, qcStatus: cards.qcStatus, confirmed: cardBatches.printConfirmedAt }).from(cards)
      .innerJoin(cardBatches, eq(cardBatches.id, cards.batchId)).where(eq(cards.profileId, profile.id)).orderBy(asc(cards.createdAt), asc(cards.id));
    const active = linked.find(card => card.lifecycleStatus === "ACTIVATED" && (card.qcStatus === "PASSED" && card.confirmed));
    const links = await db.select({ id: profileLinks.id, label: profileLinks.label, url: profileLinks.url, sortOrder: profileLinks.sortOrder }).from(profileLinks)
      .where(and(eq(profileLinks.profileId, profile.id), eq(profileLinks.active, true))).orderBy(asc(profileLinks.sortOrder));
    const [cardOwner] = active
      ? await db.select({ active: customerAccounts.active })
          .from(cards)
          .leftJoin(companies, eq(cards.companyId, companies.id))
          .leftJoin(customerAccounts, or(eq(cards.customerAccountId, customerAccounts.id), eq(companies.ownerAccountId, customerAccounts.id)))
          .where(eq(cards.publicSlug, active.publicSlug))
          .limit(1)
      : [];
    return {
      status: "PROFILE" as const,
      profile,
      links,
      cardSlug: active?.publicSlug ?? null,
      canShareContact: active ? cardOwner?.active === true : false,
      crmEnabled: Boolean(config.CRM_LEAD_WEBHOOK_URL),
    };
  });

  app.get("/public/:slug/contact.vcf", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const [profile] = await db.select(publicProfileFields).from(customerProfiles)
      .where(and(eq(customerProfiles.publicSlug, slug), publicProfileAvailable())).limit(1);
    if (!profile) throw Object.assign(new Error("Published profile not found"), { statusCode: 404 });
    return reply.header("Cache-Control", "no-store").header("Content-Disposition", "inline; filename=contact.vcf")
      .type("text/vcard; charset=utf-8").send(contactVcard(profile));
  });

  app.get("/public/:slug/qr.png", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const [profile] = await db.select({ publicSlug: customerProfiles.publicSlug, handle: customerProfiles.handle, domain: companies.domain }).from(customerProfiles)
      .leftJoin(companyEmployees, eq(companyEmployees.profileId, customerProfiles.id))
      .leftJoin(companies, eq(companies.id, companyEmployees.companyId))
      .where(and(eq(customerProfiles.publicSlug, slug), publicProfileAvailable())).limit(1);
    if (!profile) throw Object.assign(new Error("Published profile not found"), { statusCode: 404 });
    const url = profile.domain ? new URL("/team", `https://${profile.domain}`) : new URL(profile.handle ? `/${profile.handle}` : "/", config.PUBLIC_CARD_BASE_URL);
    if (profile.domain || !profile.handle) url.searchParams.set("profile", slug);
    const png = await QRCode.toBuffer(url.href, { margin: 2, width: 360 });
    return reply.type("image/png").send(png);
  });

  app.get("/public/:slug", async (request) => {
    const { slug } = request.params as { slug: string };
    const operator = await optionalOperator(request);
    const [profile] = await db
      .select(publicProfileFields)
      .from(customerProfiles)
      .where(and(eq(customerProfiles.publicSlug, slug), operator ? undefined : publicProfileAvailable()))
      .limit(1);
    if (!profile) throw Object.assign(new Error("Published profile not found"), { statusCode: 404 });
    const links = await db
      .select({ id: profileLinks.id, label: profileLinks.label, url: profileLinks.url, sortOrder: profileLinks.sortOrder })
      .from(profileLinks)
      .where(and(eq(profileLinks.profileId, profile.id), eq(profileLinks.active, true)))
      .orderBy(asc(profileLinks.sortOrder));
    return { profile, links };
  });

  app.get("/card/:cardSlug", async (request) => {
    const { cardSlug } = request.params as { cardSlug: string };
    const [result] = await db
      .select({ profile: publicProfileFields, card: { publicSlug: cards.publicSlug, canonicalUrl: cards.canonicalUrl } })
      .from(cards)
      .innerJoin(customerProfiles, eq(customerProfiles.id, cards.profileId))
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id))
      .where(and(eq(cards.publicSlug, cardSlug), eq(cards.lifecycleStatus, "ACTIVATED"), eq(cards.qcStatus, "PASSED"),
        isNotNull(cardBatches.printConfirmedAt), publicProfileAvailable()))
      .limit(1);
    if (!result) throw Object.assign(new Error("Active card profile not found"), { statusCode: 404 });
    const links = await db
      .select({ id: profileLinks.id, label: profileLinks.label, url: profileLinks.url, sortOrder: profileLinks.sortOrder })
      .from(profileLinks)
      .where(and(eq(profileLinks.profileId, result.profile.id), eq(profileLinks.active, true)))
      .orderBy(asc(profileLinks.sortOrder));
    return { ...result, links };
  });

  app.get("/", async (request) => {
    await requireOperator(request, ["SUPER_ADMIN", "AUDITOR"]);
    const { page, query } = adminPage(request.query);
    const { visibility } = parseBody(z.object({ visibility: z.literal("draft").optional() }), request.query);
    const cancelledOrderDraft = db.select({ id: orderActivationProfiles.id }).from(orderActivationProfiles)
      .innerJoin(storeOrders, eq(storeOrders.id, orderActivationProfiles.orderId))
      .where(and(eq(orderActivationProfiles.profileId, customerProfiles.id), isNull(orderActivationProfiles.redeemedAt), isNotNull(storeOrders.cancelledAt)));
    const profiles = await db.select({ ...getTableColumns(customerProfiles), temporary: sql<boolean>`exists (select 1 from ${orderActivationProfiles} p where p.profile_id = ${customerProfiles.id} and p.redeemed_at is null)` }).from(customerProfiles).where(and(
      visibility ? eq(customerProfiles.published, false) : undefined,
      or(eq(customerProfiles.published, true), notExists(cancelledOrderDraft)),
      sql`position(lower(${query}) in lower(${customerProfiles.displayName} || ' ' || ${customerProfiles.company} || ' ' || ${customerProfiles.publicSlug} || ' ' || coalesce(${customerProfiles.handle}, '') || ' ' || ${customerProfiles.email})) > 0`))
      .orderBy(asc(customerProfiles.displayName), asc(customerProfiles.id)).limit(101).offset((page - 1) * 100);
    return { items: profiles.slice(0, 100), hasMore: profiles.length > 100 };
  });

  app.get("/:profileId", async (request) => {
    await requireOperator(request, ["SUPER_ADMIN", "AUDITOR"]);
    const { profileId } = request.params as { profileId: string };
    return profileWithLinks(profileId);
  });

  app.post("/", async (request, reply) => {
    const operator = await requireOperator(request, ["SUPER_ADMIN"]);
    const input = parseBody(CreateAdminProfileSchema, request.body);
    const { links, modeContent, ...profileData } = input;
    const profileId = randomUUID();
    const { rows, linkPlatforms } = profileLinkRows(profileId, links);
    const profile = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(customerProfiles)
        .values({ ...profileData, id: profileId, ownerOperatorId: operator.operatorId,
          modeContent: linkPlatforms.length ? { ...modeContent, linkPlatforms } : modeContent })
        .returning();
      if (!created) throw new Error("Profile could not be created");
      await ensureProfileHandle(tx, created.id, created.displayName);
      if (rows.length) await tx.insert(profileLinks).values(rows);
      await tx.insert(auditLogs).values({
        actorId: operator.operatorId,
        action: "PROFILE_CREATED",
        targetType: "customer_profile",
        targetId: created.id,
        requestId: request.id,
      });
      return created;
    });
    return sendCreated(reply, { ...(await profileWithLinks(profile.id)) });
  });

  app.patch("/:profileId", async (request) => {
    const operator = await requireOperator(request, ["SUPER_ADMIN"]);
    const { profileId } = request.params as { profileId: string };
    const parsed = parseBody(UpdateAdminProfileSchema, request.body);
    // Zod defaults belong to creation; a PATCH must only update supplied fields.
    const input = Object.fromEntries(Object.entries(parsed).filter(([key]) => Object.hasOwn(request.body as object, key))) as typeof parsed;
    const { links, modeContent, ...profileData } = input;
    const linkUpdate = links ? profileLinkRows(profileId, links) : undefined;
    const modeUpdate = linkUpdate ? { ...modeContent, linkPlatforms: linkUpdate.linkPlatforms } : modeContent;
    const [existing] = await db.select().from(customerProfiles).where(eq(customerProfiles.id, profileId)).limit(1);
    if (!existing) throw Object.assign(new Error("Profile not found"), { statusCode: 404 });

    await db.transaction(async (tx) => {
      await lockPrintedStock(tx);
      const [pending] = await tx.select().from(orderActivationProfiles).where(and(eq(orderActivationProfiles.profileId, profileId), isNull(orderActivationProfiles.redeemedAt)));
      if (pending && profileData.published) throw Object.assign(new Error("The client must activate this temporary profile with their secret code first."), { statusCode: 409 });
      if (Object.keys(profileData).length || modeUpdate) {
        await tx.update(customerProfiles).set({
          ...profileData,
          modeContent: modeUpdate ? sql`${customerProfiles.modeContent} || ${JSON.stringify(modeUpdate)}::jsonb` : undefined,
          updatedAt: new Date(),
        }).where(eq(customerProfiles.id, profileId));
      }
      if (linkUpdate) {
        await tx.delete(profileLinks).where(eq(profileLinks.profileId, profileId));
        if (linkUpdate.rows.length) await tx.insert(profileLinks).values(linkUpdate.rows);
      }
      await tx.insert(auditLogs).values({
        actorId: operator.operatorId,
        action: "PROFILE_UPDATED",
        targetType: "customer_profile",
        targetId: profileId,
        requestId: request.id,
        metadata: { published: profileData.published ?? existing.published },
      });
    });
    return profileWithLinks(profileId);
  });

  app.post("/:profileId/assign-card", async (request) => {
    const operator = await requireOperator(request, ["SUPER_ADMIN", "INVENTORY_MANAGER"]);
    const { profileId } = request.params as { profileId: string };
    const input = parseBody(AssignCardSchema, request.body);
    const [profile] = await db.select().from(customerProfiles).where(eq(customerProfiles.id, profileId)).limit(1);
    const [card] = await db.select().from(cards).where(eq(cards.id, input.cardId)).limit(1);
    if (!profile || !card) throw Object.assign(new Error("Profile or card not found"), { statusCode: 404 });
    if (card.qcStatus !== "PASSED") {
      throw Object.assign(new Error("Only QC-passed cards can be assigned to a client profile"), { statusCode: 409 });
    }

    await db.transaction(async (tx) => {
      await lockPrintedStock(tx);
      const [pending] = await tx.select().from(orderActivationProfiles).where(eq(orderActivationProfiles.profileId, profileId));
      const [owner] = await tx.select().from(customerAccounts).where(eq(customerAccounts.profileId, profileId));
      const [employee] = await tx.select().from(companyEmployees).where(eq(companyEmployees.profileId, profileId));
      if (pending || owner || employee) throw Object.assign(new Error("Use client or company activation for this owned profile."), { statusCode: 409 });
      const [current] = await tx.select().from(cards).where(eq(cards.id, card.id)).for("update");
      const [activation] = await tx.select().from(cardActivationSecrets).where(eq(cardActivationSecrets.cardId, card.id));
      if (current?.isPromotional || current?.customerAccountId || current?.companyId || activation) throw Object.assign(new Error("This card uses client or company activation. Use its assigned workflow."), { statusCode: 409 });
      if (current?.profileId === profileId && current.lifecycleStatus === "ACTIVATED") return;
      const [allocation] = await tx.select({ id: orderCardAllocations.id }).from(orderCardAllocations).where(eq(orderCardAllocations.cardId, card.id)).limit(1);
      const [batch] = await tx.select({ confirmed: cardBatches.printConfirmedAt }).from(cardBatches).where(eq(cardBatches.id, card.batchId)).limit(1);
      if (allocation || !batch?.confirmed || current?.inventoryStatus !== "SALEABLE") throw Object.assign(new Error("Use confirmed, unreserved stock. Cards reserved for orders must use client activation."), { statusCode: 409 });
      const [assigned] = await tx.update(cards).set({ profileId, lifecycleStatus: "ACTIVATED", inventoryStatus: "RESERVED", updatedAt: new Date() })
        .where(and(eq(cards.id, card.id), isNull(cards.profileId), eq(cards.qcStatus, "PASSED"), eq(cards.lifecycleStatus, "QC_PASSED"))).returning();
      if (!assigned) throw Object.assign(new Error("Card is already assigned or is not available for activation"), { statusCode: 409 });
      await tx.insert(cardEvents).values({
        cardId: card.id,
        eventType: "PROFILE_ASSIGNED",
        previousState: card.lifecycleStatus,
        newState: "ACTIVATED",
        actorId: operator.operatorId,
        metadata: { profileId },
      });
      await tx.insert(auditLogs).values({
        actorId: operator.operatorId,
        action: "CARD_ASSIGNED_TO_PROFILE",
        targetType: "card",
        targetId: card.id,
        requestId: request.id,
        metadata: { profileId },
      });
    });
    return profileWithLinks(profileId);
  });
};

import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { customerProfiles, profileHandleAliases } from "../db/schema.js";

const reserved = new Set(["admin", "api", "c", "team", "health", "assets", "dashboard", "index", "products", "arisepay", "robots", "sitemap", "favicon"]);
export function profileHandleBase(name: string) {
  const cleaned = name.normalize("NFKD").replace(/([A-Za-z])\p{M}+/gu, "$1")
    .replace(/[^\p{L}\p{M}\p{N}]/gu, "").normalize("NFC").replace(/^\p{M}+/u, "");
  const base = Array.from(cleaned).slice(0, 48).join("") || "Oneinfo";
  return reserved.has(base.toLowerCase()) ? `${base}Profile` : base;
}

// Named handles stay stable; repaired Bengali fallback links remain available as aliases.
export async function ensureProfileHandle(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], profileId: string, name: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('oneinfo-profile-handles', 0))`);
  const [profile] = await tx.select({ handle: customerProfiles.handle }).from(customerProfiles).where(eq(customerProfiles.id, profileId));
  if (!profile) throw Object.assign(new Error("Profile not found"), { statusCode: 404 });
  const base = profileHandleBase(name);
  if (profile.handle && !(/^Oneinfo\d*$/i.test(profile.handle) && /\p{Script=Bengali}/u.test(name) && base !== "Oneinfo")) return profile.handle;
  let handle = base;
  for (let suffix = 2; ; suffix++) {
    const [used] = await tx.select({ id: customerProfiles.id }).from(customerProfiles).where(sql`lower(${customerProfiles.handle}) = lower(${handle})`).limit(1);
    const [alias] = await tx.select({ profileId: profileHandleAliases.profileId }).from(profileHandleAliases)
      .where(sql`lower(${profileHandleAliases.handle}) = lower(${handle})`).limit(1);
    if ((!used || used.id === profileId) && (!alias || alias.profileId === profileId)) break;
    handle = `${base}${suffix}`;
  }
  if (profile.handle && profile.handle !== handle) {
    const [alias] = await tx.select().from(profileHandleAliases).where(sql`lower(${profileHandleAliases.handle}) = lower(${profile.handle})`).limit(1);
    if (alias && alias.profileId !== profileId) throw Object.assign(new Error("The old profile link is already in use"), { statusCode: 409 });
    if (!alias) await tx.insert(profileHandleAliases).values({ handle: profile.handle, profileId });
  }
  await tx.update(customerProfiles).set({ handle }).where(eq(customerProfiles.id, profileId));
  return handle;
}

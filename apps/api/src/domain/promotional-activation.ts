import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { promotionalEmailChallenges } from "../db/schema.js";
import { universalCodeCard } from "./order-activation.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const promotionalCodeHash = (id: string, version: string, code: string) =>
  createHmac("sha256", config.JWT_SECRET).update(`promo-email:${id}:${version}:${code}`).digest("hex");

export async function promotionalClaimable(tx: Tx, cardId: string, challengeId: string, version: string, email?: string) {
  const card = await universalCodeCard(tx, cardId);
  const [challenge] = await tx.select().from(promotionalEmailChallenges).where(and(eq(promotionalEmailChallenges.id, challengeId),
    eq(promotionalEmailChallenges.cardId, cardId), eq(promotionalEmailChallenges.version, version))).for("update");
  if (!card.isPromotional || !challenge?.verifiedAt || challenge.consumedAt || challenge.expiresAt.getTime() <= Date.now()) {
    throw Object.assign(new Error("Email verification expired. Scan the promotional card and verify your email again."), { statusCode: 401 });
  }
  if (email && challenge.email !== email.toLowerCase()) {
    throw Object.assign(new Error("Use the email address you verified for this promotional card."), { statusCode: 403 });
  }
  return card;
}

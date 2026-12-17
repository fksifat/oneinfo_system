import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { accountTokens } from "../db/schema.js";
import { config } from "../config.js";
import { escapeEmailHtml, renderOneinfoEmail, sendTransactionalEmail } from "./transactional-email.js";

export const accountTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export async function createAccountLink(email: string, purpose: "verify" | "reset" | "invite", details: Record<string, string> = {}) {
  const token = randomBytes(32).toString("base64url");
  await db.insert(accountTokens).values({ tokenHash: accountTokenHash(token), email, purpose, details,
    expiresAt: new Date(Date.now() + (purpose === "invite" ? 72 : 1) * 3600_000) });
  return { token, path: `/team#account/${token}` };
}

export async function sendAccountLink(email: string, purpose: "verify" | "reset" | "invite", link: Awaited<ReturnType<typeof createAccountLink>>) {
  if (!config.STOREFRONT_URL) return false;
  const url = new URL(link.path, config.STOREFRONT_URL).href;
  const expiry = purpose === "invite" ? "72 hours" : "one hour";
  const title = purpose === "invite" ? "Create your Oneinfo company account" : purpose === "reset" ? "Reset your Oneinfo password" : "Verify your Oneinfo email";
  const expiryNotice = `This link expires in ${expiry}.`;
  const ignoreNotice = "If you didn’t request a password reset, you can ignore this email.";
  const safeUrl = escapeEmailHtml(url);
  const text = purpose === "reset"
    ? `${title}\n\nChoose a new password at the Oneinfo address below.\n\n${url}\n\n${expiryNotice}\n${ignoreNotice}`
    : `${title}\n${url}\n${expiryNotice} Ignore this message if you did not request it.`;
  const html = purpose === "reset"
    ? renderOneinfoEmail({}, "", title, "Use the button below to choose a new password.", `
      <a href="${safeUrl}" style="display:inline-block;background:#123234;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Reset password</a>
      <p style="margin:16px 0 0;font-size:14px">${expiryNotice} ${ignoreNotice}</p>
      <p style="margin:20px 0 4px;color:#6b675e;font-size:13px">If the button doesn’t open, copy and paste this address into your browser.</p>
      <p dir="ltr" style="margin:0;color:#123234;font-size:13px;word-break:break-all;overflow-wrap:anywhere">${safeUrl}</p>`)
    : `<p>${title}</p><p><a href="${safeUrl}">Continue securely</a></p><p>${expiryNotice}</p>`;
  const accepted = await sendTransactionalEmail({
    to: email, subject: title, text, html, idempotencyKey: `oneinfo-account/${accountTokenHash(link.token)}`,
  });
  if (!accepted) await db.delete(accountTokens).where(eq(accountTokens.tokenHash, accountTokenHash(link.token)));
  return accepted;
}

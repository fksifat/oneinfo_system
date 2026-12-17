import { expect, it, vi } from "vitest";
import { sendAccountLink } from "../src/domain/account-tokens.js";

const sendMail = vi.hoisted(() => vi.fn());
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail }) },
}));
vi.mock("../src/config.js", () => ({
  config: {
    BREVO_SMTP_USER: "fixture@example.invalid",
    BREVO_SMTP_KEY: "fixture-key",
    ORDER_EMAIL_FROM: "Oneinfo <sender@example.invalid>",
    STOREFRONT_URL: "https://www.oneinfo.online/",
  },
}));
vi.mock("../src/db/client.js", () => ({ db: {} }));

it("sends a branded reset email with the correct action and a copyable Oneinfo address", async () => {
  const email = "customer@example.invalid";
  const token = "x".repeat(43);
  const path = `/team#account/${token}`;
  const url = `https://www.oneinfo.online${path}`;
  sendMail.mockResolvedValue({ accepted: [email] });

  expect(await sendAccountLink(email, "reset", { token, path })).toBe(true);
  expect(sendMail).toHaveBeenCalledTimes(1);
  const [message] = sendMail.mock.calls[0]!;
  expect(message.subject).toBe("Reset your Oneinfo password");
  expect(message.attachments).toEqual([
    expect.objectContaining({ cid: "oneinfo-logo@oneinfo.online", contentType: "image/png" }),
  ]);
  expect(message.html).toContain('src="cid:oneinfo-logo@oneinfo.online"');
  expect(message.html).toContain(`href="${url}"`);
  expect(message.html).toContain(">Reset password</a>");
  expect(message.html).toContain(`>${url}</p>`);
  for (const body of [message.text, message.html]) {
    expect(body).toContain(url);
    expect(body).toContain("This link expires in one hour.");
    expect(body).toContain("If you didn’t request a password reset, you can ignore this email.");
  }
});

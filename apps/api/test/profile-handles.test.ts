import { ProfileHandleSchema } from "@oneinfo/contracts";
import { describe, expect, it } from "vitest";
import { profileHandleBase } from "../src/domain/profile-handles.js";
import { qrUrl, nfcUrlFromQr } from "../src/domain/card-urls.js";
import { config } from "../src/config.js";

describe("public profile handles and source links", () => {
  it("makes compact names while protecting application routes", () => {
    expect(profileHandleBase("Sushmoy Nandi")).toBe("SushmoyNandi");
    expect(profileHandleBase("ADMIN")).toBe("ADMINProfile");
    expect(profileHandleBase("José Doe")).toBe("JoseDoe");
    expect(profileHandleBase("বাংলা")).toBe("বাংলা");
    expect(profileHandleBase("মোহাম্মদ আশরাফুল ইসলাম ভূঁইয়া রনি")).toBe("মোহাম্মদআশরাফুলইসলামভূঁইয়ারনি".normalize("NFC"));
    expect(profileHandleBase("বাংলা Studio ১২")).toBe("বাংলাStudio১২");
    expect(profileHandleBase("\u0301")).toBe("Oneinfo");
    expect(profileHandleBase("a".repeat(120))).toHaveLength(48);
  });
  it("allows native handle letters, marks and digits while rejecting URL syntax", () => {
    for (const handle of ["বাংলানাম", "বাংলা১২", "FarhanKabirSifat"]) expect(ProfileHandleSchema.safeParse(handle).success).toBe(true);
    for (const handle of ["a/b", "name.html", "%E0%A6", "<script>", "name space", "a".repeat(65)]) expect(ProfileHandleSchema.safeParse(handle).success).toBe(false);
  });
  it("separates new QR/NFC links without changing legacy or external links", () => {
    const legacy = `${config.PUBLIC_CARD_BASE_URL}/abc`;
    expect(qrUrl(legacy)).toBe(legacy);
    expect(qrUrl(`${legacy}?source=nfc`)).toBe(`${legacy}?source=qr`);
    expect(nfcUrlFromQr(`${legacy}?source=qr`)).toBe(`${legacy}?source=nfc`);
    const external = "https://example.com/abc?source=nfc";
    expect(qrUrl(external)).toBe(external);
  });
});

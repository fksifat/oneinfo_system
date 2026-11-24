import { CustomerProfileSchema, ProfileModesSchema } from "@oneinfo/contracts";
import { expect, it } from "vitest";
import { changeLinkPlatform, prepareProfileLinks, PRESET_PLATFORMS, savedLinkPlatform } from "../../control-center/src/profile-links.js";
import { detectSocialBrand, restoreStoredLinkPlatform } from "../../control-center/src/ProfileView.js";

const link = (label = "", url = "") => ({ label, url, sortOrder: 0, active: true });

it.each(PRESET_PLATFORMS)("keeps a typed URL and custom label when selecting $id", preset => {
  const original = link("My personal link", "https://iamrifat.com/path?q=abc#about");
  expect(changeLinkPlatform(original, preset.id)).toEqual({ ...original, platform: preset.id });
});

it.each(PRESET_PLATFORMS)("selects $id without filling or saving an untouched row", preset => {
  const changed = changeLinkPlatform(link(), preset.id);
  expect(changed).toEqual({ ...link(), platform: preset.id });
  expect(prepareProfileLinks([changed])).toEqual([]);
});

it.each(["", "https://"])("preserves the exact label and URL %s when switching platforms", url => {
  const original = link("X (Twitter)", url);
  expect(changeLinkPlatform(original, "globe")).toEqual({ ...original, platform: "globe" });
});

it("keeps an explicitly selected platform when its URL changes", () => {
  expect(detectSocialBrand("https://x.com/owner", "My homepage", "globe").kind).toBe("globe");
  expect(detectSocialBrand("https://instagram.com/owner", "My social link", "facebook").kind).toBe("facebook");
});

it("omits only fully empty rows, preserves active state and original ordering", () => {
  expect(prepareProfileLinks([link("", ""), { ...link(" Portfolio ", " https://iamrifat.com "), active: false }])).toEqual([
    { label: "Portfolio", url: "https://iamrifat.com", sortOrder: 1, active: false },
  ]);
});

it.each([
  ["Website", ""], ["Website", "https://"], ["Website", "iamrifat.com"],
  ["Website", "javascript:alert(1)"], ["", "https://iamrifat.com"],
])("reports a partially filled or invalid row (%s, %s) instead of dropping it", (label, url) => {
  expect(() => prepareProfileLinks([link("", ""), link(label, url)])).toThrow(/Link 2/);
});


it("sends an explicit platform with the URL unchanged, including a valid platform homepage", () => {
  const selected = changeLinkPlatform(link("My homepage", "https://x.com/"), "globe");
  const links = prepareProfileLinks([link("", ""), selected]);
  const saved = CustomerProfileSchema.parse({ displayName: "Example Owner", links });
  expect(saved.links).toEqual([{ label: "My homepage", url: "https://x.com/", sortOrder: 1, active: true, platform: "globe" }]);
});

it("restores an explicit platform only for the original saved link", () => {
  const linkId = "ad8ded36-8280-43b2-b840-a02988b90200";
  const { linkPlatforms } = ProfileModesSchema.parse({ linkPlatforms: [{ linkId, platform: "globe" }] });
  const platform = savedLinkPlatform({ id: linkId }, linkPlatforms);
  expect(detectSocialBrand("https://x.com/owner", "My homepage", platform)).toEqual({ name: "My homepage", kind: "globe" });
  expect(savedLinkPlatform({ id: "310aad96-c385-47c1-afb9-05b8545b5233" }, linkPlatforms)).toBeUndefined();
});


it.each([
  ["Portfolio", "https://portfolio.example.org/", "portfolio"],
  ["Facebook", "https://facebook.com/owner", "facebook"],
  ["Instagram", "https://instagram.com/owner", "instagram"],
  ["LinkedIn", "https://linkedin.com/in/owner", "linkedin"],
  ["GitHub", "https://github.com/owner", "github"],
  ["My repository", "https://github.com/owner", "github"],
  ["My website", "https://iamrifat.com/", undefined],
  ["My website", "https://example.org/twitter.com", undefined],
  ["", "", undefined],
])("recovers known platforms from old saved links (%s, %s)", (label, url, platform) => {
  expect(restoreStoredLinkPlatform({ label, url }, undefined)).toBe(platform);
});

it("prefers a saved choice over the legacy label and domain", () => {
  const id = "ad8ded36-8280-43b2-b840-a02988b90200";
  expect(restoreStoredLinkPlatform({ id, label: "Facebook", url: "https://facebook.com/owner" }, [
    { linkId: id, platform: "globe" },
  ])).toBe("globe");
});

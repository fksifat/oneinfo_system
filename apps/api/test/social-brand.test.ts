import { expect, it } from "vitest";
import { detectSocialBrand } from "../../control-center/src/ProfileView.js";

it.each([
  "https://iamrifat.com",
  "https://examplex.com",
  "https://myt.co.uk",
  "https://x.com.example.org",
  "https://example.org/twitter.com",
  "https://example.org/?next=https://facebook.com",
  "https://facebook.com@example.org",
  "https://github.com.example.org",
  "https://not.me",
  "https://roadmap.example.com",
  "https://example.org/artwork",
  "",
  "https://",
])("keeps an unrelated website as Website: %s", url => {
  expect(detectSocialBrand(url, "My website")).toEqual({ name: "My website", kind: "globe" });
});

it.each([
  ["https://x.com/owner", "twitter"],
  ["https://www.twitter.com/owner", "twitter"],
  ["https://t.co/abc", "twitter"],
  ["https://X.COM./owner", "twitter"],
  ["https://www.facebook.com/owner", "facebook"],
  ["https://fb.me/owner", "facebook"],
  ["https://www.instagram.com/owner", "instagram"],
  ["https://youtu.be/abc", "youtube"],
  ["https://www.linkedin.com/in/owner", "linkedin"],
  ["https://www.tiktok.com/@owner", "tiktok"],
  ["https://github.com/owner", "github"],
  ["https://t.me/owner", "telegram"],
  ["https://wa.me/8801000000000", "whatsapp"],
  ["https://maps.google.com/?q=Dhaka", "map"],
  ["https://www.google.com/maps/place/Dhaka", "map"],
  ["https://goo.gl/maps/abc", "map"],
  ["https://maps.app.goo.gl/abc", "map"],
  ["https://www.behance.net/owner", "design"],
  ["https://calendly.com/owner", "calendar"],
  ["https://open.spotify.com/artist/abc", "music"],
])("recognizes the actual platform host: %s", (url, kind) => {
  expect(detectSocialBrand(url, "My link")).toEqual({ name: "My link", kind });
});

it.each([
  ["Portfolio / Work", "portfolio"],
  ["Store / Shop", "shop"],
  ["Calendar / Meeting", "calendar"],
  ["Design (Behance / Dribbble)", "design"],
  ["X (Twitter)", "twitter"],
])("keeps label-based categories while a URL is being entered: %s", (label, kind) => {
  expect(detectSocialBrand("https://", label)).toEqual({ name: label, kind });
});

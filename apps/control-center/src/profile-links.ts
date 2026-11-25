import { HttpUrlSchema, type CustomerProfileSchema, type ProfileLinkPlatformSchema, type ProfileModesSchema } from "@oneinfo/contracts";
import type { z } from "zod";

type LinkPlatform = z.infer<typeof ProfileLinkPlatformSchema>;
type PlatformChoices = z.infer<typeof ProfileModesSchema>["linkPlatforms"];
export type EditableProfileLink = z.infer<typeof CustomerProfileSchema>["links"][number] & { id?: string };
export type ProfileLinkFields = {
  links: EditableProfileLink[];
  website: string;
  modeContent?: Pick<z.infer<typeof ProfileModesSchema>, "websiteLabel" | "websiteSortOrder"> | undefined;
};

export function savedWebsitePosition(value: ProfileLinkFields) {
  return Math.min(value.modeContent?.websiteSortOrder ?? 0, value.links.length);
}

export function savedLinkPlatform(link: { id?: string }, choices: PlatformChoices) {
  return choices?.find(choice => choice.linkId === link.id)?.platform;
}

export const PRESET_PLATFORMS = [
  { id: "facebook", shortLabel: "Facebook", label: "Facebook" },
  { id: "instagram", shortLabel: "Instagram", label: "Instagram" },
  { id: "linkedin", shortLabel: "LinkedIn", label: "LinkedIn" },
  { id: "youtube", shortLabel: "YouTube", label: "YouTube" },
  { id: "twitter", shortLabel: "X (Twitter)", label: "X (Twitter)" },
  { id: "tiktok", shortLabel: "TikTok", label: "TikTok" },
  { id: "telegram", shortLabel: "Telegram", label: "Telegram" },
  { id: "github", shortLabel: "GitHub", label: "GitHub" },
  { id: "portfolio", shortLabel: "Portfolio", label: "Portfolio / Work" },
  { id: "design", shortLabel: "Design", label: "Design (Behance / Dribbble)" },
  { id: "shop", shortLabel: "Store / Shop", label: "Store / Shop" },
  { id: "calendar", shortLabel: "Calendar", label: "Calendar / Meeting" },
  { id: "map", shortLabel: "Google Maps", label: "Google Maps" },
  { id: "globe", shortLabel: "Website", label: "Website / Other" },
] as const satisfies readonly { id: LinkPlatform; label: string; shortLabel: string }[];

export function findPlatformByLabel(label: string) {
  const normalized = label.trim().toLowerCase();
  return PRESET_PLATFORMS.find(p =>
    [p.id, p.label.toLowerCase(), p.shortLabel.toLowerCase()].includes(normalized));
}

export function changeLinkPlatform(link: EditableProfileLink, targetKind: string): EditableProfileLink {
  const chosen = PRESET_PLATFORMS.find(p => p.id === targetKind);
  if (!chosen) return link;
  return { ...link, platform: chosen.id };
}

export function prepareProfileLinks(links: EditableProfileLink[]): EditableProfileLink[] {
  return links.flatMap((link, index) => {
    const label = link.label.trim();
    const url = link.url.trim();
    if (!label && !url) return [];
    if (!label) throw new Error(`Link ${index + 1}: enter a label.`);
    if (!HttpUrlSchema.safeParse(url).success) {
      throw new Error(`Link ${index + 1} (${label}): enter a complete http:// or https:// URL, or remove this link.`);
    }
    return [{ ...link, label, url, sortOrder: index }];
  });
}

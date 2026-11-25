import { randomUUID } from "node:crypto";
import type { ProfileLinkInputSchema, ProfileModesSchema } from "@oneinfo/contracts";
import type { z } from "zod";

export function profileLinkRows(profileId: string, links: z.infer<typeof ProfileLinkInputSchema>[]) {
  const linkPlatforms: NonNullable<z.infer<typeof ProfileModesSchema>["linkPlatforms"]> = [];
  const rows = links.map(({ platform, ...link }) => {
    const id = randomUUID();
    if (platform) linkPlatforms.push({ linkId: id, platform });
    return { ...link, id, profileId };
  });
  return { rows, linkPlatforms };
}

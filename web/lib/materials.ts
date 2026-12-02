export type MaterialSlug =
  | "atelier"
  | "almanac"
  | "cobalt"
  | "garden"
  | "ink"
  | "console"
  | "midnight"
  | "ink-midnight";

export type MaterialPreset = {
  slug: MaterialSlug;
  name: string;
  description: string;
};

export const MATERIALS: readonly MaterialPreset[] = [
  {
    slug: "atelier",
    name: "Atelier",
    description: "Limewash paper, umber ink, deep blue.",
  },
  {
    slug: "almanac",
    name: "Almanac",
    description: "Cool slate, printed sheet, magenta figures.",
  },
  {
    slug: "cobalt",
    name: "Cobalt",
    description: "Cool near-white, blue-grey, grotesk.",
  },
  {
    slug: "garden",
    name: "Garden",
    description: "Warm oat, deep green, quiet serif.",
  },
  {
    slug: "ink",
    name: "Ink",
    description: "White, black, one teal.",
  },
  {
    slug: "console",
    name: "Console",
    description: "Graphite, amber, hairlines.",
  },
  {
    slug: "midnight",
    name: "Midnight",
    description: "Midnight blue, pale ink, sky.",
  },
  {
    slug: "ink-midnight",
    name: "Ink / Midnight",
    description: "Ink in daylight, Midnight after dark.",
  },
];

export const DEFAULT_MATERIAL: MaterialSlug = "ink-midnight";

const MATERIAL_BY_SLUG: Record<string, MaterialPreset> = Object.fromEntries(
  MATERIALS.map((material) => [material.slug, material]),
);

export function isMaterialSlug(value: unknown): value is MaterialSlug {
  return typeof value === "string" && MATERIAL_BY_SLUG[value] !== undefined;
}

export function materialFor(value: unknown): MaterialPreset {
  return isMaterialSlug(value) ? MATERIAL_BY_SLUG[value] : MATERIAL_BY_SLUG[DEFAULT_MATERIAL];
}

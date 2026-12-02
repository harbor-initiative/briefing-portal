import type { MetadataRoute } from "next";
import { DEFAULT_MATERIAL, isMaterialSlug } from "@/lib/materials";
import { readPublicSettings } from "@/lib/settings";
import { DEFAULT_BRAND, type Brand } from "@/lib/types";

/**
 * The install manifest. It is per-instance because the name, mark and material
 * colour come from `instance_settings`; the route is therefore dynamic and
 * falls back to the built-in brand when settings cannot be read (first boot or
 * a database outage) so a manifest is always available for install.
 *
 * Icons are inline SVG data URIs rather than files: the mark is brand data, and
 * the app deliberately ships no binary brand assets. The maskable variant keeps
 * the glyph inside the safe zone and fills the full square.
 */
export const dynamic = "force-dynamic";

type MaterialColours = {
  background: string;
  accent: string;
};

const MATERIAL_COLOURS: Record<string, MaterialColours> = {
  atelier: { background: "#faf8f3", accent: "#9c4526" },
  almanac: { background: "#f7f7f4", accent: "#8c2a5a" },
  cobalt: { background: "#f7f9fc", accent: "#1f4f9c" },
  garden: { background: "#f8f6ee", accent: "#2f6b43" },
  ink: { background: "#f4f1e9", accent: "#0f635e" },
  console: { background: "#f4f5f4", accent: "#8a5a00" },
  midnight: { background: "#f4f7fb", accent: "#1d4e8f" },
  "ink-midnight": { background: "#f4f1e9", accent: "#0f635e" },
};

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function iconDataUrl(mark: string, accent: string, maskable: boolean): string {
  const glyph = escapeXml(Array.from(mark.trim()).slice(0, 2).join("") || "B");
  const radius = maskable ? 0 : 112;
  const fontSize = maskable ? 208 : 248;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">` +
    `<rect width="512" height="512" rx="${radius}" fill="${accent}"/>` +
    `<text x="256" y="256" dy="0.35em" text-anchor="middle" ` +
    `font-family="Georgia, 'Times New Roman', serif" font-size="${fontSize}" ` +
    `font-weight="600" fill="#ffffff">${glyph}</text>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function shortName(name: string): string {
  const trimmed = name.trim() || DEFAULT_BRAND.name;
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 11).trimEnd()}…`;
}

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  let brand: Brand = DEFAULT_BRAND;
  let material: unknown = null;
  try {
    const settings = await readPublicSettings();
    brand = settings.brand;
    material = settings.material;
  } catch {
    // First boot or a database outage: keep a valid, installable manifest.
  }

  const slug = isMaterialSlug(material) ? material : DEFAULT_MATERIAL;
  const colours = MATERIAL_COLOURS[slug] ?? MATERIAL_COLOURS[DEFAULT_MATERIAL];
  const name = brand.name.trim() || DEFAULT_BRAND.name;
  const mark = brand.mark.trim() || Array.from(name)[0] || "B";
  const roundedIcon = iconDataUrl(mark, colours.accent, false);
  const maskableIcon = iconDataUrl(mark, colours.accent, true);
  const description = `${name} is a private library for agent output.`;

  return {
    id: "/",
    name,
    short_name: shortName(name),
    description,
    lang: "en",
    dir: "ltr",
    start_url: "/",
    scope: "/",
    display: "standalone",
    display_override: ["standalone", "minimal-ui"],
    orientation: "any",
    background_color: colours.background,
    theme_color: colours.background,
    categories: ["productivity", "education"],
    prefer_related_applications: false,
    icons: [
      { src: roundedIcon, type: "image/svg+xml", sizes: "any", purpose: "any" },
      { src: roundedIcon, type: "image/svg+xml", sizes: "192x192", purpose: "any" },
      { src: roundedIcon, type: "image/svg+xml", sizes: "512x512", purpose: "any" },
      { src: maskableIcon, type: "image/svg+xml", sizes: "192x192", purpose: "maskable" },
      { src: maskableIcon, type: "image/svg+xml", sizes: "512x512", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "Library", short_name: "Library", url: "/" },
      { name: "Today", short_name: "Today", url: "/today" },
      { name: "Workbench", short_name: "Workbench", url: "/workbench" },
      { name: "You", short_name: "You", url: "/you" },
    ],
  };
}

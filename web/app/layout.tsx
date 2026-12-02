import type { Metadata, Viewport } from "next";
import { cache } from "react";
import { headers } from "next/headers";
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/newsreader/opsz.css";
import "@fontsource-variable/space-grotesk/index.css";
import "@fontsource-variable/source-serif-4/opsz.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@brief-portal/ui/tokens.css";
import "./globals.css";
import "@/components/preferences/tokens.module.css";
import "@/components/preferences/appearance.module.css";
import { AppearanceSync } from "@/components/preferences/appearance";
import { Pwa } from "@/components/pwa";
import { publicDemoMode } from "@/lib/env";
import { DEFAULT_MATERIAL, isMaterialSlug } from "@/lib/materials";
import { readPublicSettings } from "@/lib/settings";
import { APPEARANCE_INIT_SCRIPT, readAppearance } from "@/lib/theme";
import { DEFAULT_BRAND } from "@/lib/types";

const loadPublicSettings = cache(readPublicSettings);

/**
 * The document theme colour follows the material's `--bg`, with a light and a
 * dark media variant so the phone status bar matches the page. Keep the values
 * in sync with the material blocks in `globals.css`; `app/manifest.ts` carries
 * the install-time equivalents.
 */
const MATERIAL_BACKGROUNDS: Record<string, { light: string; dark: string }> = {
  atelier: { light: "#faf8f3", dark: "#14130f" },
  almanac: { light: "#f7f7f4", dark: "#14181c" },
  cobalt: { light: "#f7f9fc", dark: "#0e1420" },
  garden: { light: "#f8f6ee", dark: "#121711" },
  ink: { light: "#f4f1e9", dark: "#0b0d0c" },
  console: { light: "#f4f5f4", dark: "#111314" },
  midnight: { light: "#f4f7fb", dark: "#0a0f1a" },
  "ink-midnight": { light: "#f4f1e9", dark: "#0b0d0c" },
};

export async function generateViewport(): Promise<Viewport> {
  let material: unknown = null;
  try {
    material = (await loadPublicSettings()).material;
  } catch {
    material = DEFAULT_MATERIAL;
  }

  const slug = isMaterialSlug(material) ? material : DEFAULT_MATERIAL;
  const colours = MATERIAL_BACKGROUNDS[slug] ?? MATERIAL_BACKGROUNDS[DEFAULT_MATERIAL];
  return {
    width: "device-width",
    initialScale: 1,
    viewportFit: "cover",
    colorScheme: "light dark",
    themeColor: [
      { media: "(prefers-color-scheme: light)", color: colours.light },
      { media: "(prefers-color-scheme: dark)", color: colours.dark },
    ],
  };
}

export async function generateMetadata(): Promise<Metadata> {
  try {
    const settings = await loadPublicSettings();
    return {
      title: {
        default: settings.brand.name,
        template: `%s — ${settings.brand.name}`,
      },
      description: `${settings.brand.name} is a private library for agent output.`,
      applicationName: settings.brand.name,
      manifest: "/manifest.webmanifest",
      icons: settings.brand.favicon ? { icon: settings.brand.favicon } : undefined,
      appleWebApp: {
        capable: true,
        title: settings.brand.name,
        statusBarStyle: "default",
      },
      other: { "mobile-web-app-capable": "yes" },
      formatDetection: { telephone: false },
    };
  } catch {
    return {
      title: { default: DEFAULT_BRAND.name, template: `%s — ${DEFAULT_BRAND.name}` },
      description: "A private library for agent output.",
      applicationName: DEFAULT_BRAND.name,
      manifest: "/manifest.webmanifest",
      appleWebApp: {
        capable: true,
        title: DEFAULT_BRAND.name,
        statusBarStyle: "default",
      },
      other: { "mobile-web-app-capable": "yes" },
      formatDetection: { telephone: false },
    };
  }
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  let material: unknown = null;
  try {
    material = (await loadPublicSettings()).material;
  } catch {
    material = null;
  }
  const appearance = await readAppearance(material);
  const demo = publicDemoMode();
  // Reading request headers keeps this layout dynamic (the theme cookie is
  // request-scoped anyway). The proxy mints one nonce per request, writes it to
  // `x-nonce`, and sends the matching CSP on both the request and the response.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html
      lang="en"
      data-theme={appearance.theme}
      data-theme-preference={appearance.theme}
      data-motion={appearance.motion}
      data-material={appearance.material}
      data-demo={demo ? "true" : undefined}
      suppressHydrationWarning
    >
      <body>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: APPEARANCE_INIT_SCRIPT }} />
        <AppearanceSync />
        {children}
        <Pwa />
      </body>
    </html>
  );
}

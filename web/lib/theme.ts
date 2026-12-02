import { cookies } from "next/headers";
import { DEFAULT_MATERIAL, isMaterialSlug, type MaterialSlug } from "@/lib/materials";

export const THEME_COOKIE = "brief_theme";
export const MATERIAL_COOKIE = "brief_material";
export const MOTION_COOKIE = "brief_motion";

/** The stored choice: an explicit mode, or follow the operating system. */
export type ThemeChoice = "light" | "dark" | "system";
export type MotionChoice = "system" | "reduced" | "full";

export type Appearance = {
  theme: ThemeChoice;
  motion: MotionChoice;
  material: MaterialSlug;
};

/**
 * Resolve the system theme before the first paint. The server cannot observe
 * `prefers-color-scheme`; this parser-blocking promise-free script runs at the
 * top of `<body>` with the request CSP nonce and rewrites `data-theme` while
 * keeping the member's choice in `data-theme-preference`. A hydrated client
 * component keeps it in sync.
 *
 * No-JS fallback: with a `system` preference and no script, `data-theme` stays
 * `system`; `globals.css` already follows `prefers-color-scheme` for that value
 * on the default materials (ink, ink-midnight). Other materials keep their
 * light palette until the script or a hydrated component runs.
 */
export const APPEARANCE_INIT_SCRIPT = `(function(){try{
var root=document.documentElement;
var preference=root.getAttribute("data-theme-preference")||"system";
if(root.getAttribute("data-demo")==="true"){
  try{
    var preview=window.localStorage.getItem("brief_theme_preview");
    if(preview==="light"||preview==="dark"||preview==="system"){
      preference=preview;
      root.setAttribute("data-theme-preference",preference);
    }
  }catch(error){}
}
var media=window.matchMedia("(prefers-color-scheme: dark)");
var apply=function(){
  if(preference==="dark"||preference==="light"){
    root.setAttribute("data-theme",preference);
  }else{
    root.setAttribute("data-theme",media.matches?"dark":"light");
  }
};
apply();
if(media.addEventListener){media.addEventListener("change",apply);}
}catch(error){}})();`;

function asTheme(value: string | undefined): ThemeChoice {
  return value === "dark" || value === "light" || value === "system" ? value : "system";
}

function asMotion(value: string | undefined): MotionChoice {
  return value === "reduced" || value === "full" || value === "system" ? value : "system";
}

export async function readAppearance(
  instanceMaterial: unknown = DEFAULT_MATERIAL,
): Promise<Appearance> {
  const store = await cookies();
  const materialCookie = store.get(MATERIAL_COOKIE)?.value;
  return {
    theme: asTheme(store.get(THEME_COOKIE)?.value),
    motion: asMotion(store.get(MOTION_COOKIE)?.value),
    material: isMaterialSlug(materialCookie)
      ? materialCookie
      : isMaterialSlug(instanceMaterial)
        ? instanceMaterial
        : DEFAULT_MATERIAL,
  };
}

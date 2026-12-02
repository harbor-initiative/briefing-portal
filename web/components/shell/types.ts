import type { WorkbenchAccess } from "@/lib/settings";

export type { WorkbenchAccess };

export function workbenchVisible(access: WorkbenchAccess): boolean {
  return access !== "none";
}

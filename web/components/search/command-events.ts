export const COMMAND_OPEN_EVENT = "brief:command-open";

/** Open the shell palette from any surface that renders a search control. */
export function openCommandPalette(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(COMMAND_OPEN_EVENT));
}

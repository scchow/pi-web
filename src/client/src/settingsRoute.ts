import { isInitialHistoryEntry, readHistoryState } from "./route";

export type SettingsSection = "general" | "language" | "chat" | "shortcuts" | "files" | "sessiond" | "packages" | "network" | "mcp";

export function readSettingsSection(): SettingsSection | undefined {
  return parseSettingsSection(new URLSearchParams(window.location.search).get("settings"));
}

export function writeSettingsSection(section: SettingsSection | undefined, options?: { replace?: boolean | undefined }): void {
  const url = new URL(window.location.href);
  if (section === undefined) url.searchParams.delete("settings");
  else url.searchParams.set("settings", section);
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next === current) return;
  // Keep the initial document entry as the app's base state; see writeRoute in route.ts.
  const replace = options?.replace === true || readHistoryState().initial === true || isInitialHistoryEntry();
  if (replace) window.history.replaceState({ ...readHistoryState(), initial: false }, "", url);
  else window.history.pushState({}, "", url);
}

export function parseSettingsSection(value: string | null): SettingsSection | undefined {
  if (value === "general" || value === "appearance") return "general";
  if (value === "language" || value === "chat" || value === "files" || value === "network") return value;
  if (value === "sessiond" || value === "sessions") return "sessiond";
  // Deprecated upstream route: the standalone plugins section is now packages;
  // retain the old URL as a compatibility alias (7c4058dd).
  if (value === "packages" || value === "pi-packages" || value === "plugins") return "packages";
  if (value === "mcp") return "mcp";
  if (value === "shortcuts" || value === "keyboard" || value === "keyboard-shortcuts") return "shortcuts";
  return undefined;
}

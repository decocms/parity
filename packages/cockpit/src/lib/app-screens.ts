/** The MCP App's screens as data: what a read's answer means for them, and which one a link opens. Pure. */
import type { HubOverview, LibComponent, PlanOverview } from "./hub.ts";

/** `none`: it was read and there is nothing yet. `failed`: it was not read, which says nothing about the run. */
export type Read = "loading" | "failed" | "none" | "ok";
export interface Reads {
  /** What the screens drawn from the overview (Rounds, Go-live) stand on. */
  run: Read;
  /** What the pages stand on. */
  plan: Read;
}
export const LOADING: Reads = { run: "loading", plan: "loading" };
export const FAILED: Reads = { run: "failed", plan: "failed" };

export function readsOf(hub: HubOverview | null, plan: PlanOverview | null, library: LibComponent[] | null): Reads {
  // The plan's read fails the same way with no plan and with one that cannot be read: only the overview,
  // which fails on the second, tells them apart.
  if (!plan) return { run: hub ? "ok" : "failed", plan: hub && !hub.hasState && !hub.components ? "none" : "failed" };
  // Without the library every page would say that none of its components was found.
  return { run: hub ? "ok" : "failed", plan: library ? "ok" : "failed" };
}

export interface AppTarget {
  screen: "board" | "pages" | "waiting" | "golive" | "sessions";
  /** The page whose worksheet opens. */
  sheet?: string;
  card?: string;
  lens?: "work" | "components";
  /** A session and one of its calls: the step that asked for an approval. */
  step?: { session: string; call: string };
}
/** Where the App opens a link of the overview or of the go-live list; null = it has no screen for it. */
export function appTarget(link: string): AppTarget | null {
  if (link.startsWith("card:")) return { screen: "board", lens: "work", card: link.slice(5) };
  if (link.startsWith("page:")) return { screen: "pages", sheet: link.slice(5) };
  if (link === "components") return { screen: "board", lens: "components" };
  if (link === "questions") return { screen: "waiting" };
  if (link === "coverage") return { screen: "golive" };
  return null;
}

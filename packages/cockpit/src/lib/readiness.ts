/** Go-live readiness grouped by what the owner can do about it. Pure: the grouping is what is tested. */
import type { CapabilityRow, Readiness, ReadinessItem } from "./hub.ts";
import { S, type Tone } from "./strings.ts";

export interface ReadinessGroups {
  blocking: ReadinessItem[];
  unmeasured: ReadinessItem[];
  ok: ReadinessItem[];
}

/** `fail` blocks; `unknown` is "never ran", which is not a failure and must not look like one. */
export function groupReadiness(items: ReadinessItem[]): ReadinessGroups {
  return {
    blocking: items.filter((i) => i.status === "fail"),
    unmeasured: items.filter((i) => i.status === "unknown"),
    ok: items.filter((i) => i.status === "pass"),
  };
}

/** The one button an item gets, from where its evidence lives; `null` when there is nothing to open. */
export function readinessAction(i: ReadinessItem): { label: string; link: string } | null {
  const link = i.link;
  if (!link) return null;
  if (link === "questions") return { label: S.ready.answer, link };
  if (i.id === "site-index" && link === "components") return { label: S.ready.seeScan, link };
  if (link === "components") return { label: S.ready.seeComponents, link };
  if (link.startsWith("card:")) return { label: S.ready.seeCards, link };
  if (link.startsWith("page:")) return { label: S.ready.seePage, link };
  if (link === "coverage") return { label: S.ready.seeCoverage, link };
  if (link === "qa-checklist") return { label: S.ready.seeChecklist, link };
  return null; // `run:<id>` points at a report the hub does not render
}

/** The headline. `runs`: how many runs the coverage ledger read. With none, "not yet" is not a finding: nothing was measured. */
export function readinessHead(r: Readiness, runs?: number): { tone: Tone; label: string } {
  if (!r.items.length || (!r.ready && runs === 0)) return { tone: "neutral", label: S.ready.nothing };
  return r.ready ? { tone: "ok", label: S.ready.yes } : { tone: "bad", label: S.ready.no };
}

export const readinessSummary = (r: Readiness) => S.ready.summary(r.items.filter((i) => i.status === "pass").length, r.items.length);

/** Where a capability's state comes from: a decision, a recorded answer, the profile, or nothing at all. */
export function capabilityOrigin(c: Pick<CapabilityRow, "source" | "reason">, siteProfile: string | null): string {
  if (c.source === "file") return `arquivo${c.reason ? `: ${c.reason}` : ""}`;
  if (c.reason) return `padrão (${c.reason})`;
  return siteProfile ? `padrão do perfil do site (siteProfile: ${siteProfile})` : "sem registro: ligada por padrão";
}

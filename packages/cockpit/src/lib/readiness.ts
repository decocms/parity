/** Go-live readiness grouped by what the owner can do about it. Pure: the grouping is what is tested. */
import type { CapabilityRow, ExcludedItem, Readiness, ReadinessItem } from "./hub.ts";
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

/** An item's name on screen: two server labels name a command or a file and are said by `id`, in a migration only. */
export const readinessLabel = (i: Pick<ReadinessItem, "id" | "label">, r: Pick<Readiness, "standalone">): string => {
  const said = !r.standalone && S.ready.itemLabel[i.id];
  // In a reading of some pages, the server marks what still judges the whole site: the mark stays.
  return said ? said + (i.label.endsWith(" (site-wide)") ? " (site inteiro)" : "") : i.label;
};

/**
 * An item's reason in plain words, and the server's own sentence for the disclosure when they differ. Keyed by
 * the stable `code`, never by the sentence: an unknown or absent code shows the sentence as it came, never blank.
 */
export function readinessReason(i: Pick<ReadinessItem, "detail" | "code">): { text: string; technical?: string } {
  const plain = i.code ? S.ready.reason[i.code] : undefined;
  return plain ? { text: plain, technical: i.detail } : { text: i.detail };
}

/** The headline. `runs`: how many runs the coverage ledger read. With none, "not yet" is not a finding: nothing was measured. */
export function readinessHead(r: Readiness, runs?: number): { tone: Tone; label: string } {
  if (!r.items.length || (!r.ready && runs === 0)) return { tone: "neutral", label: S.ready.nothing };
  return r.ready ? { tone: "ok", label: S.ready.yes } : { tone: "bad", label: S.ready.no };
}

/**
 * Where a capability's state comes from: a decision someone saved (with their reason, as they wrote it), or a
 * default and why. A default's reason is said by its `reasonCode`; an older server's sentence shows as it came.
 */
export function capabilityOrigin(c: Pick<CapabilityRow, "source" | "reason" | "reasonCode">, siteProfile: string | null): string {
  if (c.source === "file") return `decisão salva${c.reason ? `: ${c.reason}` : ""}`;
  const why = (c.reasonCode && S.capabilities.why[c.reasonCode]) || c.reason;
  if (why) return `valor padrão: ${why}`;
  const site = siteProfile === "content" ? "um site de conteúdo" : siteProfile === "commerce" ? "uma loja" : siteProfile;
  return site ? `valor padrão para ${site}` : "valor padrão: ligada";
}

/** A capability's name and what it covers; an id with no label shows itself and the server's description. */
export const capabilityLabel = (c: Pick<CapabilityRow, "id" | "description">): [string, string] =>
  S.capabilities.label[c.id] ?? [c.id, c.description];

/**
 * "N de M itens ok", plus "K fora da conta" when the QA profile or the capability registry excluded
 * items. The excluded are never added to N or M: what turned an item off did not judge it, and folding
 * it into either number would read as "checked and fine" (or hide that a check was dropped). With
 * nothing excluded the summary is exactly what it always was.
 */
export function readinessSummary(r: Readiness): string {
  const base = S.ready.summary(r.items.filter((i) => i.status === "pass").length, r.items.length);
  const n = r.excluded?.length ?? 0;
  return n ? `${base} · ${S.ready.summaryExcluded(n)}` : base;
}

/** The excluded group, in the order the reader listed it. Empty when nothing is off. */
export const excludedItems = (r: Readiness): ExcludedItem[] => r.excluded ?? [];

export interface ReadinessNote {
  tone: "neutral" | "warn" | "bad";
  text: string;
}

/**
 * What the reading was judged under, for standalone QA: the profile and where the runs came from,
 * a second output dir that was NOT read, and a qa.json that could not be read (then nothing was
 * judged, and the one item says why). The CLI prints the same three lines (`printReadiness`).
 * A migration has no `standalone`, so no notes.
 */
export function readinessNotes(r: Readiness): ReadinessNote[] {
  const s = r.standalone;
  if (!s) return [];
  if (s.error) return [{ tone: "bad", text: S.ready.qaError(s.error) }];
  const notes: ReadinessNote[] = [{ tone: "neutral", text: `${S.ready.profile(s.profile, s.site)}; ${S.ready.runsFrom(s.output)}` }];
  if (s.alsoFound) notes.push({ tone: "warn", text: S.ready.alsoFound(s.alsoFound) });
  return notes;
}

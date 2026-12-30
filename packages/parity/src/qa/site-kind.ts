import { resolve } from "node:path";
import { type SiteProfile, recordedProfile } from "../learned/platform.ts";
import type { SiteKindRecord } from "../types/schema.ts";
import { readQaContract } from "./contract.ts";

/**
 * Store versus content, decided once and read by `parity run`, `parity e2e`, `parity sweep` and the
 * board filing (`sweep file`, `qa file`).
 *
 * Each command used to decide on its own: `run` re-detected and overwrote `.parityrc.json`
 * `profile`, `e2e` had no answer at all, `sweep` never read `profile` and, with an explicit
 * `--flows`, judged the menu as a store's. One site could be measured as a store by one command
 * and as a portal by the next, and the owner's `qa init --site content` reached only readiness.
 *
 * Order: answers first, readings after. A command-line flag (or a caller that already resolved),
 * then `qa.json` `site` (the owner's `qa init --site`), then `.parityrc.json` `profile`, then the
 * migration's recorded `siteProfile`. Only when nobody answered does a reading decide: a golden
 * recording's resolved profile, then detection on the home page, then `commerce`. Detection reads
 * the page shell, and a blog inside a store's header and footer reads as `commerce` while a
 * headless store can read as `content`: it fills a silence, it never contradicts an answer.
 *
 * An unreachable home is `commerce` (source `default`): not knowing is not evidence that there is
 * no store, and `commerce` is the reading that drops nothing.
 */
export type SiteKind = SiteKindRecord;
export type SiteKindSource = SiteKindRecord["source"];

/** Sources that are somebody's answer. A reading (`golden`, `detected`, `default`) never overrides one. */
export const ANSWER_SOURCES: ReadonlySet<SiteKindSource> = new Set<SiteKindSource>([
  "flag",
  "qa.json",
  "parityrc",
  "migration.json",
]);

export type SiteKindResult = { ok: true; site: SiteKind | null } | { ok: false; error: string };

const isKind = (v: unknown): v is SiteProfile => v === "commerce" || v === "content";

/**
 * The flag alone. A value that is neither kind is an error, not "no answer": `--profile shop` used
 * to fall through to detection in silence, and the run measured whatever the home page suggested.
 */
export function flagSiteKind(flag: string | undefined, flagName = "--profile"): SiteKindResult {
  if (flag === undefined || flag === "") return { ok: true, site: null };
  if (!isKind(flag)) return { ok: false, error: `${flagName} ${flag}: use commerce or content` };
  return {
    ok: true,
    site: {
      kind: flag,
      source: "flag",
      evidence: `stated on the command line (${flagName} ${flag})`,
    },
  };
}

export interface AnswerInput {
  /** The command-line value, unvalidated. */
  flag?: string;
  flagName?: string;
  /** The `.parity` dir holding `qa.json` and `migration.json`. Default `./.parity`. */
  dir?: string;
  /** `.parityrc.json` `profile` as the FILE says it (never an rc a run already overwrote). */
  rcProfile?: string;
}

/**
 * The first answer anybody gave, or null when nobody did. An invalid `qa.json` is an error: it may
 * hold the owner's answer, and reading it as "no answer" would let detection decide in its place.
 */
export function answeredSiteKind(i: AnswerInput): SiteKindResult {
  const flag = flagSiteKind(i.flag, i.flagName);
  if (!flag.ok || flag.site) return flag;
  const dir = resolve(i.dir ?? ".parity");
  const qa = readQaContract(dir);
  if (qa.state === "invalid")
    return {
      ok: false,
      error: `${qa.path} does not parse, so its store/content answer cannot be read: ${qa.errors.join("; ")}`,
    };
  if (qa.state === "ok" && qa.contract.site)
    return {
      ok: true,
      site: {
        kind: qa.contract.site.kind,
        source: "qa.json",
        evidence: `qa.json site: ${qa.contract.site.evidence}`,
      },
    };
  if (isKind(i.rcProfile))
    return {
      ok: true,
      site: {
        kind: i.rcProfile,
        source: "parityrc",
        evidence: `.parityrc.json profile: ${i.rcProfile}`,
      },
    };
  const recorded = recordedProfile(dir);
  if (recorded)
    return {
      ok: true,
      site: {
        kind: recorded,
        source: "migration.json",
        evidence: "recorded in .parity/migration.json siteProfile",
      },
    };
  return { ok: true, site: null };
}

export interface ResolveInput extends AnswerInput {
  /** A kind a caller already resolved (`sweep` → `e2e`): used as is, nothing is re-read. */
  decided?: SiteKind;
  /** The profile a golden recording resolved when it was captured. */
  golden?: string;
  /** Detection on the home page; null when the home could not be read. Called only when nobody answered. */
  detect?: () => Promise<{ kind: SiteProfile; evidence: string } | null>;
}

/** The one resolution every command uses. Never returns null: with no answer and no reading, `commerce`. */
export async function resolveSiteKind(
  i: ResolveInput,
): Promise<{ ok: true; site: SiteKind } | { ok: false; error: string }> {
  if (i.decided) return { ok: true, site: i.decided };
  const answered = answeredSiteKind(i);
  if (!answered.ok) return answered;
  if (answered.site) return { ok: true, site: answered.site };
  if (isKind(i.golden))
    return {
      ok: true,
      site: {
        kind: i.golden,
        source: "golden",
        evidence: "the profile the golden recording resolved",
      },
    };
  const detected = i.detect ? await i.detect() : null;
  if (detected)
    return {
      ok: true,
      site: { kind: detected.kind, source: "detected", evidence: detected.evidence },
    };
  return {
    ok: true,
    site: {
      kind: "commerce",
      source: "default",
      evidence:
        "nobody answered and the home page could not be read; not knowing is not evidence that there is no store",
    },
  };
}

/** Evidence line for a detection: what the home page showed. */
export function detectionEvidence(kind: SiteProfile): string {
  return kind === "content"
    ? "no commerce backend or storefront platform signal in the home HTML"
    : "commerce backend or storefront platform signal in the home HTML";
}

/** One line for the console: `content (qa.json: qa.json site: …)`. */
export function describeSiteKind(s: SiteKind): string {
  return `${s.kind} (${s.source}: ${s.evidence})`;
}

/**
 * The kind a FILING acts on. The flag given to the filing wins; then the kind the run recorded when
 * it was an answer; then an answer readable now (the filing may run where the owner's `qa.json`
 * is); then the run's recorded reading. No kind at all (an issue list with no report, nobody
 * answered) is null: nothing is filtered, because not knowing is not evidence there is no store.
 */
export function filingSiteKind(i: AnswerInput & { recorded?: SiteKind | null }): SiteKindResult {
  const flag = flagSiteKind(i.flag, i.flagName);
  if (!flag.ok || flag.site) return flag;
  if (i.recorded && ANSWER_SOURCES.has(i.recorded.source)) return { ok: true, site: i.recorded };
  const now = answeredSiteKind({ dir: i.dir, rcProfile: i.rcProfile });
  if (!now.ok || now.site) return now;
  return { ok: true, site: i.recorded ?? null };
}

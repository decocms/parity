/**
 * Production recorded once, after the plan and before porting (#1078, item 5): the golden the page gate, the
 * measurements and the round's verification read (`goldenDir`), so a fix loop never hits production again.
 *
 * What holds:
 *   - A recording needs a candidate (`parity run --record`), and none exists before porting: production is recorded
 *     against itself. Only the production half is ever read. It costs capturing each page twice.
 *     ponytail: a prod-only `run` would halve that; it touches every pass of `run.ts`.
 *   - Its run reports into a folder that is dropped: a 100 of production against itself is no measurement.
 *   - Judged by what the recording holds, never by the exit code: a page held at every viewport, or it is named as
 *     missing and measured on live production. A recording that holds no page is a failure and is not installed.
 *   - A recording that exists is kept. The end says when it was taken: a store changes under a long migration, and
 *     `parity golden replace` puts a newer one in its place, or an admin asks for one in the hub (`golden-again.ts`).
 *   - Production under an A/B test is asked about first (`parity ab-detect`, one whole page): one variant is pinned
 *     when a cookie names it, else the recording says that production varies. It never stops the recording.
 *   - The recording's two loads of each page are compared with each other (`measureProdVaries`, offline): where
 *     production differs from itself, per page (#908). A recording kept from before it was measured is measured
 *     then. A failed measurement leaves the pages `unchecked`; it never stops the recording either.
 *   - Recorded without the tag manager (`--block-tags`): the new site loads it only on the real address, so its ads and
 *     widgets would be on one side. And with the consent already given when `parity consent-detect` proves which entry
 *     holds it; else the banner is clicked on each load, as before. What it found is `consent.json` beside the
 *     recording, for who ports the banner. Every comparison takes these rules from the recording (`captureRules`).
 */
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AbReport } from "../engine/ab-detect.ts";
import { consentText } from "../engine/capture-options.ts";
import type { ConsentFinding } from "../engine/consent-detect.ts";
import { loadGolden } from "../engine/golden.ts";
import { emitEvent } from "../events.ts";
import { loadParityRc } from "../ignore/parser.ts";
import { normPath } from "../migrate/coverage.ts";
import { type GoldenPointer, goldenPages, replaceGolden } from "../migrate/golden.ts";
import { readOpenStates } from "../migrate/open-states.ts";
import { type MigrationPlan, loadPlan } from "../migrate/plan.ts";
import { type ProdVaries, type measureProdVaries, readProdVaries } from "../migrate/prod-varies.ts";
import { capabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { filterInScope, resolveRoutesScope } from "../scope/routes.ts";
import { stepProgress } from "../step-progress.ts";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import { contractGate } from "./contract.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import type { Json } from "./page-loop-record.ts";
import { goldenDir } from "./page-loop-steps.ts";
import type { PageLoopDeps } from "./page-loop.ts";
import { captureOut } from "./plan-step.ts";
import { CLOSING_FLOWS } from "./round-verify.ts";
import { said } from "./target-repo.ts";

export type GoldenOutcome =
  /** `missing`: pages of the plan it does not hold, measured on live production. */
  | {
      status: "recorded";
      recordedAt: string;
      pages: number;
      missing: string[];
      ab: NonNullable<GoldenPointer["ab"]>;
      reason: string;
    }
  | { status: "kept"; recordedAt: string | null; reason: string }
  | { status: "failed"; reason: string };

/** Does production render the same to every visitor? `pin` is a `--prod-cookie`: its value is never written down. */
async function abOf(
  dir: string,
  url: string,
  page: string,
  signal: AbortSignal,
  parity: PageLoopDeps["parity"],
): Promise<{ ab: NonNullable<GoldenPointer["ab"]>; pin?: string; said: string }> {
  const rc = loadParityRc(dirname(dir)).pin?.prod;
  // A person chose the variant, and `run` reads that file itself: a flag of ours would win over it.
  if (rc?.cookies?.length || rc?.headers?.length)
    return {
      ab: { verdict: "pinned", page },
      said: "production is pinned by .parityrc.json",
    };
  const ran = await parity(["ab-detect", "--url", new URL(page, url).href, "--json"], signal);
  let r: AbReport | null = null;
  try {
    r = JSON.parse(ran.out.slice(ran.out.indexOf("{"), ran.out.lastIndexOf("}") + 1));
  } catch {}
  if (r?.verdict === "none")
    return { ab: { verdict: "none", page }, said: `no A/B test was seen on ${page}` };
  if (r?.verdict !== "ab-detected" && r?.verdict !== "possible")
    return {
      ab: { verdict: "inconclusive", page },
      said: `whether production runs an A/B test could not be read on ${page}`,
    };
  // Same structure, other signals (`possible`): there is one variant and it names none, so the first session's own.
  const loaded = r.sessions.filter((s) => s.signature !== null);
  const own =
    r.verdict === "ab-detected"
      ? r.variants[0]?.signals
      : loaded[0]?.signals.filter((x) => !loaded.every((s) => s.signals.includes(x)));
  const pin = own?.find((x) => x.startsWith("cookie:"))?.slice("cookie:".length);
  const name = pin?.split("=")[0];
  return {
    ab: { verdict: r.verdict, page, ...(name ? { cookie: name } : {}) },
    ...(pin ? { pin } : {}),
    said: name
      ? `production varies on ${page} (${r.verdict}): one variant is recorded, by the cookie ${name}`
      : `production varies on ${page} (${r.verdict}) and no cookie names the variant: the pages recorded may be of different ones`,
  };
}

/** What the recording's folder says of production's consent banner (`ConsentFinding`). */
export const CONSENT_FILE = "consent.json";

/** Never throws, and no answer is an answer: `found: false` and why. */
async function consentOf(
  url: string,
  signal: AbortSignal,
  parity: PageLoopDeps["parity"],
): Promise<ConsentFinding> {
  const ran = await parity(["consent-detect", "--url", url, "--json"], signal, {
    timeoutMs: 6 * 60_000,
  }).catch((err: Error) => ({ exit: null, out: "", err: err.message }));
  try {
    const f = JSON.parse(ran.out.trim().split("\n").at(-1) ?? "") as ConsentFinding;
    if (typeof f.found === "boolean" && (!f.found || (f.where && f.name && f.accept))) return f;
  } catch {}
  return {
    ...{ version: 1, url, checkedAt: new Date().toISOString(), found: false },
    reason: `parity consent-detect gave no answer (${said({ ...ran, err: ran.err ?? "" })})`,
  };
}

/** What the measurement of production against itself said, for the step's end line. */
function variesSaid(v: ProdVaries | null, failed?: string): string {
  if (!v)
    return `whether production varies by itself was not checked${failed ? ` (${failed})` : ""}`;
  // "Differs on 0 of 0" would read as steady: nothing was compared.
  if (!v.pages.length)
    return "whether production varies by itself was not checked (the recording holds no page loaded twice)";
  const n = (s: string) => v.pages.filter((p) => p.state === s);
  const varies = n("varies");
  const regions = varies.reduce((s, p) => s + p.regions.length, 0);
  return [
    `production differs from itself on ${varies.length} of ${v.pages.length} page view(s) (${regions} region(s))`,
    ...(n("unsteady").length ? [`${n("unsteady").length} unsteady`] : []),
    ...(n("unchecked").length ? [`${n("unchecked").length} not checked`] : []),
    ...(v.findings ? [`${v.findings.length} finding(s) of other checks against itself`] : []),
    ...(v.findingsUnchecked?.length
      ? [`${v.findingsUnchecked.length} check(s) the recording could not answer`]
      : []),
  ].join(", ");
}

/**
 * `measureProdVaries` in a process of its own. It compares every picture of the store and runs every check, pure
 * computing: in the hub's process each screen waited seconds for an answer while a store of 42 pages was compared.
 */
const measureApart =
  (parity: PageLoopDeps["parity"], signal: AbortSignal): typeof measureProdVaries =>
  async (at, outDir, ab) => {
    const args = ["golden", "measure", at, "--out-dir", outDir];
    const ran = await parity([...args, ...(ab ? ["--ab", JSON.stringify(ab)] : [])], signal, {
      timeoutMs: 60 * 60_000,
    });
    if (ran.exit !== 0) throw new Error(said({ ...ran, err: ran.err ?? "" }));
    return readProdVaries(at);
  };

/** Measure `at` against itself, into a scratch folder dropped after. Never throws: a failure is said. */
async function measured(
  at: string,
  scratch: string,
  ab: GoldenPointer["ab"],
  measure: typeof measureProdVaries,
): Promise<string> {
  rmSync(scratch, { recursive: true, force: true });
  stepProgress({ what: "varies" });
  try {
    return variesSaid(await measure(at, scratch, ab));
  } catch (err) {
    return variesSaid(null, (err as Error).message);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The pages a recording is asked for: the plan's, not skipped, in the routes' scope. Also what the hub counts against. */
export function recordablePages(dir: string, plan: MigrationPlan): string[] {
  const routes = resolveRoutesScope(dir);
  return filterInScope(
    plan.pages.filter((p) => p.status !== "skipped"),
    routes.state === "valid" ? routes.scope : null,
    (p) => p.path,
  ).kept.map((p) => p.path);
}

/**
 * Production's openings (a side menu, the minicart, a mega menu) into the recording at `at`: its pages hold them
 * closed. A failure is said and never fails the step: the recording of the pages is good without them, and every
 * reader says "open states not recorded" instead of comparing two closed shells.
 */
async function openingsOf(
  at: string,
  dir: string,
  signal: AbortSignal,
  parity: PageLoopDeps["parity"],
): Promise<string> {
  stepProgress({ what: "command", label: "parity open-states record" });
  const ran = await parity(
    ["open-states", "record", "--recording", at, "--plan-dir", dir, "--json"],
    signal,
  ).catch((err: Error) => ({ exit: 2, out: "", err: err.message }));
  try {
    const got = JSON.parse(ran.out.trim().split("\n").at(-1) ?? "") as {
      openings: number;
      opened: number;
    };
    if (got.openings) return `${got.openings} opening(s) recorded open (${got.opened} opened)`;
  } catch {}
  return ran.exit === 2 && !ran.err
    ? "no opening (menu, minicart, modal) was found to record open"
    : `the openings were not recorded open (${said({ ...ran, err: ran.err ?? "" })})`;
}

/**
 * `again`: an admin asked for production to be recorded again (`golden-again.ts`). The held one is not kept: a new one
 * is made beside it, in a scratch of its own (the pictures screen keeps showing the one in use), and replaces it only
 * when it holds at least as many of the plan's pages. Its end is the caller's to write, under the ask's id: a
 * `golden-end` would read to the router as the setup's recording failing, or starting over.
 */
export async function runGolden(
  o: { dir: string; signal?: AbortSignal; again?: boolean },
  deps: { parity: PageLoopDeps["parity"]; measure?: typeof measureProdVaries },
): Promise<GoldenOutcome> {
  const measure = deps.measure ?? measureApart(deps.parity, o.signal ?? new AbortController().signal);
  const dir = resolve(o.dir);
  const end = (out: GoldenOutcome): GoldenOutcome => {
    if (!o.again) emitEvent(dir, "golden-end", out);
    return out;
  };
  const failed = (reason: string) => end({ status: "failed", reason });
  const gate = contractGate(dir);
  if (gate) return failed(`production was not recorded: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const held = goldenDir(dir);
  if (held && !o.again) {
    const at =
      state.golden?.recordedAt ?? readJson<GoldenPointer>(join(held, CONTEXT_FILE))?.recordedAt;
    const v = readProdVaries(held);
    // A file from before the other checks were measured (#1264) is measured again, whole.
    const varies = v?.findings
      ? variesSaid(v)
      : await measured(held, join(captureOut(dir), "golden.varies"), state.golden?.ab, measure);
    // A recording made before openings were: only they are added, its pages are not recorded again.
    const opened = readOpenStates(held)
      ? ""
      : `; ${await openingsOf(held, dir, o.signal ?? new AbortController().signal, deps.parity)}`;
    return end({
      status: "kept",
      recordedAt: at ?? null,
      reason: `production's recording of ${at ?? "an unknown date"} is kept; ${varies}${opened}`,
    });
  }
  const plan = loadPlan(dir);
  const prod = state.source?.prodUrl ?? plan?.url;
  if (!plan || !prod) return failed(`no ${plan ? "production URL" : "plan"} is recorded`);
  const pages = recordablePages(dir, plan);
  // `--pages` is comma-separated: a path with one cannot be asked for, and ends as missing.
  const asked = pages.filter((p) => !p.includes(","));
  if (!asked.length) return failed("the plan has no page in scope to record");
  const off = capabilitiesOff(dir);
  const flows = CLOSING_FLOWS.filter((f) => !offOwner(off, "flows", f));

  // On `.parity/`'s own disk, so it moves into place by a rename; by a fixed name, so a killed try leaves one at most.
  const scratch = join(captureOut(dir), o.again ? "golden.again" : "golden.recording");
  rmSync(scratch, { recursive: true, force: true });
  const signal = o.signal ?? new AbortController().signal;
  try {
    const from = join(scratch, "recording");
    if (!o.again) emitEvent(dir, "golden-start", { pages: asked });
    const first = asked.find((p) => p === "/") ?? (asked[0] as string);
    stepProgress({ what: "ab-test", label: first });
    const { ab, pin, said: variants } = await abOf(dir, prod, first, signal, deps.parity);
    stepProgress({ what: "command", label: "parity consent-detect" });
    const consent = await consentOf(new URL(first, prod).href, signal, deps.parity);
    const { where, name, accept } = consent;
    const given =
      consent.found && where && name && accept ? { where, name, value: accept } : undefined;
    const ran = await deps.parity(
      [
        ...["run", "--prod", prod, "--cand", prod, "--pages", asked.join(",")],
        ...(pin ? ["--prod-cookie", pin, "--cand-cookie", pin] : []),
        "--block-tags",
        ...(given ? ["--consent", consentText(given)] : []),
        ...["--record", from, "--output", join(scratch, "output")],
        // What the closing run asks for (`round-verify.ts`): a golden run is served from this recording alone.
        ...["--flows", flows.join(",") || "none", "--vitals-pages", "1", "--llm", "none"],
        // Its time follows the pages asked for (`runLimits`).
        ...["--plan-dir", dir],
      ],
      signal,
    );
    // Read whole, as `--golden` will: one cut before its requests were saved is refused there, by every gate.
    const rec = loadGolden(from);
    if ("error" in rec)
      return failed(
        `parity run left no recording (exit ${ran.exit}): ${said({ ...ran, err: ran.err ?? "" })}`,
      );
    const has = new Set((goldenPages(rec.rec.ctx) ?? []).map(normPath));
    const missing = pages.filter((p) => !has.has(normPath(p)));
    if (missing.length === pages.length)
      return failed(`production answered for none of the ${pages.length} page(s) recorded`);
    // Fewer pages than the one in use: a page it held would be measured on live production from now on, which is
    // worse than a recording that is older. Counted over the plan's pages, as `missing` is.
    const before = held ? loadGolden(held) : null;
    if (before && !("error" in before)) {
      const had = new Set((goldenPages(before.rec.ctx) ?? []).map(normPath));
      const lost = pages.filter((p) => had.has(normPath(p)) && !has.has(normPath(p)));
      if (pages.length - missing.length < pages.filter((p) => had.has(normPath(p))).length)
        return failed(
          `the new recording holds ${pages.length - missing.length} of the ${pages.length} page(s), the one in use more: it is kept (not held now: ${lost.join(", ")})`,
        );
    }
    writeFileSync(join(from, CONSENT_FILE), `${JSON.stringify(consent, null, 2)}\n`);
    // Into the recording before it is adopted: the file moves with it, and is replaced with it.
    const varies = await measured(from, join(scratch, "varies"), ab, measure);
    const opened = await openingsOf(from, dir, signal, deps.parity);
    const { recordedAt } = withWriteLock(dir, () => replaceGolden(dir, from, { ab })).pointer;
    return end({
      ...{ status: "recorded", recordedAt, pages: pages.length - missing.length, missing, ab },
      reason: `production as it was at ${recordedAt}${missing.length ? `; not held, measured on live production: ${missing.join(", ")}` : ""}; ${variants}; recorded without the tag manager, ${given ? `the consent given by ${where}:${name}` : `the consent banner clicked on each load (${consent.reason})`}; ${varies}; ${opened}`,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

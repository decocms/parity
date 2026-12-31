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
 *     `parity golden replace` puts a newer one in its place.
 */
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadGolden } from "../engine/golden.ts";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type GoldenPointer, goldenPages, replaceGolden } from "../migrate/golden.ts";
import { loadPlan } from "../migrate/plan.ts";
import { capabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { filterInScope, resolveRoutesScope } from "../scope/routes.ts";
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
  | { status: "recorded"; recordedAt: string; pages: number; missing: string[]; reason: string }
  | { status: "kept"; recordedAt: string | null; reason: string }
  | { status: "failed"; reason: string };

export async function runGolden(
  o: { dir: string; signal?: AbortSignal },
  deps: { parity: PageLoopDeps["parity"] },
): Promise<GoldenOutcome> {
  const dir = resolve(o.dir);
  const end = (out: GoldenOutcome): GoldenOutcome => {
    emitEvent(dir, "golden-end", out);
    return out;
  };
  const failed = (reason: string) => end({ status: "failed", reason });
  const gate = contractGate(dir);
  if (gate) return failed(`production was not recorded: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const held = goldenDir(dir);
  if (held) {
    const at =
      state.golden?.recordedAt ?? readJson<GoldenPointer>(join(held, CONTEXT_FILE))?.recordedAt;
    return end({
      status: "kept",
      recordedAt: at ?? null,
      reason: `production's recording of ${at ?? "an unknown date"} is kept`,
    });
  }
  const plan = loadPlan(dir);
  const prod = state.source?.prodUrl ?? plan?.url;
  if (!plan || !prod) return failed(`no ${plan ? "production URL" : "plan"} is recorded`);
  const routes = resolveRoutesScope(dir);
  const pages = filterInScope(
    plan.pages.filter((p) => p.status !== "skipped"),
    routes.state === "valid" ? routes.scope : null,
    (p) => p.path,
  ).kept.map((p) => p.path);
  // `--pages` is comma-separated: a path with one cannot be asked for, and ends as missing.
  const asked = pages.filter((p) => !p.includes(","));
  if (!asked.length) return failed("the plan has no page in scope to record");
  const off = capabilitiesOff(dir);
  const flows = CLOSING_FLOWS.filter((f) => !offOwner(off, "flows", f));

  // On `.parity/`'s own disk, so it moves into place by a rename; by a fixed name, so a killed try leaves one at most.
  const scratch = join(captureOut(dir), "golden.recording");
  rmSync(scratch, { recursive: true, force: true });
  try {
    const from = join(scratch, "recording");
    emitEvent(dir, "golden-start", { pages: asked });
    const ran = await deps.parity(
      [
        ...["run", "--prod", prod, "--cand", prod, "--pages", asked.join(",")],
        ...["--record", from, "--output", join(scratch, "output")],
        // What the closing run asks for (`round-verify.ts`): a golden run is served from this recording alone.
        ...["--flows", flows.join(",") || "none", "--vitals-pages", "1", "--llm", "none"],
        // `run` stops itself at 30 minutes, which a plan of many pages passes.
        ...["--plan-dir", dir, "--timeout", String(30 + 3 * asked.length)],
      ],
      o.signal ?? new AbortController().signal,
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
    const { recordedAt } = withWriteLock(dir, () => replaceGolden(dir, from)).pointer;
    return end({
      ...{ status: "recorded", recordedAt, pages: pages.length - missing.length, missing },
      reason: `production as it was at ${recordedAt}${missing.length ? `; not held, measured on live production: ${missing.join(", ")}` : ""}`,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

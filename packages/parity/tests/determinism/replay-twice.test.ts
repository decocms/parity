import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_CHECKS,
  ALL_CHECKS_BY_NAME,
  type Check,
  runAllChecks,
} from "../../src/checks/index.ts";
import type { CaptureResult } from "../../src/commands/heatmap.ts";
import { replayRecording } from "../../src/replay/replay.ts";
import type { CheckResult, PageCapture, Viewport } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { record } from "../replay/helpers.ts";
import { normalizeReplay } from "./normalize.ts";

/**
 * Same recording, replayed twice: the checks' full output must be identical. Live runs cannot
 * answer this (prod moves between runs); a frozen input can.
 *
 * NOT exercised: anything the capture itself varies (Math.random / Date.now in the page, lazy
 * loading, CDN variance) — the recording freezes the result of that, not its cause. Flows (no
 * FlowCapture), LLM-backed checks, and the real heatmap box trees of a browser (the probes here
 * are hand-built; only two pages carry a box tree) are not covered either.
 */

const cleanups: Array<() => void> = [];
function tmp(): string {
  const t = makeTmpDir("determinism-");
  cleanups.push(t.cleanup);
  return t.path;
}
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const W = 200;
const H = 400;
function png(path: string, buttonY?: number): string {
  const p = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (W * y + x) << 2;
      const on = buttonY !== undefined && x >= 40 && x < 160 && y >= buttonY && y < buttonY + 30;
      p.data[i] = on ? 20 : 240;
      p.data[i + 1] = on ? 20 : 240;
      p.data[i + 2] = on ? 200 : 240;
      p.data[i + 3] = 255;
    }
  }
  writeFileSync(path, PNG.sync.write(p));
  return path;
}

const PROD_HTML = (t: string) =>
  `<html><head><title>${t}</title><meta name="description" content="d"><link rel="icon" href="/f.ico"></head><body><h1>${t}</h1><img src="a.jpg"><img src="b.jpg"><a href="/x">x</a></body></html>`;
const CAND_HTML = (t: string) =>
  `<html><head><title>${t} v2</title><link rel="icon" href="/g.ico"></head><body><h1>${t}</h1><img src="a.jpg" loading="lazy"><a href="/y">y</a></body></html>`;

function probe(shot: string, repeat: string | null, y?: number): CaptureResult {
  return {
    side: {
      selector: null,
      matches: null,
      rect: null,
      screenshot: shot,
      imageHosts: [],
      devicePixelRatio: 1,
      fontsStatus: "loaded",
      horizontalOverflow: null,
    },
    repeatScreenshot: repeat,
    boxTree:
      y === undefined
        ? undefined
        : {
            found: true,
            truncated: false,
            nodes: [
              {
                key: "main>button",
                tag: "button",
                depth: 0,
                label: 'button "Buy"',
                rect: { x: 40, y, width: 120, height: 30 },
                styles: {},
                text: null,
              },
            ],
          },
  };
}

function buildCtx(dir: string) {
  mkdirSync(dir, { recursive: true });
  const prodPages: PageCapture[] = [];
  const candPages: PageCapture[] = [];
  const probes = new Map<string, CaptureResult>();
  const viewports: Viewport[] = ["mobile", "desktop"];
  for (const [pi, path] of ["/", "/a", "/b"].entries()) {
    for (const viewport of viewports) {
      const stem = `${pi}-${viewport}`;
      // Only the home pages differ visually; the others are identical, so the visual check sees
      // both a finding and clean pairs.
      const shifted = pi === 0;
      const ps = png(join(dir, `p-${stem}.png`), 100);
      const pr = png(join(dir, `p-${stem}-repeat.png`), 100);
      const cs = png(join(dir, `c-${stem}.png`), shifted ? 130 : 100);
      const mk = (side: "prod" | "cand", shot: string, html: string, base: string) =>
        makePageCapture({
          url: `${base}${path}`,
          finalUrl: `${base}${path}`,
          viewport,
          side,
          html,
          screenshotPath: shot,
          // 404 on one candidate page, so http-status-parity has something to say.
          status: side === "cand" && pi === 2 ? 404 : 200,
        });
      prodPages.push(mk("prod", ps, PROD_HTML(`Page ${pi}`), "https://example.com"));
      candPages.push(mk("cand", cs, CAND_HTML(`Page ${pi}`), "https://candidate.example.com"));
      probes.set(ps, probe(ps, pr, 100));
      probes.set(cs, probe(cs, null, shifted ? 130 : 100));
    }
  }
  return makeContext({
    prodPages,
    candPages,
    viewports,
    visualProbes: probes,
    outDir: join(dir, "out"),
  });
}

// A fetching check, several multi-issue checks and the visual one; the rest of the 40 add noise
// without adding a different kind of behaviour.
const NAMES = [
  "meta-seo-parity",
  "html-structural-diff",
  "http-status-parity",
  "image-loading-health",
  "favicon-parity",
  "visual-regression-keyframes",
];

async function recordFixture() {
  const base = tmp();
  const recDir = join(base, "rec");
  const ctx = buildCtx(join(base, "src"));
  // Reversed: the recorded selection is not in registration order, as `--only a,b` is not.
  await record(recDir, ctx, [...NAMES].reverse(), () => new Response("ok", { status: 200 }));
  return { base, recDir };
}

describe("replaying one recording twice", () => {
  it("gives identical checks, issues, verdict and score, in the same order", async () => {
    const { base, recDir } = await recordFixture();
    const replay = async (n: number) => {
      const outDir = join(base, `out-${n}`);
      const r = await replayRecording(recDir, { outDir });
      return { r, norm: normalizeReplay(r, { rec: recDir, out: outDir, base }) };
    };
    const a = await replay(1);
    const b = await replay(2);

    // Floors: two empty results are trivially equal.
    expect(a.r.checks.length).toBe(NAMES.length);
    expect(a.r.issues.length).toBeGreaterThanOrEqual(5);
    expect(a.r.checks.filter((c) => c.issues.length >= 2).length).toBeGreaterThanOrEqual(2);
    expect(a.r.issues.some((i) => i.id.startsWith("visual:heatmap:"))).toBe(true);
    expect(a.r.pagePairs).toBe(6);
    expect(a.r.incomplete).toBe(false);

    expect(b.norm).toEqual(a.norm);
    expect(b.r.verdict.score).toBe(a.r.verdict.score);
    // Registration order is the contract, not just a stable one.
    const reg = ALL_CHECKS.map((c) => c.name);
    const got = a.r.checks.map((c) => c.name);
    expect(got).toEqual([...got].sort((x, y) => reg.indexOf(x) - reg.indexOf(y)));
  }, 60_000);

  it("the normalizer is not hiding a difference: a changed issue id is caught", async () => {
    const { base, recDir } = await recordFixture();
    const r = await replayRecording(recDir, { outDir: join(base, "o") });
    const n1 = normalizeReplay(r, { rec: recDir });
    const mutated = structuredClone(r);
    mutated.issues[0] = { ...mutated.issues[0]!, id: "x" };
    expect(normalizeReplay(mutated, { rec: recDir })).not.toEqual(n1);
  }, 60_000);
});

describe("compared / passed counts across replays", () => {
  it("are deterministic, and the normalizer compares them instead of treating them as varying", async () => {
    const { base, recDir } = await recordFixture();
    const r = await replayRecording(recDir, { outDir: join(base, "o") });
    const i = r.checks.findIndex((c) => (c.compared ?? 0) > 0);
    // Floor: with no counting check in the fixture the assertions below compare nothing.
    expect(i).toBeGreaterThanOrEqual(0);
    const mutated = structuredClone(r);
    mutated.checks[i] = { ...mutated.checks[i]!, compared: (mutated.checks[i]!.compared ?? 0) + 1 };
    expect(normalizeReplay(mutated, { rec: recDir })).not.toEqual(normalizeReplay(r, { rec: recDir }));
  }, 60_000);
});

describe("runAllChecks result order", () => {
  it("is registration order whatever the completion order, and `out` fills as checks finish", async () => {
    const regs = ALL_CHECKS.slice(0, 4);
    // Each stand-in waits on a gate the test opens by hand: completion order is chosen, not raced.
    for (const finishOrder of [
      [0, 1, 2, 3],
      [3, 1, 0, 2],
    ]) {
      const gates: Array<() => void> = [];
      const swapped = regs.map((real, i) => {
        const stub: Check = async () => {
          await new Promise<void>((r) => gates.push(() => r()));
          return {
            name: `c${i}`,
            status: "pass",
            severity: "low",
            durationMs: 0,
            summary: "",
            issues: [],
          };
        };
        const reg = ALL_CHECKS.indexOf(real);
        const byName = Object.keys(ALL_CHECKS_BY_NAME).find((k) => ALL_CHECKS_BY_NAME[k] === real);
        ALL_CHECKS[reg] = stub;
        ALL_CHECKS_BY_NAME[byName as string] = stub;
        return { reg, byName: byName as string, real };
      });
      try {
        const out: CheckResult[] = [];
        // The filter Set is in reverse registration order: the result must not follow it.
        const filter = new Set(swapped.map((s) => s.byName).reverse());
        const p = runAllChecks(makeContext(), out, filter);
        await new Promise((r) => setTimeout(r, 0));
        // The stubs start in the sorted order, so gates[k] belongs to registration index k.
        expect(gates).toHaveLength(4);
        const landed: string[] = [];
        for (const k of finishOrder) {
          gates[k]?.();
          await new Promise((r) => setTimeout(r, 0));
          landed.push(out[out.length - 1]?.name as string);
          expect(out.length).toBe(landed.length);
        }
        // Mid-run `out` really was in completion order (crash-safety). The last arrival is not
        // checked: it is the moment the whole set is reordered in place.
        expect(landed.slice(0, -1)).toEqual(finishOrder.slice(0, -1).map((k) => `c${k}`));
        const done = await p;
        expect(done).toBe(out);
        expect(out.map((r) => r.name)).toEqual(["c0", "c1", "c2", "c3"]);
      } finally {
        for (const s of swapped) {
          ALL_CHECKS[s.reg] = s.real;
          ALL_CHECKS_BY_NAME[s.byName] = s.real;
        }
      }
    }
  });
});

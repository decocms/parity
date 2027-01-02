import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import {
  goldenPending,
  heatmapBrief,
  planStep,
  promptFor,
  selfCheckOf,
  selfCheckOn,
} from "../../src/hub/page-loop-steps.ts";
import { porterPrompt } from "../../src/hub/porting.ts";
import { type SelfCheckInput, selfCheckBrief } from "../../src/hub/self-check.ts";
import { CONTEXT_FILE } from "../../src/storage/capture-store.ts";
import type { InteractionHint } from "../../src/types/migrate.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const hint = (o: Partial<InteractionHint>): InteractionHint => ({
  ...{ selector: "button.x", kind: "button", label: "x", e2eKey: null, animation: null },
  ...{ hasHoverRule: false, hasFocusRule: false },
  ...o,
});
const full: SelfCheckInput = {
  ...{ agent: "porter", on: true, planDir: "/t/.parity", goldenDir: "/t/.parity/golden" },
  ...{ preview: { url: "http://127.0.0.1:4100", key: "task:parity/port-1-hero" } },
  ...{ prodUrl: "https://example.com", component: "Hero", selector: "section.hero" },
  pages: [{ path: "/", kind: "home" }],
};
const commands = (text: string) => text.split("\n").filter((l) => /^ {4}parity |`parity /.test(l));

describe("what an author is told to measure", () => {
  it("one component check against the recording, and a load check of every page it is on", () => {
    const text = selfCheckBrief({ ...full, pages: [{ path: "/" }, { path: "/sale" }] });
    const cmds = commands(text);
    // preview up, heatmap, two probes, locate, bench: counted first, so an empty brief cannot pass below.
    expect(cmds).toHaveLength(6);
    expect(cmds[0]).toContain("parity preview up --dir /t/.parity --key 'task:parity/port-1-hero'");
    expect(cmds[1]).toContain(
      "parity heatmap --golden /t/.parity/golden --prod https://example.com/ --cand http://127.0.0.1:4100/ --selector 'section.hero'",
    );
    expect(
      cmds.filter((c) => c.includes("parity probe --cand http://127.0.0.1:4100")),
    ).toHaveLength(2);
    expect(text).toMatch(/at most two corrections/);
    expect(text).toMatch(/approves nothing/);
  });

  it("measures into a folder of the component's own: it goes along with the task", () => {
    const out = (component: string) =>
      /--out-dir (\S+)/.exec(selfCheckBrief({ ...full, component }))?.[1];
    expect(out("Hero")).toMatch(/\/qa\/self-check\/hero-/);
    expect(out("Hero")).not.toBe(out("Shelf"));
  });

  it("what opens from it is compared open, also for a row that is only an opening (no element at load)", () => {
    const text = selfCheckBrief({ ...full, opens: 2 });
    const cmds = commands(text);
    expect(cmds).toHaveLength(6);
    expect(cmds.at(-3)).toContain(
      "parity open-states compare --dir /t/.parity --cand http://127.0.0.1:4100 --only 'Hero'",
    );
    const only = selfCheckBrief({ ...full, selector: null, opens: 1, component: "minicart-open" });
    expect(only).not.toMatch(/not measured/);
    const c = commands(only);
    expect(c.some((l) => l.includes("parity heatmap"))).toBe(false);
    expect(c.some((l) => l.includes("--only 'minicart-open'"))).toBe(true);
    expect(c.join("\n")).not.toContain("undefined");
    // No opening: the brief is as it was.
    expect(selfCheckBrief(full)).not.toContain("open-states");
  });

  it("a global component is loaded on a bounded set of pages, and says the rest are QA's", () => {
    const pages = Array.from({ length: 9 }, (_, i) => ({ path: `/p${i}` }));
    const text = selfCheckBrief({ ...full, pages });
    expect(commands(text).filter((c) => c.includes("parity probe"))).toHaveLength(6);
    expect(text).toMatch(/first 6 of 9; QA judges the rest/);
  });

  it("gives only the extra commands this component calls for, filled in", () => {
    const extras = (o: Partial<SelfCheckInput>) =>
      selfCheckBrief({ ...full, ...o })
        .split("\n")
        .filter((l) => l.startsWith("- "));
    const plain = extras({ agent: "fixer" });
    expect(plain).toHaveLength(1);
    expect(plain[0]).toContain("parity locate --golden /t/.parity/golden");
    const rich = extras({
      interactions: [
        hint({ hasHoverRule: true }),
        hint({ e2eKey: "minicartTrigger", selector: "a.cart" }),
      ],
      pages: [
        { path: "/c/shoes", kind: "plp" },
        { path: "/p/1", kind: "pdp" },
      ],
    });
    expect(rich).toHaveLength(6);
    expect(rich.join("\n")).toContain("parity states --prod https://example.com/c/shoes");
    expect(rich.join("\n")).toContain("prod's trigger is `a.cart`");
    expect(rich.join("\n")).toContain(
      "parity inventory --kind plp --cand http://127.0.0.1:4100 --prod https://example.com --page '/c/shoes'",
    );
    expect(rich.join("\n")).toContain("parity inventory --kind pdp");
    expect(rich.join("\n")).toContain("parity bench --component 'Hero'");
    // A target whose commit has no bench route cannot mount the component: `bench` is not named. Not known: it stays.
    const bench = (benchRoute?: string | null) =>
      extras({ benchRoute }).some((l) => l.includes("parity bench"));
    expect(bench(null)).toBe(false);
    expect(bench(undefined)).toBe(true);
    expect(bench("src/routes/__parity.bench.tsx")).toBe(true);
  });

  it("with nothing to measure on, or with the switch off, it is never a pass", () => {
    for (const o of [{ preview: undefined }, { goldenDir: undefined }, { selector: null }]) {
      const text = selfCheckBrief({ ...full, ...o });
      expect(text).toMatch(/not measured/);
      expect(commands(text)).toEqual([]);
      expect(text).toMatch(/Never call it passed/);
    }
    const off = selfCheckBrief({ ...full, on: false });
    expect(off).toMatch(/Self check: off/);
    expect(commands(off)).toEqual([]);
  });

  it("while production is being recorded it is not yet, never live production in its place", () => {
    const text = selfCheckBrief({ ...full, goldenDir: undefined, recording: true });
    expect(text).toMatch(/Self check: not yet/);
    expect(text).toContain('"why": "not yet: production is being recorded"');
    expect(commands(text)).toEqual([]);
    expect(text).toMatch(/Never call it passed/);
    // A recording already held is measured on, whatever the log says.
    expect(commands(selfCheckBrief({ ...full, recording: true }))).toHaveLength(5);
  });
});

describe("what the hub stores of a self check", () => {
  it("the switch is on unless the state says false", () => {
    expect([selfCheckOn({}), selfCheckOn(null), selfCheckOn({ selfCheck: false })]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("a missing or malformed report is not measured, never a pass", () => {
    expect(selfCheckOf({}, true)).toEqual({
      on: true,
      measured: false,
      why: "the author reported no self check",
    });
    expect(
      selfCheckOf({ selfCheck: { measured: "yes", verdict: "identical" } }, true),
    ).toMatchObject({
      measured: false,
    });
    expect(selfCheckOf({ selfCheck: { measured: false } }, true).verdict).toBeUndefined();
    expect(selfCheckOf({ selfCheck: { measured: true } }, false)).toMatchObject({
      on: false,
      measured: false,
    });
  });

  it("what it measured, bounded", () => {
    const got = selfCheckOf(
      {
        selfCheck: {
          ...{ measured: true, verdict: "differs", corrections: 2 },
          remaining: Array.from(
            { length: 30 },
            (_, i) => `footer gap ${i}: the footer's own margin`,
          ),
          pages: [
            { path: "/", loads: true },
            { path: "/p/1", loads: "no" },
          ],
        },
      },
      true,
    );
    expect(got).toMatchObject({ measured: true, verdict: "differs", corrections: 2 });
    expect(got.remaining).toHaveLength(10);
    expect(got.pages).toEqual([
      { path: "/", loads: true },
      { path: "/p/1", loads: false },
    ]);
  });
});

describe("the findings a fixer starts from", () => {
  it("are the verdict, each finding and the placement, not the JSON's tail", () => {
    const out = JSON.stringify({
      verdict: "differs",
      viewports: [
        { label: "mobile", verdict: "identical", findings: [] },
        {
          ...{ label: "desktop", verdict: "differs", reason: "212 pixels differ" },
          findings: [
            { type: "color", summary: 'a "Buy" background-color: rgb(0, 0, 0) → rgb(1, 1, 1)' },
          ],
          placement: { judged: ["it starts 20px right of prod's"], named: ["it sits 30px lower"] },
          heatmapPath: "/tmp/x.png",
        },
      ],
    });
    const brief = heatmapBrief(out, ".buy") ?? "";
    expect(brief.split("\n")).toEqual([
      "heatmap .buy: differs",
      "- desktop: differs: 212 pixels differ",
      '  - [color] a "Buy" background-color: rgb(0, 0, 0) → rgb(1, 1, 1)',
      "  - [placement] it starts 20px right of prod's",
      "  - [not this component's] it sits 30px lower",
    ]);
    expect(heatmapBrief("Error: chromium crashed")).toBeUndefined();
  });
});

describe("the hub's own steps and briefs", () => {
  let t: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    t = makeTmpDir();
    dir = join(t.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => t.cleanup());
  const record = () => {
    mkdirSync(join(dir, "golden"), { recursive: true });
    writeFileSync(join(dir, "golden", CONTEXT_FILE), "{}");
  };

  it("the deterministic step reads production from the recording when there is one", () => {
    const argv = () => {
      const d = { do: "run", step: "deterministic", page: "/", round: 0 } as never;
      const x = {
        ...{ dir, state: {}, preview: "http://127.0.0.1:4100", rows: [] },
        plan: { url: "https://example.com", components: [{ name: "Footer", selector: "footer" }] },
        cards: [{ component: "Footer", kind: "style" }],
      } as never;
      return (planStep(d, x) as { parity: string[][] }).parity[0]?.join(" ") ?? "";
    };
    expect(argv()).not.toContain("--golden");
    record();
    expect(argv()).toContain(`--golden ${join(dir, "golden")}`);
    expect(argv()).toContain("--selector footer");
  });

  it("a porter gets its preview, the recording and the self check; with the switch off, none of it", () => {
    record();
    const row = {
      name: "Hero",
      role: "hero",
      file: null,
      selector: "section.hero",
      status: "pending",
    };
    const s = (state: object) =>
      ({
        plan: {
          ...{
            url: "https://example.com",
            components: [row],
            target: { name: "faststore-deco-file" },
          },
          ...{
            pages: [{ path: "/", kind: "home", components: ["Hero"] }],
            source: { kind: "vtex-io" },
          },
        },
        ...{ state, sourceDir: null, components: [], runs: [] },
      }) as never;
    const d = {
      component: "Hero",
      attempt: 1,
      branch: "parity/port-1-hero",
      batch: "parity/port-1",
    };
    const preview = { url: "http://127.0.0.1:4100", key: "task:parity/port-1-hero" };
    const on = porterPrompt(dir, t.path, s({}), { ...d, preview });
    expect(on).toContain("cand_url: http://127.0.0.1:4100\n");
    expect(on).toContain("preview_key: task:parity/port-1-hero\n");
    expect(on).toContain(`golden_dir: ${join(dir, "golden")}\n`);
    expect(on).toContain("## Self check: measure what you changed");
    const off = porterPrompt(dir, t.path, s({ selfCheck: false }), d);
    expect(off).not.toContain("cand_url:");
    expect(off).toContain("## Self check: off");
  });

  it("a porter that works while production is being recorded hands over with its self check not yet", () => {
    const row = {
      name: "Hero",
      role: "hero",
      file: null,
      selector: "section.hero",
      status: "pending",
    };
    const s = {
      plan: {
        ...{
          url: "https://example.com",
          components: [row],
          target: { name: "faststore-deco-file" },
        },
        ...{
          pages: [{ path: "/", kind: "home", components: ["Hero"] }],
          source: { kind: "vtex-io" },
        },
      },
      ...{ state: {}, sourceDir: null, components: [], runs: [] },
    } as never;
    const d = {
      component: "Hero",
      attempt: 1,
      branch: "parity/port-1-hero",
      batch: "parity/port-1",
    };
    expect(goldenPending(dir)).toBe(false);
    emitEvent(dir, "run-step-start", { id: "run-1", step: "golden", attempt: 1 });
    expect(goldenPending(dir)).toBe(true);
    const during = porterPrompt(dir, t.path, s, d);
    expect(during).toContain("## Self check: not yet");
    expect(during).not.toContain("golden_dir:");
    // In: the next porter measures on it.
    emitEvent(dir, "golden-end", { status: "recorded" });
    record();
    expect(goldenPending(dir)).toBe(false);
    const after = porterPrompt(dir, t.path, s, {
      ...d,
      preview: { url: "http://127.0.0.1:4100", key: "task:parity/port-1-hero" },
    });
    expect(after).toContain("## Self check: measure what you changed");
    // A recording that failed is not "being recorded": the brief says there is none.
    rmSync(join(dir, "golden"), { recursive: true });
    emitEvent(dir, "run-step-start", { id: "run-1", step: "golden", attempt: 2 });
    emitEvent(dir, "golden-end", { status: "failed", reason: "no browser" });
    expect(goldenPending(dir)).toBe(false);
  });

  it("a fixer starts from what sent it back, on the preview of its own branch", () => {
    record();
    const prompt = promptFor(
      {
        ...{
          do: "dispatch",
          agent: "fixer",
          page: "/",
          round: 1,
          attempt: 2,
          cards: ["C-1"],
          refs: [],
        },
        ...{ reason: "a card", facts: {} },
      } as never,
      {
        ...{ dir, state: {}, page: "/", rows: [], events: [], branch: "parity/c-1" },
        plan: {
          url: "https://example.com",
          pages: [{ path: "/", kind: "home", components: ["Footer"] }],
          components: [{ name: "Footer", selector: "footer" }],
        },
        cards: [{ id: "C-1", component: "Footer" }],
        ...{ preview: "http://127.0.0.1:4100", previewKey: "task:parity/c-1" },
      } as never,
    );
    expect(prompt).toContain("preview_key: task:parity/c-1\n");
    expect(prompt).toContain("Start from the findings that sent this back");
    expect(prompt).toContain("parity preview up --dir");
    expect(prompt).toContain("--selector 'footer'");
  });
});

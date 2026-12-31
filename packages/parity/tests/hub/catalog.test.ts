import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCatalog } from "../../src/hub/catalog.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchResult } from "../../src/hub/dispatch.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let t: ReturnType<typeof makeTmpDir>;
let dir: string;

function put(path: string, body: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
}
function setState(over: Record<string, unknown> = {}, autonomy: Record<string, unknown> = {}) {
  put(join(dir, "migration.json"), {
    phase: "catalog",
    siteProfile: "commerce",
    autonomy: {
      mode: "autonomous",
      confirmedAt: "2026-12-30T10:00:00.000Z",
      decisions: "owner",
      ...autonomy,
    },
    source: { kind: "vtex-io", prodUrl: "https://www.example.com" },
    target: { commerce: "nuvemshop" },
    ...over,
  });
}
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const ends = () => readEvents(dir).filter((e) => e.type === "catalog-end");
const home = (run: string) => join(t.path, ".parity", "catalog", run, "target", "nuvemshop");

/** A scripted `parity catalog`: writes the files each phase writes, as the real one does. */
function fakeCatalog(o: { plan?: string; load?: number[]; verify?: unknown; err?: string } = {}) {
  const loads = [...(o.load ?? [0])];
  return vi.fn(async (args: string[], _signal: AbortSignal) => {
    const run = args[args.indexOf("--run") + 1] as string;
    if (o.err) return { exit: 1, out: "", err: o.err };
    if (args[0] === "plan") {
      put(join(home(run), "plan.jsonl"), o.plan ?? '{"key":"a"}\n');
      put(join(home(run), "plan.json"), {
        store: "1",
        ops: { "category:create": 1, "product:create": 3, "product:skip": 2 },
        superseded: 0,
      });
    }
    if (args[0] === "load") {
      put(join(home(run), "manifest.jsonl"), '{"key":"a"}\n');
      const exit = loads.shift() ?? 0;
      return { exit, out: "", err: exit ? "load: 1 records failed at level 2" : "" };
    }
    if (args[0] === "verify") {
      const v = o.verify ?? { sample: { checked: 4, mismatches: [] }, storefront: "skipped" };
      if (v) put(join(home(run), "verify.json"), v);
      return {
        exit: (v as { sample?: { mismatches?: unknown[] } })?.sample?.mismatches?.length ? 1 : 0,
        out: "",
        err: "",
      };
    }
    return { exit: 0, out: "", err: "" };
  });
}
const MAPPING = [
  { flag: "--from-color-spec", value: "COR", why: "the SKUs hold COR" },
  { flag: "--to-max-images", value: null, why: "default cap fits every product" },
];
const agent = (mapping: unknown = MAPPING) =>
  vi.fn(
    async () =>
      ({
        status: "done",
        dispatchId: "d-1",
        sessionId: null,
        text: `PARITY_RESULT: ${JSON.stringify({ refsUsed: [], ok: true, mapping, signal: "ok", blocked: null })}`,
      }) as DispatchResult,
  );
const phases = (c: ReturnType<typeof fakeCatalog>) => c.mock.calls.map(([a]) => a[0]);
const answer = (blocks: RegExp, a: string) => {
  const q = readQuestions(dir).find((x) => x.status === "open" && blocks.test(x.blocks ?? ""));
  if (!q) throw new Error(`no open question ${blocks}`);
  answerQuestion(dir, q.id, a, { by: "owner" });
  return q;
};

beforeEach(() => {
  t = makeTmpDir("parity-catalog-");
  dir = join(t.path, ".parity");
  setState();
});
afterEach(() => t.cleanup());

describe("runCatalog", () => {
  // False positives: a migration that moves no catalog is skipped, never planned or loaded.
  it.each([
    ["the catalog capability is off", { siteProfile: "content" }, /catalog is off/],
    [
      "both sides share the platform",
      { source: { commerce: "nuvemshop" } },
      /both sides run on nuvemshop/,
    ],
    ["no source module", { source: { kind: "shopify" } }, /no source module for shopify/],
    ["no target commerce", { target: {} }, /backend does not change/],
  ])("is skipped when %s", async (_, over, why) => {
    setState(over);
    const catalog = fakeCatalog();
    const out = await runCatalog({ dir }, { catalog });
    expect(out).toMatchObject({ status: "skipped", reason: expect.stringMatching(why) });
    expect(catalog).not.toHaveBeenCalled();
  });

  it("asks the owner the mapping, then the plan's counts, and writes only after both", async () => {
    const catalog = fakeCatalog();
    const dispatch = agent();
    let out = await runCatalog({ dir }, { catalog, dispatch });
    expect(out.status).toBe("waiting");
    expect(phases(catalog)).toEqual(["extract", "transform"]);
    answer(/^catalog: mapping/, "apply");

    out = await runCatalog({ dir }, { catalog, dispatch });
    expect(out.status).toBe("waiting");
    expect(phases(catalog)).not.toContain("load");
    expect(
      catalog.mock.calls.find(([a]) => a[0] === "transform" && a.includes("COR")),
    ).toBeTruthy();
    const q = answer(/^catalog: load/, "load");
    expect(q.question).toContain("4 create(s), 0 update(s), 2 skip(s)");

    out = await runCatalog({ dir }, { catalog, dispatch });
    expect(out).toMatchObject({ status: "loaded", differences: 0 });
    // No candidate, no product page opened: it says so, and never reads as pages checked.
    expect(out.reason).toContain("no PDP was checked");
    const load = catalog.mock.calls.find(([a]) => a[0] === "load")?.[0] ?? [];
    expect(load).toContain("--yes");
    expect(load).not.toContain("--resume");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(state().catalog.verified).toBe(true);
  });

  it("under a delegated contract and a grant, logs each mapping decision and loads in one visit", async () => {
    setState({}, { decisions: "delegated", authorized: ["catalog-load:all"] });
    const catalog = fakeCatalog();
    const out = await runCatalog({ dir }, { catalog, dispatch: agent() });
    expect(out.status).toBe("loaded");
    const decisions = readEvents(dir).filter((e) => e.type === "decision");
    expect(decisions).toHaveLength(MAPPING.length);
    expect(decisions.every((d) => d.delegated === true && d.surface === "catalog")).toBe(true);
    expect(readQuestions(dir)).toEqual([]);
  });

  it("asks again when the approved plan changed, and writes nothing on the old answer", async () => {
    setState({}, { decisions: "delegated" });
    const catalog = fakeCatalog();
    await runCatalog({ dir }, { catalog, dispatch: agent() });
    const first = answer(/^catalog: load/, "load");
    const run = state().catalog.runs[0];
    put(join(home(run), "plan.jsonl"), '{"key":"b"}\n'); // re-planned by hand after the yes
    const replanned = fakeCatalog({ plan: '{"key":"c"}\n' });
    const out = await runCatalog({ dir }, { catalog: replanned, dispatch: agent() });
    expect(out.status).toBe("waiting");
    expect(phases(replanned)).toEqual(["transform", "plan"]);
    const open = readQuestions(dir).filter((q) => q.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]?.id).not.toBe(first.id);
  });

  it("resumes a partial load from its manifest, without planning again", async () => {
    setState({}, { decisions: "delegated", authorized: ["catalog-load:all"] });
    const catalog = fakeCatalog({ load: [1, 0] });
    const out = await runCatalog({ dir }, { catalog, dispatch: agent() });
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/resumes from its manifest/),
    });
    catalog.mockClear();
    expect((await runCatalog({ dir }, { catalog, dispatch: agent() })).status).toBe("loaded");
    expect(phases(catalog)).toEqual(["load", "verify"]);
    expect(catalog.mock.calls[0]?.[0]).toContain("--resume");
  });

  it("fails a verify that compared nothing, never a pass", async () => {
    setState({}, { decisions: "delegated", authorized: ["catalog-load:all"] });
    const catalog = fakeCatalog({ verify: { sample: { checked: 0, mismatches: [] } } });
    const out = await runCatalog({ dir }, { catalog, dispatch: agent() });
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/compared nothing/),
    });
    expect(state().catalog.verified).toBeUndefined();
  });

  it("says the differences with their count in a question, and goes on only when the owner accepts", async () => {
    setState({}, { decisions: "delegated", authorized: ["catalog-load:all"] });
    const verify = {
      sample: { checked: 5, mismatches: [{}, {}] },
      storefront: { pdpChecked: 3, pdp200: 2 },
    };
    const catalog = fakeCatalog({ verify });
    const out = await runCatalog({ dir }, { catalog, dispatch: agent() });
    expect(out).toMatchObject({
      status: "waiting",
      reason: expect.stringContaining("3 difference(s)"),
    });
    answer(/^catalog: verify/, "accept");
    expect(await runCatalog({ dir }, { catalog, dispatch: agent() })).toMatchObject({
      status: "loaded",
      differences: 3,
    });
    expect(state().catalog.verified).toBeUndefined();
  });

  it("asks once for a refused credential, and never shows it", async () => {
    const secret = "not-a-real-token";
    const tools = () => ({
      env: { NUVEMSHOP_ADMIN_TOKEN: secret },
      secrets: { NUVEMSHOP_ADMIN_TOKEN: secret },
    });
    const catalog = fakeCatalog({ err: `401 Unauthorized for bearer ${secret}` });
    for (let i = 0; i < 2; i++) await runCatalog({ dir, tools }, { catalog, dispatch: agent() });
    const asked = readQuestions(dir);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.blocks).toBe("catalog: credential");
    expect(ends().map((e) => e.status)).toEqual(["waiting", "waiting"]);
    const written =
      readFileSync(join(dir, "questions.jsonl"), "utf8") +
      readFileSync(join(dir, "events.jsonl"), "utf8");
    expect(written).not.toContain(secret);

    const missing = fakeCatalog();
    setState();
    await runCatalog(
      { dir, tools: () => ({ error: "no nuvemshop credential" }) },
      { catalog: missing },
    );
    expect(missing).not.toHaveBeenCalled();
  });
});

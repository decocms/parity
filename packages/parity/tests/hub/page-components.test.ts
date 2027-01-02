import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { emitEvent } from "../../src/events.ts";
import { componentsToMeasure, measurePageComponents } from "../../src/hub/page-components.ts";
import { type PageLoopDeps, runPageLoop } from "../../src/hub/page-loop.ts";
import { loadRouterInput } from "../../src/hub/router-input.ts";
import type { RouterCard, RouterRun } from "../../src/hub/router.ts";
import { type PlanComponent, loadPlan } from "../../src/migrate/plan.ts";
import { readQuestions } from "../../src/questions.ts";
import { site } from "./page-loop.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let s: ReturnType<typeof site>;
beforeEach(() => vi.stubEnv("PARITY_HUB_URL", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  s?.cleanup();
});
const loop = (over: Partial<PageLoopDeps> = {}, signal?: AbortSignal) =>
  runPageLoop({ dir: s.dir, page: "/", signal }, { ...s.deps, ...over });
const audits = () => s.called.filter((a) => a[0] === "plan" && a[1] === "audit");
const said = () => s.events("page-components") as Array<Record<string, unknown>>;
const shelf = () => loadPlan(s.dir)?.components[0] as PlanComponent;
const machine = (over: Partial<CapacityInputs> = {}) =>
  decideCapacity({
    ...{ cores: 16, load1: 1, availableGB: 40, swapUsedGB: 0, swapTotalGB: 0, freeDiskGB: 500 },
    ...over,
  });
const FULL = machine({ availableGB: 1 });
/** `plan audit` held until `free()`, or until its signal stops it as the real process is stopped. */
const held = () => {
  let free = () => {};
  let signal: AbortSignal | undefined;
  const open = new Promise<void>((r) => {
    free = r;
  });
  const parity: PageLoopDeps["parity"] = async (args, sig, o) => {
    if (args[1] !== "audit") return s.deps.parity(args, sig, o);
    signal = sig;
    await Promise.race([
      open,
      new Promise<void>((r) => sig.addEventListener("abort", () => r(), { once: true })),
    ]);
    return sig.aborted ? { exit: null, out: "", err: "aborted" } : s.deps.parity(args, sig, o);
  };
  return { parity, free: () => free(), signal: () => signal };
};

describe("after a page is measured", () => {
  it("its components are, on the same candidate and page, and the page ends as it did", async () => {
    s = site();
    s.scores.splice(0, 1, 100);
    const out = await loop();
    expect(out).toMatchObject({ end: "stop", why: "target" });
    expect(audits()).toHaveLength(1);
    const args = audits()[0]?.join(" ");
    expect(args).toContain("--cand https://cand.example.com");
    expect(args).toContain("--page / --only Shelf --limit 1 --max-minutes 3");
    // No recording is held here: production is read live, as the page's measurement read it.
    expect(args).not.toContain("--golden");
    expect(shelf().verified).toMatchObject({ verdict: "pass", page: "/" });
    expect(said()).toEqual([
      expect.objectContaining({ page: "/", outcome: "measured", asked: 1, identical: 1, left: 0 }),
    ]);
    // Measured, and nothing changed since: the next loop of the page opens no browser and says nothing.
    await loop();
    expect(audits()).toHaveLength(1);
    expect(said()).toHaveLength(1);
  });

  it("runs beside the next step: the triage starts while the components are still being measured", async () => {
    s = site();
    const h = held();
    let during: number | undefined;
    const triage = s.agents.triager?.[0] as NonNullable<typeof s.agents.triager>[number];
    s.agents.triager = [
      (i) => {
        during = said().length;
        h.free();
        return triage(i);
      },
    ];
    await loop({ parity: h.parity });
    expect(during).toBe(0);
    expect(said()).toHaveLength(1);
  });

  it("a component that differs changes no decision, no row's status and asks nobody", async () => {
    const run = async (verdict: "pass" | "fail") => {
      s = site();
      s.scores.splice(0, 1, 100);
      s.commands["plan audit"] = [(args) => s.audited(args, verdict)];
      const first = await loop();
      const again = await loop();
      const got = { decisions: [...first.decisions, ...again.decisions], end: again.end };
      expect(shelf()).toMatchObject({ status: "done", verified: { verdict } });
      expect(readQuestions(s.dir)).toEqual([]);
      if (verdict === "pass") s.cleanup();
      return { ...got, why: again.why };
    };
    const identical = await run("pass");
    expect(identical.decisions.length).toBeGreaterThan(0);
    expect(await run("fail")).toEqual(identical);
    expect(said()[0]).toMatchObject({ outcome: "measured", identical: 0, differs: 1 });
  });

  it("a command that measured nothing, or broke, is said with its reason and never as measured", async () => {
    for (const reply of [
      () => ({ exit: 2, out: "" }),
      () => {
        throw new Error("no such command");
      },
    ]) {
      s = site();
      s.scores.splice(0, 1, 100);
      s.commands["plan audit"] = [reply];
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      expect(await loop()).toMatchObject({ end: "stop", why: "target" });
      expect(shelf().verified).toBeUndefined();
      expect(said()).toHaveLength(1);
      expect(said()[0]).toMatchObject({ outcome: "failed", identical: 0, left: 1 });
      expect(said()[0]?.reason).toBeTruthy();
      s.cleanup();
    }
  });

  it("a machine with no room beside the agents skips it, and says so", async () => {
    s = site();
    s.scores.splice(0, 1, 100);
    const input: typeof loadRouterInput = (dir, page, o) =>
      loadRouterInput(dir, page, { ...o, output: join(dir, "out"), capacity: FULL });
    expect(await loop({ input })).toMatchObject({ end: "stop", why: "target" });
    expect(audits()).toEqual([]);
    expect(said()).toEqual([
      expect.objectContaining({
        outcome: "skipped",
        reason: expect.stringContaining("no room beside the agents"),
      }),
    ]);
  });

  it("a run that is stopped stops it", async () => {
    s = site();
    s.scores.splice(0, 1, 100);
    const h = held();
    const stop = new AbortController();
    const parity: PageLoopDeps["parity"] = (args, sig, o) => {
      if (args[1] === "audit") setTimeout(() => stop.abort(new Error("the run was paused")), 20);
      return h.parity(args, sig, o);
    };
    await loop({ parity }, stop.signal);
    expect(h.signal()?.aborted).toBe(true);
    expect(said()).toEqual([
      expect.objectContaining({ outcome: "stopped", reason: "the run was paused", left: 1 }),
    ]);
  });

  it("gives its room to an agent that waits for a full machine", async () => {
    s = site();
    const h = held();
    let full = false;
    const other = { id: "d-other", agent: "fixer", page: "/other" };
    const parity: PageLoopDeps["parity"] = (args, sig, o) => {
      if (args[1] === "audit") {
        // Another page's agent runs, and the machine fills up: this page's next agent has to wait.
        emitEvent(s.dir, "agent-start", other);
        full = true;
        sig.addEventListener("abort", () => {
          full = false;
          emitEvent(s.dir, "agent-stop", { ...other, ok: true });
        });
      }
      return h.parity(args, sig, o);
    };
    const input: typeof loadRouterInput = (dir, page, o) =>
      loadRouterInput(dir, page, {
        ...{ ...o, output: join(dir, "out"), capacity: full ? FULL : machine() },
      });
    const out = await loop({ parity, input });
    expect(said()[0]).toMatchObject({ outcome: "stopped", reason: "an agent needs the room" });
    expect(out.decisions.join()).toContain("dispatch triager");
  });
});

describe("the preview it is measured on", () => {
  const sha = "a".repeat(40);
  const cand = "http://127.0.0.1:4999";
  const serve = (now: string | null) =>
    s.put("previews.json", {
      previews: now ? [{ key: "branch:trunk", kind: "branch", url: cand, sha: now }] : [],
    });
  const measure = (parity: PageLoopDeps["parity"]) =>
    measurePageComponents(
      s.dir,
      {
        ...{ page: "/", prod: "https://shop.example.com", cand, commit: sha },
        ...{ asked: { names: ["Shelf"], touched: [] }, capacity: machine() },
        signal: new AbortController().signal,
      },
      parity,
    );

  it("gone, or at another commit: nothing is measured, and the reason says it", async () => {
    s = site();
    for (const now of [null, "b".repeat(40)]) {
      serve(now);
      await measure(s.deps.parity);
    }
    expect(audits()).toEqual([]);
    expect(said()).toHaveLength(2);
    for (const e of said())
      expect(e).toMatchObject({
        outcome: "skipped",
        reason: expect.stringContaining("no longer serves aaaaaaaa"),
      });
  });

  it("refreshed for a merge meanwhile: it stops, and keeps what it had read", async () => {
    s = site();
    serve(sha);
    const h = held();
    await measure((args, sig, o) => {
      s.audited(args, "pass");
      serve("b".repeat(40));
      return h.parity(args, sig, o);
    });
    expect(said()).toEqual([
      expect.objectContaining({ outcome: "stopped", commit: sha, identical: 1, left: 0 }),
    ]);
  });
});

describe("which components are measured", () => {
  const T = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
  const read = (at: number, verdict = "pass", page: string | undefined = "/") =>
    ({ at: T(at), verdict, against: "prod", page }) as PlanComponent["verified"];
  const comp = (name: string, over: Partial<PlanComponent> = {}) =>
    ({ name, scope: "page", status: "partial", selector: `.${name}`, ...over }) as PlanComponent;
  const ask = (components: PlanComponent[], cards: object[] = [], runs: object[] = []) => {
    const pages = [
      { path: "/", kind: "home", components: components.map((c) => c.name).filter((n) => n !== "Header") },
      { path: "/c", kind: "plp", components: [] },
    ];
    return componentsToMeasure(
      {
        plan: { components, pages } as unknown as NonNullable<ReturnType<typeof loadPlan>>,
        cards: cards as RouterCard[],
        runs: runs as RouterRun[],
      },
      "/",
    );
  };

  it("those never measured; what a QA said of a PR, or a parent's reading, is no measurement", () => {
    const got = ask([
      comp("Never"),
      comp("Said", { verified: { at: T(5), verdict: "pass", against: "prod" } }),
      comp("Child", { verified: read(5, "inherited") }),
      comp("Header", { scope: "global" }),
      comp("Measured", { verified: read(5) }),
      comp("CouldNot", { verified: read(5, "inconclusive") }),
      comp("Differs", { verified: read(5, "fail") }),
    ]);
    expect(got).toEqual({ names: ["Never", "Said", "Child", "Header"], touched: [] });
  });

  it("those changed since: by a PR of the page, by a card or a writer that names them", () => {
    const rows = [
      comp("Shelf", { verified: read(5) }),
      comp("Banner", { verified: read(9) }),
      comp("Header", { scope: "global", verified: read(5) }),
    ];
    expect(ask(rows, [{ page: "/", mergedAtMs: Date.parse(T(7)) }])).toEqual({
      names: ["Shelf"],
      touched: [],
    });
    const byName = [{ page: "/c", component: "header", mergedAtMs: Date.parse(T(7)) }];
    expect(ask(rows, byName)).toEqual({ names: ["Header"], touched: ["Header"] });
    const ported = [{ step: "porter", component: "Banner", stopMs: Date.parse(T(10)) }];
    expect(ask(rows, [], ported)).toEqual({ names: ["Banner"], touched: ["Banner"] });
    // Another page's PR, and one from before the reading, change nothing.
    const old = { page: "/", mergedAtMs: Date.parse(T(3)) };
    expect(ask(rows, [{ page: "/c", mergedAtMs: Date.parse(T(7)) }, old]).names).toEqual([]);
  });

  it("none not ported yet, decided by a person, or with nothing to find it by", () => {
    const statuses = ["pending", "as-is", "upgrade", "skipped", "vanished"] as const;
    const rows = statuses.map((status) => comp(status, { status }));
    expect(rows).toHaveLength(5);
    expect(ask([...rows, comp("Plain", { selector: null, file: null })]).names).toEqual([]);
  });
});

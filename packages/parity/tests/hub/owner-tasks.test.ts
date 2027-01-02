import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { addTask, listTasks, readEvents, requestBudget } from "../../src/hub/data.ts";
import type { GoLiveSourcesDeps } from "../../src/hub/go-live-sources.ts";
import { runOwnerTasks } from "../../src/hub/owner-tasks.ts";
import { loadRunInput } from "../../src/hub/run-router-input.ts";
import { type RunDecision, type RunState, runRoute } from "../../src/hub/run-router.ts";
import { appendBudgetRequest, appendChatMessage } from "../../src/task/inbox.ts";
import { parkQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
};
const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const state = () => read("migration.json");
const closed = {
  ...{ score: 99, target: 95, run: "r-0", measuredAt: "2026-01-02T00:00:00.000Z" },
  ...{ loop: "l", by: "run-x", at: "2026-01-02T00:00:00.000Z", from: "code" },
};
const page = (path: string, components: string[], over: object = {}) => ({
  ...{ path, kind: "content", status: "done", components, closed },
  ...over,
});

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
    source: { kind: "live-only", label: "Live", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: [
      page("/old", ["Shelf"], { status: "skipped" }),
      page("/hand", ["Shelf"], { closed: undefined }),
      page("/", ["Hero", "Shelf"]),
      page("/c", ["Shelf"]),
    ],
    components: ["Hero", "Shelf"].map((name) => ({
      ...{ name, role: "x", scope: "page", origin: "x", status: "done", file: null },
    })),
  });
  put("migration.json", {
    ...{ phase: "fix", round: 2, budget: { fixRounds: 3, maxParallel: 2 } },
    autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z" },
    source: { prodUrl: "https://shop.example.com" },
    parity: { preview: "https://cand.example.com", target: 95 },
    queue: [],
  });
  emitEvent(dir, "inventory-end", { status: "complete", reason: "the fixture's" });
});
afterEach(() => tmp.cleanup());

function deps(exit = 0) {
  const called: string[][] = [];
  const d: GoLiveSourcesDeps = {
    parity: async (args) => {
      called.push(args);
      return { exit, out: exit ? "no" : "{}" };
    },
  };
  return { d, called };
}
const send = (text: string, ctx: Parameters<typeof addTask>[3] = {}) => {
  const r = addTask(dir, text, "web", ctx);
  if (!r.ok) throw new Error(r.error);
  return r.id;
};
const task = (id: string) => listTasks(dir).find((t) => t.id === id);
const finding = (id: string) => {
  const [file] = state()
    .queue.find((c: { id: string }) => c.id === id)
    .findings.split("#");
  return read(file).issues.find((i: { id: string }) => i.id === id);
};
const input = () => loadRunInput(dir, { now: Date.now() });
const route = (): RunDecision => runRoute(input());
/** What the run loop does with a round or a reopen, enough for the router to read it back. */
function apply(d: RunDecision) {
  if (d.do !== "step") throw new Error(`not a step: ${d.do}`);
  if (d.step === "round") {
    emitEvent(dir, "round-start", { round: d.round, pages: d.pages, tasks: d.tasks });
    put("migration.json", { ...state(), round: d.round });
  }
  if (d.step === "reopen") {
    const plan = read("migration-plan.json");
    plan.pages.find((p: { path: string }) => p.path === d.page).status = d.to;
    put("migration-plan.json", plan);
  }
}

describe("the owner's tasks become cards", () => {
  it("keeps the owner's words and the spot, high and from the owner, with the task's id", async () => {
    put("hub-shots/s-1.png", "png");
    const text = `Deixe o botão igual ao do topo.\n${"Detalhe. ".repeat(40)}`.trim();
    const id = send(text, {
      ...{ page: "/c", component: "Shelf", selector: ".shelf button", side: "cand" },
      ...{ viewport: "mobile", screenshot: "hub-shots/s-1.png" },
    });
    await runOwnerTasks({ dir }, deps().d);
    expect(state().queue).toMatchObject([
      { id, from: "owner", severity: "high", status: "todo", page: "/c", component: "Shelf" },
    ]);
    // No route: the router's full chain, where the reviewer and QA judge the request.
    expect(state().queue[0].route).toBeUndefined();
    const f = finding(id);
    for (const part of [text, ".shelf button", "cand", "mobile", join(dir, "hub-shots/s-1.png")])
      expect(f.details).toContain(part);
    expect(f.evidence).toEqual([{ kind: "screenshot", path: join(dir, "hub-shots/s-1.png") }]);
    expect(task(id)).toMatchObject({ status: "queued", round: 3 });
  });

  it("a screenshot that is gone does not hold the card back", async () => {
    const id = send("x", { page: "/c", screenshot: "hub-shots/gone.png" });
    await runOwnerTasks({ dir }, deps().d);
    expect(task(id)?.status).toBe("queued");
  });

  it("with no page, its component's first page that the run works: not a skipped one, nor one done by hand", async () => {
    send("x", { component: "shelf" });
    await runOwnerTasks({ dir }, deps().d);
    expect(state().queue[0].page).toBe("/");
  });

  it("with no page to decide, it is deferred with what to do: never dropped, never guessed", async () => {
    const none = send("arrume isto");
    const cases = [
      ...[none, send("x", { page: "/nope" }), send("x", { component: "Nope" })],
      ...[send("x", { page: "/old" }), send("x", { page: "/hand" })],
    ];
    const x = deps();
    await runOwnerTasks({ dir }, x.d);
    for (const id of cases) {
      expect(task(id)?.status).toBe("deferred");
      expect(task(id)?.reason).toContain("nvie de novo");
    }
    expect(task(none)?.reason).toMatch(/Lado a lado.*componente/);
    expect(x.called).toEqual([]);
    expect(state().queue).toEqual([]);
    // Nothing was filed: the run goes on to the round's verification, no round is opened for it.
    expect(route()).toMatchObject({ do: "run", step: "verification" });
  });

  it("never files a message, a comment or a budget line", async () => {
    appendChatMessage(dir, "quanto falta?", "someone");
    addTask(dir, "torto", "web", { kind: "comment", component: "Shelf", page: "/c" });
    appendBudgetRequest(dir, 9, undefined);
    expect(input().ownerTasks?.open).toEqual([]);
    await runOwnerTasks({ dir }, deps().d);
    expect(state().queue).toEqual([]);
    expect(readEvents(dir).filter((e) => e.type === "task-status")).toEqual([]);
  });

  it("killed after the card and before its record, the next try files nothing again and its round still opens", async () => {
    const id = send("x", { page: "/c" });
    await runOwnerTasks({ dir }, deps().d);
    // The log of the killed try: the card is on the queue, and no status was written.
    const log = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean);
    put(
      "events.jsonl",
      `${log.filter((l) => !/"(task-status|owner-tasks-end)"/.test(l)).join("\n")}\n`,
    );
    expect(route()).toMatchObject({ do: "run", step: "owner-tasks", attempt: 1 });
    const x = deps();
    await runOwnerTasks({ dir }, x.d);
    expect(x.called).toEqual([]);
    expect(state().queue).toHaveLength(1);
    expect(input().ownerTasks?.filed).toEqual({ ids: [id], pages: ["/c"] });
  });

  it("one that could not be filed keeps waiting, and after two tries a person is asked", async () => {
    const id = send("x", { page: "/c" });
    await runOwnerTasks({ dir }, deps(1).d);
    expect(task(id)?.status).toBe("sent");
    expect(route()).toMatchObject({ do: "run", step: "owner-tasks", attempt: 2 });
    await runOwnerTasks({ dir }, deps(1).d);
    const d = route();
    expect(d).toMatchObject({ do: "park", question: { blocks: "run: owner-tasks" } });
  });
});

describe("the run router and the owner's tasks", () => {
  it("takes them at the round boundary, then opens one round on their pages, a closed one reopened first", async () => {
    const id = send("x", { page: "/c" });
    expect(route()).toMatchObject({ do: "run", step: "owner-tasks", facts: { tasks: [id] } });
    await runOwnerTasks({ dir }, deps().d);
    const first = route();
    expect(first).toMatchObject({ do: "step", step: "reopen", page: "/c", cards: [id] });
    apply(first);
    const round = route();
    expect(round).toMatchObject({ step: "round", round: 3, pages: ["/c"], tasks: [id] });
    apply(round);
    expect(input().ownerTasks).toMatchObject({ open: [], filed: null });
    expect(route()).toMatchObject({ do: "page", page: "/c" });
  });

  it("not while a page is open, nor while two pages are in hand", () => {
    send("x", { page: "/c" });
    const s = input();
    const plan = s.plan as NonNullable<RunState["plan"]>;
    const open = { ...plan, pages: plan.pages.map((p) => ({ ...p, status: "code" })) };
    const inHand = open.pages.map((p) => p.path);
    expect(runRoute({ ...s, plan: open } as RunState).do).toBe("page");
    expect(runRoute({ ...s, plan: open, inHand } as RunState)).toMatchObject({
      ...{ do: "wait", for: "page" },
    });
  });

  it("in go-live, between its steps", async () => {
    put("migration.json", { ...state(), phase: "go-live" });
    send("x", { page: "/c" });
    expect(route()).toMatchObject({ do: "run", step: "owner-tasks" });
    await runOwnerTasks({ dir }, deps().d);
    apply(route());
    expect(route()).toMatchObject({ step: "round", pages: ["/c"] });
  });

  it("with no task, every decision is the one without this (false positive)", () => {
    for (const phase of ["fix", "go-live"]) {
      put("migration.json", { ...state(), phase });
      const s = input();
      expect(s.ownerTasks).toEqual({ open: [], ends: [], filed: null });
      const { ownerTasks: _t, budgetRaisedAtMs: _b, ...before } = s;
      expect(runRoute(s)).toEqual(runRoute(before));
    }
  });
});

describe("raising the fix-round budget", () => {
  // Parked by this run, not handed over by the plugin.
  beforeEach(() => emitEvent(dir, "run-loop-start", { id: "run-x" }));
  const park = (blocks: string, code: string) => {
    const r = parkQuestion(dir, {
      ...{ code, kind: "hard-stop", phase: "router", question: "q?" },
      ...{ options: ["retry", "stop"], applied: "blocked", blocks },
    } as Parameters<typeof parkQuestion>[1]);
    if (!r.ok) throw new Error("not parked");
    return r.value.id;
  };
  const status = (id: string) => readQuestions(dir).find((q) => q.id === id)?.status;
  /** The loop of /c, ended now. */
  const ended = (over: object) => {
    const plan = read("migration-plan.json");
    Object.assign(plan.pages[3], { status: "code", closed: undefined });
    put("migration-plan.json", plan);
    emitEvent(dir, "page-loop-start", { id: "l1", page: "/c" });
    emitEvent(dir, "page-loop-end", { id: "l1", page: "/c", reason: "spent", ...over });
  };
  const later = () => new Promise((r) => setTimeout(r, 5));

  it("lets go of the page that waited for it, and of no other question", async () => {
    const q = park("page /c: budget.fixRounds 3", "page-fix-rounds");
    const other = park("page /c: stagnant at round 2", "page-stagnant");
    const above = park("page /: budget.fixRounds 9", "page-fix-rounds");
    ended({ end: "stop", why: "budget", questions: [q] });
    expect(route()).toMatchObject({ do: "wait", for: "answer" });
    await later();
    expect(requestBudget(dir, 5, "mais").ok).toBe(true);
    expect(state().budget).toEqual({ fixRounds: 5, maxParallel: 2 });
    expect([status(q), status(other), status(above)]).toEqual(["answered", "open", "open"]);
    expect(route()).toMatchObject({ do: "page", page: "/c" });
  });

  it("of a delegated run's page too, which parked no question", async () => {
    ended({ end: "stop", why: "budget" });
    expect(route()).toMatchObject({ do: "run", step: "verification" });
    await later();
    requestBudget(dir, 5, "");
    expect(route()).toMatchObject({ do: "page", page: "/c" });
  });

  it("and of the round's verification, held for want of a round", () => {
    emitEvent(dir, "verify-round-start", { key: "r2:site" });
    emitEvent(dir, "verify-end", {
      ...{ key: "r2:site", round: 2, milestone: null, status: "failed", pages: ["/c"] },
      ...{ fell: [{ page: "/c", score: 80, target: 95 }], failing: [], cards: [], cardPages: [] },
      ...{ unfiled: [], unmeasured: [], excluded: [], budget: { fixRounds: 3, left: false } },
    });
    emitEvent(dir, "hunt-end", {
      ...{ key: "r2", round: 2, status: "ran", cards: [], cardPages: [], unfiled: [] },
    });
    emitEvent(dir, "round-summary", { round: 2 });
    expect(route()).toMatchObject({ do: "park", question: { blocks: "run: verification r2" } });
    const q = park("run: verification r2", "run-verification-held");
    requestBudget(dir, 5, "");
    expect(status(q)).toBe("answered");
    expect(route()).toMatchObject({ do: "step", step: "reopen", page: "/c" });
  });

  it("is refused at or below the current total, and nothing is written", () => {
    const before = state();
    for (const n of [3, 2, 4.5, "9", undefined]) expect(requestBudget(dir, n, "").ok).toBe(false);
    expect(state()).toEqual(before);
    expect(input().budgetRaisedAtMs).toBe(0);
  });
});

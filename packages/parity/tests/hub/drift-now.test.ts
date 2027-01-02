import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { shipBrief } from "../../src/hub/container-brief.ts";
import { readEvents } from "../../src/hub/data.ts";
import { askDrift, driftNowOf, driftView, liveOnly, runDriftNow } from "../../src/hub/drift-now.ts";
import { type GoLiveSourcesDeps, runGoLiveSources } from "../../src/hub/go-live-sources.ts";
import { loadRunInput } from "../../src/hub/run-router-input.ts";
import { type RunDecision, runRoute } from "../../src/hub/run-router.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const SNAPSHOT = { sha: "aaaaaaa1111111", at: "2026-01-01T00:00:00.000Z" };
const HEAD = "bbbbbbb2222222";
const closed = (path: string) => ({
  ...{
    score: 99,
    target: 95,
    run: "r-0",
    measuredAt: "2026-01-02T00:00:00.000Z",
    loop: `l${path}`,
  },
  ...{ by: "run-x", at: "2026-01-02T00:00:00.000Z", from: "code" },
});

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "deco-fresh", label: "Fresh", dir: null, notes: [] },
    target: { name: "tanstack-deco" },
    pages: [
      { path: "/", kind: "home", status: "done", components: ["Hero"], closed: closed("/") },
      { path: "/c", kind: "plp", status: "done", components: ["Shelf"], closed: closed("/c") },
    ],
    components: [
      {
        name: "Hero",
        role: "x",
        scope: "page",
        origin: "x",
        status: "done",
        file: "sections/Hero.tsx",
      },
      {
        name: "Shelf",
        role: "x",
        scope: "page",
        origin: "x",
        status: "done",
        file: "sections/Shelf.tsx",
      },
    ],
  });
  put("migration.json", {
    ...{ phase: "fix", round: 2, siteProfile: "commerce" },
    autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z" },
    source: { prodUrl: "https://shop.example.com", repo: "/src/acme", snapshot: SNAPSHOT },
    target: { repo: "acme/store" },
    parity: { preview: "https://cand.example.com" },
    queue: [],
  });
  // The inventory went through: the router's tests are about what comes after it.
  emitEvent(dir, "inventory-end", { status: "complete", reason: "the fixture's" });
});
afterEach(() => tmp.cleanup());

const drift = (over: object = {}) =>
  JSON.stringify({
    ...{ source: "/src/acme", base: SNAPSHOT.sha, baseFrom: "snapshot" },
    ...{ head: { ref: "origin/main", sha: HEAD }, commits: 0, commitList: [], files: [] },
    ...over,
  });
const SHELF = {
  exit: 1,
  out: drift({
    commits: 1,
    files: [{ path: "sections/Shelf.tsx", status: "M", group: "sections" }],
  }),
};

type Say = { exit: number; out?: string };
/** Scripted `parity`, by verb; every call is recorded. */
function deps(say: Record<string, Say | Say[]>) {
  const called: string[][] = [];
  const d: GoLiveSourcesDeps = {
    parity: async (args) => {
      called.push(args);
      const verb = args.slice(0, 2).join(" ") === "qa file" ? "qa" : (args[0] as string);
      const list = say[verb];
      const s = Array.isArray(list) ? (list.shift() ?? { exit: 2 }) : (list ?? { exit: 2 });
      return { exit: s.exit, out: s.out ?? "" };
    },
  };
  return { d, verbs: () => called.map((a) => a[0]), called };
}
const ends = () => readEvents(dir).filter((e) => e.type === "drift-now-end");

describe("the source drift asked in the hub", () => {
  it("with no run, reads the ask at once: a changed file is a card on its page, and reconciledTo moves, never the snapshot", async () => {
    const x = deps({ drift: SHELF, qa: { exit: 0, out: "{}" } });
    const { id } = askDrift(dir, "admin");
    const r = await runDriftNow({ dir }, x.d);
    expect(r?.id).toBe(id);
    expect(r?.reading).toMatchObject({
      status: "findings",
      cards: ["drift:bbbbbbb:shelf"],
      cardPages: ["/c"],
    });
    expect(state().queue).toHaveLength(1);
    expect(state().queue[0]).toMatchObject({ page: "/c", from: "drift" });
    expect(state().source.snapshot).toEqual(SNAPSHOT);
    expect(state().source.reconciledTo.sha).toBe(HEAD);
    expect(driftNowOf(readEvents(dir))).toMatchObject({
      asked: null,
      filed: { ids: [id], pages: ["/c"] },
    });
    expect(driftView(dir, undefined, false)[0]).toMatchObject({
      state: "ended",
      outcome: "cards",
      cards: 1,
      roundOpened: false,
    });
  });

  it("is consumed once: read again, the end on record comes back and nothing is filed twice", async () => {
    const x = deps({ drift: [SHELF, SHELF], qa: { exit: 0, out: "{}" } });
    const a = askDrift(dir, "admin");
    // A second click while the first waits gives back the same ask.
    expect(askDrift(dir, "admin")).toEqual({ id: a.id, fresh: false });
    await runDriftNow({ dir }, x.d);
    const again = await runDriftNow({ dir, id: a.id }, x.d);
    expect(again?.id).toBe(a.id);
    expect(await runDriftNow({ dir }, x.d)).toBeNull();
    expect(x.verbs().filter((v) => v === "drift")).toHaveLength(1);
    expect(ends()).toHaveLength(1);
    expect(state().queue).toHaveLength(1);
  });

  it("an ask outlives a restart: the next consumer reads it", async () => {
    const { id } = askDrift(dir, "admin");
    // Nothing in memory carries it: a fresh read of the log finds it waiting.
    expect(driftNowOf(readEvents(dir)).asked).toBe(id);
    expect(driftView(dir, undefined, false)[0]).toMatchObject({ id, state: "pending" });
    expect(driftView(dir, undefined, true)[0]).toMatchObject({ id, state: "waiting" });
    const r = await runDriftNow({ dir }, deps({ drift: SHELF, qa: { exit: 0, out: "{}" } }).d);
    expect(r?.id).toBe(id);
  });

  it("killed after filing, the next try keeps the cards on its record, so their round still opens", async () => {
    const { id } = askDrift(dir, "admin");
    // The killed try: it started, filed the card, moved reconciledTo, and died before its end.
    emitEvent(dir, "drift-now-start", { id });
    const issue = { id: "drift:bbbbbbb:shelf", page: "/c", severity: "high", summary: "x" };
    put(`qa/drift-now-${id}/findings.json`, { issues: [issue] });
    put("migration.json", {
      ...state(),
      source: { ...state().source, reconciledTo: { sha: HEAD, at: "2026-01-03T00:00:00.000Z" } },
      queue: [{ id: issue.id, page: "/c", status: "todo", from: "drift" }],
    });
    // The re-read starts at HEAD: nothing new.
    const x = deps({ drift: { exit: 0, out: drift({ base: HEAD }) } });
    const r = await runDriftNow({ dir }, x.d);
    expect(r?.reading).toMatchObject({ cards: [issue.id], cardPages: ["/c"] });
    expect(state().queue).toHaveLength(1);
    expect(driftNowOf(readEvents(dir)).filed?.pages).toEqual(["/c"]);
  });

  it("exit 2 is 'could not tell', with why: never 'nothing changed', and the source's record stays", async () => {
    const x = deps({
      drift: {
        exit: 2,
        out: JSON.stringify({ error: { code: "fetch_failed", message: "git fetch failed" } }),
      },
    });
    askDrift(dir, "admin");
    const r = await runDriftNow({ dir }, x.d);
    expect(r?.reading).toMatchObject({ status: "inconclusive", reason: "git fetch failed" });
    expect(state().source.reconciledTo).toBeUndefined();
    expect(driftNowOf(readEvents(dir)).filed).toBeNull();
    expect(driftView(dir, undefined, false)[0]).toMatchObject({
      outcome: "inconclusive",
      reason: "git fetch failed",
    });
  });

  it("a live-only source has nothing to compare, and says so", async () => {
    put("migration.json", {
      ...state(),
      source: { kind: "live-only", prodUrl: "https://shop.example.com" },
    });
    expect(liveOnly(state())).toBe(true);
    const out = JSON.stringify({
      error: { code: "live_only", message: "source.kind is live-only" },
    });
    askDrift(dir, "admin");
    const r = await runDriftNow({ dir }, deps({ drift: { exit: 2, out } }).d);
    expect(r?.reading.status).toBe("excluded");
    expect(driftView(dir, undefined, false)[0]?.outcome).toBe("live-only");
  });

  it("a source with no new commits files nothing and opens no round (false positive)", async () => {
    const x = deps({ drift: { exit: 0, out: drift() } });
    askDrift(dir, "admin");
    const r = await runDriftNow({ dir }, x.d);
    expect(r?.reading.status).toBe("clean");
    expect(x.verbs()).toEqual(["drift"]);
    expect(state().queue).toEqual([]);
    expect(driftNowOf(readEvents(dir)).filed).toBeNull();
    expect(driftView(dir, undefined, false)[0]?.outcome).toBe("clean");
    // Every page closed, the ask read: the round is verified, no round is opened for nothing.
    expect(route().do === "run" && (route() as { step: string }).step).toBe("verification");
  });

  it("files outside the plan: the go-live's question, true mid-run; the later go-live reading files nothing again", async () => {
    const x = deps({
      drift: {
        exit: 1,
        out: drift({
          commits: 2,
          files: [
            { path: "sections/Shelf.tsx", status: "M", group: "sections" },
            { path: "static/robots.txt", status: "M", group: "static" },
          ],
        }),
      },
      qa: { exit: 0, out: "{}" },
    });
    askDrift(dir, "admin");
    const r = await runDriftNow({ dir }, x.d);
    expect(r?.reading).toMatchObject({ cards: ["drift:bbbbbbb:shelf"], cardedTo: HEAD });
    const asked = readQuestions(dir);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      phase: "run",
      blocks: `go-live: drift ${HEAD}`,
      status: "open",
    });
    expect(asked[0]?.question).toContain("static/robots.txt");
    expect(asked[0]?.question).toContain("The run goes on meanwhile");
    expect(state().source.reconciledTo).toBeUndefined();
    expect(driftView(dir, undefined, false)[0]).toMatchObject({ cards: 1, question: asked[0]?.id });

    // Before go-live, the question still open: the same question waits, drift is not read, nothing is filed.
    put("migration.json", { ...state(), phase: "go-live" });
    const g = deps({ qa: { exit: 0, out: "{}" } });
    const rec = await runGoLiveSources({ dir }, g.d);
    expect(rec.sources[0]).toMatchObject({ source: "drift", question: asked[0]?.id, cards: [] });
    expect(g.verbs()).not.toContain("drift");
    expect(readQuestions(dir)).toHaveLength(1);
    expect(state().queue).toHaveLength(1);

    // Answered: the base moves past that head, and the next reading starts there.
    answerQuestion(dir, asked[0]?.id as string, "deferred");
    const later = deps({ drift: { exit: 0, out: drift({ base: HEAD }) } });
    await runDriftNow({ dir, id: askDrift(dir, "admin").id }, later.d);
    expect(state().source.reconciledTo.sha).toBe(HEAD);
    expect(later.called[0]).not.toContain("--base");
    expect(state().source.snapshot).toEqual(SNAPSHOT);
  });
});

/** The run router on this migration's record, as the run loop asks it. */
const route = (): RunDecision => runRoute(loadRunInput(dir, { now: Date.now() }));
/** What the run loop does with a round or a reopen, enough for the router to read it back. */
function apply(d: RunDecision) {
  if (d.do === "step" && d.step === "round")
    emitEvent(dir, "round-start", { round: d.round, pages: d.pages, drift: d.drift, by: "run-x" });
  if (d.do === "step" && d.step === "reopen") {
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
    const row = plan.pages.find((p: { path: string }) => p.path === d.page);
    row.status = d.to;
    put("migration-plan.json", plan);
  }
}

describe("the run router and an ask", () => {
  it("reads an ask at the round boundary only, once, and then opens a round on its cards' pages, done ones included", async () => {
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
    plan.pages[0].status = "code";
    delete plan.pages[0].closed;
    put("migration-plan.json", plan);
    const { id } = askDrift(dir, "admin");
    // A page is open: not a boundary, the page's loop comes first.
    expect(route()).toMatchObject({ do: "page", page: "/" });
    plan.pages[0].status = "done";
    plan.pages[0].closed = closed("/");
    put("migration-plan.json", plan);
    // Every page closed: the ask is read before the round's verification.
    expect(route()).toMatchObject({ do: "run", step: "drift-now", facts: { ask: id } });
    await runDriftNow({ dir }, deps({ drift: SHELF, qa: { exit: 0, out: "{}" } }).d);
    // /c is done: reopened first, then the round, which names the ask.
    const first = route();
    expect(first).toMatchObject({ do: "step", step: "reopen", page: "/c" });
    apply(first);
    const round = route();
    expect(round).toMatchObject({
      do: "step",
      step: "round",
      round: 3,
      pages: ["/c"],
      drift: [id],
    });
    apply(round);
    put("migration.json", { ...state(), round: 3 });
    // The round took the cards: the ask is neither read nor opened again.
    expect(driftNowOf(readEvents(dir))).toMatchObject({ asked: null, filed: null });
    expect(route()).toMatchObject({ do: "page", page: "/c" });
  });

  it("shares the round a verification opens, rather than opening a second one over it", async () => {
    askDrift(dir, "admin");
    await runDriftNow({ dir }, deps({ drift: SHELF, qa: { exit: 0, out: "{}" } }).d);
    const s = loadRunInput(dir, { now: Date.now() });
    const d = runRoute({
      ...s,
      plan: s.plan && { ...s.plan, pages: s.plan.pages.map((p) => ({ ...p, status: "code" })) },
      verification: {
        tries: [],
        next: { do: "round", round: 3, pages: ["/"], reason: "fell" },
        fell: [],
        cards: ["v1"],
      },
    });
    expect(d).toMatchObject({ do: "step", step: "round", pages: ["/", "/c"] });
  });

  it("in go-live, an ask is read before the sources, and its cards send the run back to the fix loop", async () => {
    put("migration.json", { ...state(), phase: "go-live" });
    askDrift(dir, "admin");
    expect(route()).toMatchObject({ do: "run", step: "drift-now" });
    await runDriftNow({ dir }, deps({ drift: SHELF, qa: { exit: 0, out: "{}" } }).d);
    apply(route()); // reopen /c
    expect(route()).toMatchObject({ do: "step", step: "round", pages: ["/c"] });
  });

  it("at the spending ceiling, no ask is read", () => {
    askDrift(dir, "admin");
    const s = loadRunInput(dir, { now: Date.now() });
    const d = runRoute({ ...s, ceiling: { question: "q", why: "spent" } });
    expect(d.do).toBe("park");
    expect(existsSync(join(dir, "qa"))).toBe(false);
  });
});

describe("the change a card carries", () => {
  it("goes to a container with the brief, where the source has no history to diff", async () => {
    const src = join(tmp.path, "source");
    mkdirSync(join(src, "sections"), { recursive: true });
    const git = (...a: string[]) =>
      execFileSync(
        "git",
        ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a],
        {
          encoding: "utf8",
        },
      ).trim();
    const commit = (text: string) => {
      writeFileSync(join(src, "sections/Shelf.tsx"), text);
      git("add", ".");
      git("commit", "-qm", "x");
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    const base = commit("export const cols = 3;\n");
    const head = commit("export const cols = 4;\n");
    put("migration.json", {
      ...state(),
      source: { ...state().source, repo: src, snapshot: { sha: base } },
    });
    askDrift(dir, "admin");
    const files = [{ path: "sections/Shelf.tsx", status: "M", group: "sections" }];
    const out = drift({ source: src, base, head: { ref: "main", sha: head }, commits: 1, files });
    await runDriftNow({ dir }, deps({ drift: { exit: 1, out }, qa: { exit: 0, out: "{}" } }).d);
    const kept = `qa/drift/${head.slice(0, 7)}-shelf.patch`;
    const findings = join(dir, "qa", `drift-now-${ends()[0]?.id}`, "findings.json");
    const ship = shipBrief(`issues_path: ${findings}`, "fixer", dir);
    if ("refused" in ship) throw new Error(ship.refused);
    const text = (p: string) => Buffer.from(ship.files[`.parity/${p}`] ?? "", "base64").toString();
    expect(text(kept)).toMatch(/-export const cols = 3;\n\+export const cols = 4;/);
    // Named where it lands in the container, not where the hub keeps it.
    expect(text(`qa/drift-now-${ends()[0]?.id}/findings.json`)).toContain(
      `/parity-task/.parity/${kept}`,
    );
  });
});

describe("the ask in the hub", () => {
  it("changes that became neither a card nor a question are never shown as nothing changed", () => {
    emitEvent(dir, "drift-ask", { id: "d-1", by: "admin" });
    const reading = { source: "drift", status: "findings", found: 2, cards: [], cardPages: [] };
    emitEvent(dir, "drift-now-end", { id: "d-1", round: 2, reading: { ...reading, unfiled: [] } });
    expect(driftView(dir, undefined, false)[0]).toMatchObject({
      outcome: "inconclusive",
      reason: expect.stringMatching(/^2 change/),
    });
  });

  it("only an admin asks; with no run it is read at once, and a live-only source is refused", async () => {
    // No plan: the reading ends before it would start a command.
    rmSync(join(dir, "migration-plan.json"));
    const h = await startHub({
      ...{ port: 0, token: "hub-token", adminToken: "admin-token", uiDir: "" },
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    const call = (method: string, admin?: string) =>
      fetch(`${h.url}/api/drift-now`, {
        method,
        headers: {
          authorization: "Bearer hub-token",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
      });
    try {
      expect((await call("POST")).status).toBe(403);
      expect(readEvents(dir).filter((e) => e.type === "drift-ask")).toHaveLength(0);
      expect((await call("POST", "admin-token")).status).toBe(202);
      await vi.waitFor(async () =>
        expect((await (await call("GET")).json()).asks).toMatchObject([
          { by: "admin", state: "ended", outcome: "inconclusive" },
        ]),
      );
      put("migration.json", { ...state(), source: { kind: "live-only" } });
      expect(await (await call("GET")).json()).toMatchObject({ liveOnly: true });
      expect((await call("POST", "admin-token")).status).toBe(409);
      expect(ends()).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
});

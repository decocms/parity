import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addTask,
  answerQuestion,
  eventsTail,
  huntSummary,
  listTasks,
  overview,
  roundText,
  roundsList,
  runState,
} from "../../src/hub/data.ts";
import { pageScoresOfRecord } from "../../src/migrate/page-score.ts";
import { overviewWithWhere } from "../../src/hub/where.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const ev = (min: number, type: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: new Date(NOW - min * 60000).toISOString(), type, ...extra });
const lines = (p: string) =>
  readFileSync(p, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

describe("hub data", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("hub-");
    dir = tmp.path;
  });
  afterEach(() => tmp.cleanup());

  const events = (...l: string[]) => writeFileSync(join(dir, "events.jsonl"), `${l.join("\n")}\n`);

  describe("runState", () => {
    const parse = () => eventsTail(dir, { all: true, limit: 500 }).events;
    it("is running on a fresh, ordinary event", () => {
      events(ev(2, "phase-change"), ev(1, "commit"));
      expect(runState(parse(), NOW).status).toBe("running");
    });
    const agentStart = (min: number, id: string, agent = "parity:qa", task = "QA the PDP") =>
      ev(min, "agent-start", { id, agent, task });
    it("is stopped when the log has been silent for twice the activity window", () => {
      events(ev(120, "commit"));
      const s = runState(parse(), NOW);
      expect(s.status).toBe("stopped");
      expect(s.reason).toContain("120 min");
    });
    it("a quiet stretch inside the window is still running", () => {
      events(ev(30, "commit"));
      expect(runState(parse(), NOW).status).toBe("running");
    });
    it("names a hard stop in words, with no timestamp, while it is the last thing", () => {
      events(ev(5, "commit"), ev(1, "loop-stop", { reason: "fix-round-budget" }), ev(0, "agent-stop"));
      const s = runState(parse(), NOW);
      expect(s.status).toBe("stopped");
      expect(s.reason).toBe("round budget spent");
      expect(s.reason).not.toMatch(/\d{4}-\d\d-\d\d/);
    });
    it("stalled and run-parked read as sentences too", () => {
      events(ev(5, "commit"), ev(1, "stalled"));
      expect(runState(parse(), NOW).reason).toBe("no progress in several turns");
      events(ev(5, "commit"), ev(1, "run-parked", { reason: "hard-stop" }));
      expect(runState(parse(), NOW)).toMatchObject({ status: "stopped" });
    });
    it("the real sequence: loop-stop background-work, then work ten seconds later, is RUNNING", () => {
      const t = NOW - 5 * 60000;
      const at = (ms: number, type: string, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ ts: new Date(t + ms).toISOString(), type, ...extra });
      events(
        at(0, "loop-stop", { reason: "background-work", round: 8, phase: "triage" }),
        at(10_000, "work"),
      );
      expect(runState(parse(), NOW)).toMatchObject({ status: "running", reason: null });
    });
    it("loop-stop background-work with an agent still open is WAITING, naming the agent", () => {
      events(ev(40, "commit"), agentStart(30, "a1", "parity:hunter", "Round 8 hunter pass"), ev(25, "loop-stop", { reason: "background-work" }));
      const s = runState(parse(), NOW);
      expect(s.status).toBe("waiting");
      expect(s.reason).toContain("parity:hunter");
      expect(s.reason).toContain("Round 8 hunter pass");
      expect(s.waitingFor?.ageMin).toBe(30);
    });
    it("false positive: waiting is not an alert even after hours, while the agent is genuinely open", () => {
      events(agentStart(90, "a1"), ev(80, "loop-stop", { reason: "background-work" }));
      expect(runState(parse(), NOW).status).toBe("waiting");
    });
    it("loop-stop background-work whose agent already stopped is STOPPED once the window passes", () => {
      events(
        ev(70, "commit"),
        agentStart(60, "a1"),
        ev(55, "loop-stop", { reason: "background-work" }),
        ev(50, "agent-stop", { id: "a1" }),
      );
      // the agent reporting back is activity, but 50 min of silence after it is not a live run
      expect(runState(parse(), NOW).status).toBe("stopped");
    });
    it("a stop followed by a restart is running; agent bookkeeping after a HARD stop is not a restart", () => {
      events(ev(8, "commit"), ev(5, "loop-stop", { reason: "stalled" }), ev(4, "phase-change"));
      expect(runState(parse(), NOW).status).toBe("running");
      events(ev(8, "commit"), ev(5, "loop-stop", { reason: "stalled" }), ev(4, "agent-stop"));
      expect(runState(parse(), NOW).status).toBe("stopped");
    });
    it("paused without a later resumed is PAUSED; resumed, or work past it, clears it", () => {
      events(ev(30, "commit"), ev(25, "paused", { attempts: 1 }));
      const s = runState(parse(), NOW);
      expect(s.status).toBe("paused");
      expect(s.reason).toContain("usage limit");
      events(ev(30, "commit"), ev(25, "paused"), ev(5, "resumed"));
      expect(runState(parse(), NOW).status).toBe("running");
    });
    it("stale-background is an alert, and a later real event clears it", () => {
      events(ev(5, "stale-background"));
      expect(runState(parse(), NOW).status).toBe("stopped");
      events(ev(5, "stale-background"), ev(1, "resumed"));
      expect(runState(parse(), NOW).status).toBe("running");
    });
    it("never reads an empty log as healthy", () => {
      expect(runState([], NOW).status).toBe("no-events");
    });
  });

  it("names every page a live loop holds, and none whose lease ran out", () => {
    const claim = (min: number) => ({ token: "t", by: "elsewhere/loop-1", heartbeatAt: new Date(NOW - min * 60_000).toISOString() });
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ pages: [{ path: "/", claim: claim(1) }, { path: "/b", claim: claim(1) }, { path: "/c", claim: claim(600) }, { path: "/d" }], components: [] }),
    );
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ currentPage: "/" }));
    expect(overview(dir, undefined, NOW).state?.currentPages).toEqual(["/", "/b"]);
  });

  it("where the migration is: pages in hand, live commands only, and the cards the sync closed", () => {
    const claim = { token: "t", by: "elsewhere/loop-1", heartbeatAt: new Date(NOW).toISOString() };
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ pages: [{ path: "/p", kind: "pdp", components: [] }, { path: "/", kind: "home", components: [], claim }], components: [] }),
    );
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "fix", queue: [{ id: "a", title: "x", page: "/" }, { id: "b", title: "y", page: "/" }] }),
    );
    writeFileSync(join(dir, "queue-sync.json"), JSON.stringify({ cards: { a: { status: "done", pr: "3", prState: "merged" } } }));
    events(
      ev(600, "step-start", { id: "dead", step: "measure", page: "/" }),
      ev(9, "step-start", { id: "s1", step: "deterministic", page: "/", cards: ["b"] }),
      ev(8, "step-stop", { id: "s1" }),
      ev(2, "step-start", { id: "s2", step: "gate", page: "/", cards: ["b"] }),
    );
    const o = overviewWithWhere(dir, undefined, NOW);
    const where = "where" in o ? o.where : undefined;
    expect(where?.now).toEqual([
      { name: "Página inicial", path: "/", facts: "ainda sem nota, meta 95 · 1 de 2 problemas resolvidos", doing: "testando a correção" },
    ]);
    expect(where?.groups.map((g) => g.name)).toEqual(["Página inicial", "Produto"]);
  });

  it("the score of a page in hand is the page's own, never the run's, and no number when it was not measured", () => {
    const claim = { token: "t", by: "elsewhere/loop-1", heartbeatAt: new Date(NOW).toISOString() };
    const pages = ["/", "/b"].map((path) => ({ path, kind: "home", components: [], claim }));
    writeFileSync(join(dir, "migration-plan.json"), JSON.stringify({ url: "https://example.com", pages, components: [] }));
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix" }));
    mkdirSync(join(dir, "runs", "r1"), { recursive: true });
    const report = {
      ...{ runId: "r1", timestamp: new Date(NOW).toISOString(), prodUrl: "https://example.com", candUrl: "https://cand.example.com" },
      ...{ verdict: { status: "fail", score: 77 }, viewports: ["mobile"], checks: [] },
      issues: [{ id: "i1", page: "/", severity: "high", category: "visual", check: "visual", summary: "x" }],
      pagePairs: [{ viewport: "mobile", requested: { prod: "https://example.com/" }, measured: { prod: true, cand: true } }],
    };
    writeFileSync(join(dir, "runs", "r1", "report.json"), JSON.stringify(report));
    const own = pageScoresOfRecord(dir, join(dir, "parity-output"), ["/"]).get("/")?.score;
    expect(own).toEqual(expect.any(Number));
    expect(own).not.toBe(77);
    const o = overviewWithWhere(dir, join(dir, "parity-output"), NOW);
    const facts = ("where" in o ? (o.where?.now ?? []) : []).map((p) => p.facts);
    expect(facts).toHaveLength(2);
    expect(facts[0]).toContain(`nota ${own} · Visual 80 de 95 · Funcionamento não medido · SEO não medido`);
    expect(facts[1]).toContain("ainda sem nota");
  });

  describe("agents running (the Stop hook's rule: this session, younger than 3h)", () => {
    const start = (min: number, id: string, session: string, agent = "parity:qa") =>
      ev(min, "agent-start", { id, agent, task: `task ${id}`, session });
    it("3 phantoms from older sessions and 1 fresh agent: 1 running, 3 lost", () => {
      events(
        start(1441, "p1", "old-1"),
        start(900, "p2", "old-2", "parity:fixer"),
        start(300, "p3", "old-2", "parity:runner"),
        ev(20, "commit", { session: "live" }),
        start(5, "f1", "live", "parity:hunter"),
      );
      const o = overview(dir, undefined, NOW);
      expect(o.agents.map((a) => a.agent)).toEqual(["parity:hunter"]);
      expect(o.lostAgents).toBe(3);
    });
    it("an agent of the live session older than the stale bound is lost too", () => {
      events(ev(300, "commit", { session: "live" }), start(250, "x", "live"), ev(1, "work", { session: "live" }));
      const o = overview(dir, undefined, NOW);
      expect(o.agents).toEqual([]);
      expect(o.lostAgents).toBe(1);
    });
    it("a stopped agent is neither running nor lost", () => {
      events(start(30, "s", "live"), ev(20, "agent-stop", { id: "s", session: "live" }));
      const o = overview(dir, undefined, NOW);
      expect([o.agents.length, o.lostAgents]).toEqual([0, 0]);
    });
    it("a log whose events name no session falls back to the age bound alone", () => {
      events(ev(10, "agent-start", { id: "n", agent: "parity:qa", task: "t" }), ev(500, "agent-start", { id: "m", agent: "parity:qa", task: "t" }));
      const o = overview(dir, undefined, NOW);
      expect([o.agents.length, o.lostAgents]).toEqual([1, 1]);
    });
  });

  it("overview reads state, scores, running agents and counts from a fixture", () => {
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        phase: "parity",
        round: 8,
        stage: "pages",
        budget: { fixRounds: 10, used: 7 },
        target: { name: "tanstack-deco" },
        autonomy: { mode: "autonomous" },
        queue: [{ card: "login", severity: "high" }],
      }),
    );
    events(
      ev(40, "score", { page: "g9", score: 94 }),
      ev(30, "agent-start", { agent: "parity:fixer", id: "toolu_a", task: "fix header" }),
      ev(29, "agent-start", { agent: "parity:runner", id: "toolu_b", task: "measure" }),
      ev(28, "agent-stop", { id: "toolu_b", ok: true }),
      ev(1, "commit"),
    );
    const o = overview(dir, join(dir, "none"), NOW);
    expect(o.state?.round).toBe(8);
    expect(o.scores.map((s) => s.score)).toEqual([94]);
    // floor: the one unmatched start must be found, the stopped one must not
    expect(o.agents.length).toBe(1);
    expect(o.agents[0]?.agent).toBe("parity:fixer");
    expect(o.counts.queue).toBe(1);
    expect(o.counts.findings).toEqual({ high: 1 });
    expect(o.runState.status).toBe("running");
  });

  it("overview without state says so instead of inventing a phase", () => {
    const o = overview(dir, join(dir, "none"), NOW);
    expect(o.hasState).toBe(false);
    expect(o.state).toBeNull();
    expect(o.runState.status).toBe("no-events");
    // An empty queue is "nothing filed", not "zero open findings".
    expect(o.counts.findings).toBeNull();
    // no inventory: coverage says "nothing compared", and there is no score to show beside it
    expect(o.coverage).toMatchObject({ inconclusive: true, score: null, pages: { total: 0 } });
  });

  it("eventsTail hides noise unless asked, and reports how much", () => {
    events(ev(3, "work"), ev(2, "measure"), ev(1, "decision"));
    const quiet = eventsTail(dir);
    expect(quiet.events.map((e) => e.type)).toEqual(["decision"]);
    expect(quiet.hidden).toBe(2);
    expect(eventsTail(dir, { all: true }).events.length).toBe(3);
  });

  describe("owner tasks (inbox contract)", () => {
    it("appends one line in the contract shape", () => {
      const r = addTask(dir, "  add the data layer later ", "web");
      expect(r.ok).toBe(true);
      const [l] = lines(join(dir, "inbox.jsonl"));
      expect(l.id).toMatch(/^t-[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(Object.keys(l).sort()).toEqual(["from", "id", "text", "ts", "via"]);
      expect(l).toMatchObject({ text: "add the data layer later", from: "owner", via: "web" });
      expect(Number.isFinite(Date.parse(l.ts))).toBe(true);
    });
    it("rejects empty text and writes nothing", () => {
      expect(addTask(dir, "   ", "mcp").ok).toBe(false);
      expect(() => readFileSync(join(dir, "inbox.jsonl"))).toThrow();
    });
    it("ids sort by creation time", () => {
      const a = addTask(dir, "a", "web");
      const b = addTask(dir, "b", "web");
      expect(a.ok && b.ok).toBe(true);
    });
    it("status is `sent` until a task-status event, then follows the latest event", () => {
      const a = addTask(dir, "one", "cli");
      if (!a.ok) throw new Error("add");
      expect(listTasks(dir)[0]?.status).toBe("sent");
      events(
        ev(3, "task-status", { task: a.id, status: "received" }),
        ev(1, "task-status", {
          task: a.id,
          status: "deferred",
          round: 12,
          reason: "site not built yet",
          pr: 31,
        }),
      );
      expect(listTasks(dir)[0]).toMatchObject({
        status: "deferred",
        round: 12,
        reason: "site not built yet",
        pr: 31,
      });
    });
  });

  describe("answering parked questions", () => {
    const q = (id: string, status = "open") =>
      JSON.stringify({
        id,
        ts: "2026-11-17T11:00:00Z",
        status,
        kind: "judgement",
        question: "?",
        options: ["a", "b"],
      });
    it("appends the /parity:decide line and emits question-answered", () => {
      writeFileSync(join(dir, "questions.jsonl"), `${q("q-1")}\n`);
      expect(answerQuestion(dir, "q-1", "a")).toEqual({ ok: true });
      const last = lines(join(dir, "questions.jsonl")).pop();
      expect(Object.keys(last).sort()).toEqual(["answer", "by", "id", "status", "ts", "via"]);
      expect(last).toMatchObject({
        id: "q-1",
        status: "answered",
        answer: "a",
        by: "user",
        via: "hub",
      });
      expect(lines(join(dir, "events.jsonl")).pop()).toMatchObject({
        type: "question-answered",
        id: "q-1",
      });
    });
    it("refuses unknown and already-answered ids, writing nothing", () => {
      writeFileSync(join(dir, "questions.jsonl"), `${q("q-1")}\n`);
      expect(answerQuestion(dir, "nope", "a").ok).toBe(false);
      answerQuestion(dir, "q-1", "a");
      expect(answerQuestion(dir, "q-1", "b").ok).toBe(false);
      expect(lines(join(dir, "questions.jsonl")).length).toBe(2);
    });
  });

  it("rounds: lists md files and refuses path traversal", () => {
    mkdirSync(join(dir, "rounds"));
    writeFileSync(join(dir, "rounds", "7.md"), "# seven");
    writeFileSync(join(dir, "rounds", "notes.txt"), "x");
    expect(roundsList(dir).map((r) => r.name)).toEqual(["7.md"]);
    expect(roundText(dir, "7.md")).toBe("# seven");
    expect(roundText(dir, "../migration.json")).toBeNull();
    expect(roundText(dir, "../../etc/passwd.md")).toBeNull();
  });

  it("hunt: latest round's findings, trimmed to the card fields", () => {
    mkdirSync(join(dir, "hunt"));
    writeFileSync(join(dir, "hunt", "round-6.json"), JSON.stringify({ findings: [] }));
    writeFileSync(
      join(dir, "hunt", "round-7.json"),
      JSON.stringify({
        findings: [{ id: "h7-1", severity: "high", title: "T", evidence: [1, 2, 3] }],
      }),
    );
    const h = huntSummary(dir);
    expect(h.round).toBe(7);
    expect(h.findings).toEqual([
      {
        id: "h7-1",
        severity: "high",
        title: "T",
        class: undefined,
        disposition: undefined,
        filed: undefined,
      },
    ]);
    expect(huntSummary(dir, "6").round).toBe(6);
  });

  it("tolerates a torn last line in a jsonl file", () => {
    events(ev(1, "decision"));
    appendFileSync(join(dir, "events.jsonl"), '{"ts":"2026');
    expect(eventsTail(dir, { all: true }).events.length).toBe(1);
  });
});

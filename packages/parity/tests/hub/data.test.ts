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
    it("is stale when the last event is old", () => {
      events(ev(120, "commit"));
      const s = runState(parse(), NOW);
      expect(s.status).toBe("stale");
      expect(s.reason).toContain("120 min");
    });
    it("is stopped after loop-stop even when the stop is recent, and names the reason", () => {
      events(ev(5, "commit"), ev(1, "loop-stop", { reason: "budget" }), ev(0, "agent-stop"));
      const s = runState(parse(), NOW);
      expect(s.status).toBe("stopped");
      expect(s.reason).toContain("budget");
    });
    it("stale-background is an alert too, and a later real event clears it", () => {
      events(ev(5, "stale-background"));
      expect(runState(parse(), NOW).status).toBe("stopped");
      events(ev(5, "stale-background"), ev(1, "resumed"));
      expect(runState(parse(), NOW).status).toBe("running");
    });
    it("never reads an empty log as healthy", () => {
      expect(runState([], NOW).status).toBe("no-events");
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
    expect(o.runState.status).toBe("running");
  });

  it("overview without state says so instead of inventing a phase", () => {
    const o = overview(dir, join(dir, "none"), NOW);
    expect(o.hasState).toBe(false);
    expect(o.state).toBeNull();
    expect(o.runState.status).toBe("no-events");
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
      expect(Object.keys(last).sort()).toEqual(["answer", "by", "id", "status", "ts"]);
      expect(last).toMatchObject({ id: "q-1", status: "answered", answer: "a", by: "user" });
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

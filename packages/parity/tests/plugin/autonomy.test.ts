import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");
const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");
const hook = resolve(root, "hooks", "autonomy-loop.mjs");
// Variable specifiers: the hooks are untyped .mjs outside this package.
const loopUrl = resolve(root, "hooks", "lib", "loop.mjs");
const questionsUrl = resolve(root, "hooks", "lib", "questions.mjs");
const { decide, MAX_NO_PROGRESS } = await import(loopUrl);
const { parseQuestions, openQuestions } = await import(questionsUrl);

const autonomous = (extra: Record<string, unknown> = {}) => ({
  phase: "fix",
  round: 1,
  currentPage: "/",
  budget: { fixRounds: 6 },
  autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z", decisions: "delegated" },
  ...extra,
});
const ev = (...types: string[]) => types.map((type) => ({ type }));
const run = (p: Record<string, unknown> = {}) =>
  decide({ state: autonomous(), events: [], input: {}, loop: null, ...p });

describe("autonomy Stop hook — decide()", () => {
  it("autonomous with work left → continue, and says what to do", () => {
    const r = run();
    expect(r.action).toBe("continue");
    expect(r.message).toContain("/parity:resume semantics");
    expect(r.message).toContain("run-parked");
  });

  it("a last message that ends in a question is called out", () => {
    const r = run({ input: { last_assistant_message: "Sigo assim?" } });
    expect(r.message).toContain("ended with a question");
  });

  it("supervised, or no confirmed contract → untouched", () => {
    for (const autonomy of [
      { mode: "supervised", confirmedAt: "2026-01-01" },
      { mode: "autonomous" }, // never confirmed
      { mode: "autonomous", confirmedAt: "" },
      undefined,
    ]) {
      const r = run({ state: autonomous({ autonomy }) });
      expect(r.action, JSON.stringify(autonomy)).toBe("stop");
      expect(r.reason).toBe("not-autonomous");
    }
  });

  it("nothing left but parked work → stop; an answer after it → continue", () => {
    const parked = ev("commit", "run-parked");
    expect(run({ events: parked }).reason).toBe("parked-only");
    const answered = ev("commit", "run-parked", "question-answered");
    expect(run({ events: answered }).action).toBe("continue");
  });

  it("background agents running → stop, not spin (from Claude Code's own list)", () => {
    const r = run({ input: { background_tasks: [{ id: "t1", type: "subagent", status: "running" }] } });
    expect(r).toMatchObject({ action: "stop", reason: "background-work" });
    // a finished task in the list is not "running"
    expect(run({ input: { background_tasks: [{ id: "t1", status: "completed" }] } }).action).toBe("continue");
  });

  it("background agents running → stop (from lifecycle events, when the list is absent)", () => {
    const events = [{ type: "agent-backgrounded", agentId: "a1", ts: new Date().toISOString() }];
    expect(run({ events }).reason).toBe("background-work");
    const finished = [...events, { type: "agent-stop", agentId: "a1" }];
    expect(run({ events: finished }).action).toBe("continue");
  });

  it("an unmatched background launch from another session, or older than the bound, is not running", () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    const launch = (session: string, ts: string) => [
      { type: "agent-start", id: "t1", session, ts },
      { type: "agent-backgrounded", id: "t1", agentId: "a1", ts },
    ];
    const input = { session_id: "s-now" };
    expect(run({ input, events: launch("s-old", hoursAgo(0.1)) }).action).toBe("continue");
    expect(run({ input, events: launch("s-now", hoursAgo(6)) }).action).toBe("continue");
    expect(run({ input, events: launch("s-now", hoursAgo(0.1)) }).reason).toBe("background-work");
    // a failure stop that lost the agentId still closes the launch through its tool_use_id
    const closed = [...launch("s-now", hoursAgo(0.1)), { type: "agent-stop", id: "t1" }];
    expect(run({ input, events: closed }).action).toBe("continue");
  });

  describe("background_tasks entries older than the bound", () => {
    const at = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    const launch = (agentId: string, task: string, h: number) => [
      { type: "agent-start", id: `tu-${agentId}`, agent: "parity:fixer", task, ts: at(h) },
      { type: "agent-backgrounded", id: `tu-${agentId}`, agentId, ts: at(h) },
    ];
    const t = (id: string, description: string) => ({ id, type: "subagent", status: "running", agent_type: "parity:fixer", description });

    it("only stale tasks → continue and name them, not background-work", () => {
      const events = [...launch("a1", "Round 6 card D", 10), ...launch("a2", "Record benchmark", 10)];
      const r = run({ events, input: { background_tasks: [t("a1", "Round 6 card D"), t("a2", "Record benchmark")] } });
      expect(r.action).toBe("continue");
      expect(r.message).toContain("TaskStop");
      expect(r.message).toContain("Round 6 card D");
      expect(r.staleBackground).toHaveLength(2);
    });

    it("a fresh task still holds the run, alone or beside stale ones", () => {
      const events = [...launch("a1", "Round 6 card D", 10), ...launch("a3", "Round 8 card A", 0.2)];
      expect(run({ events, input: { background_tasks: [t("a3", "Round 8 card A")] } }).reason).toBe("background-work");
      const mixed = { background_tasks: [t("a1", "Round 6 card D"), t("a3", "Round 8 card A")] };
      expect(run({ events, input: mixed }).reason).toBe("background-work");
    });

    it("joins by description when the id is not the agentId", () => {
      const events = [{ type: "agent-start", id: "tu1", agent: "parity:fixer", task: "Round 6 card D", ts: at(10) }];
      const r = run({ events, input: { background_tasks: [t("zzz", "Round 6 card D")] } });
      expect(r.action).toBe("continue");
    });

    it("a shell with no launch event is dated by first sighting", () => {
      const shell = { id: "sh1", type: "shell", status: "running", command: "bun dev" };
      const events = launch("a1", "Round 6 card D", 10);
      const input = { background_tasks: [t("a1", "Round 6 card D"), shell] };
      const old = { seen: 0, noProgress: 0, continued: false, stalled: false, firstSeen: { sh1: Date.now() - 10 * 3600_000 } };
      const r = run({ events, input, loop: old });
      expect(r.action).toBe("continue");
      expect(r.message).toContain("TaskStop");
      expect(r.staleBackground).toHaveLength(2);
      // first seen on this very Stop: undatable, so fresh; and it is recorded
      const first = run({ events, input });
      expect(first.reason).toBe("background-work");
      expect(first.loop.firstSeen.sh1).toBeGreaterThan(Date.now() - 5000);
      // gone from the list: pruned
      expect(run({ loop: old, input: { background_tasks: [] } }).loop.firstSeen).toEqual({});
    });

    it("a task we cannot date counts as fresh", () => {
      expect(run({ input: { background_tasks: [t("nope", "never logged")] } }).reason).toBe("background-work");
    });
  });

  it("a scheduled wakeup → stop", () => {
    expect(run({ input: { session_crons: [{ id: "c1" }] } }).reason).toBe("background-work");
  });

  it("re-entry we did not cause → stop; re-entry after our own continuation is judged on progress", () => {
    expect(run({ input: { stop_hook_active: true } }).reason).toBe("foreign-reentry");
    const loop = { seen: 0, noProgress: 0, continued: true, stalled: false, phase: "fix", round: 1, page: "/" };
    expect(run({ input: { stop_hook_active: true }, loop, events: ev("commit") }).action).toBe("continue");
  });

  it(`${MAX_NO_PROGRESS} continuations with no progress → stop and record stalled once`, () => {
    let loop: unknown = null;
    const events = ev("commit"); // never grows: nothing happens
    const outcomes: string[] = [];
    let stalled: unknown;
    for (let i = 0; i < MAX_NO_PROGRESS + 3; i++) {
      const r = run({ events, loop, input: { last_assistant_message: "waiting for you" } });
      outcomes.push(r.action);
      if (r.stalled) stalled = r.stalled;
      loop = r.loop;
    }
    // 1 baseline continuation + MAX_NO_PROGRESS counted ones, then it holds.
    expect(outcomes.filter((o) => o === "continue").length).toBe(MAX_NO_PROGRESS);
    expect(outcomes.at(-1)).toBe("stop");
    expect(stalled).toMatchObject({ phase: "fix", page: "/", lastMessage: "waiting for you" });
  });

  it("progress resets the counter and a stall", () => {
    const loop = { seen: 1, noProgress: 2, continued: true, stalled: false, phase: "fix", round: 1, page: "/" };
    const r = run({ loop, events: ev("commit", "agent-stop") });
    expect(r.action).toBe("continue");
    expect(r.loop.noProgress).toBe(0);
    const stalledLoop = { ...loop, noProgress: 3, continued: false, stalled: true, seen: 2 };
    expect(run({ loop: stalledLoop, events: ev("commit", "agent-stop") }).action).toBe("stop");
    expect(run({ loop: stalledLoop, events: ev("commit", "agent-stop", "decision") }).action).toBe("continue");
  });

  it("a moved phase counts as progress", () => {
    const loop = { seen: 0, noProgress: 2, continued: true, stalled: false, phase: "triage", round: 1, page: "/" };
    expect(run({ loop }).loop.noProgress).toBe(0);
  });

  it("token budget: warns at 80%, stops at 100% against the limit in state now, silent when unmeasured", () => {
    const usage = (used: number) => [{ type: "budget-usage", used }];
    const withLimit = (tokens?: number) => autonomous({ budget: { fixRounds: 6, tokens } });
    // under the warn mark: no note
    expect(run({ state: withLimit(1000), events: usage(500) }).message).not.toContain("Token budget");
    const warn = run({ state: withLimit(1000), events: usage(850) });
    expect(warn.action).toBe("continue");
    expect(warn.message).toContain("Token budget at 85%");
    expect(run({ state: withLimit(1000), events: usage(1000) }).reason).toBe("token-budget");
    // the owner raised the limit after the measurement: the stop lifts without a new one
    expect(run({ state: withLimit(5000), events: usage(1000) }).action).toBe("continue");
    // no budget, or no measurement, never stops a run (and never claims "under budget")
    expect(run({ state: withLimit(undefined), events: usage(10 ** 9) }).action).toBe("continue");
    expect(run({ state: withLimit(1000), events: [] }).action).toBe("continue");
    expect(run({ state: withLimit(1000), events: [] }).message).not.toContain("Token budget");
  });

  it("respects the fix-round budget, a usage-limit pause and a gave-up resumer", () => {
    // round N of fixRounds is the last allowed one; only N+1 is past the budget
    expect(run({ state: autonomous({ phase: "triage", round: 6 }) }).action).toBe("continue");
    expect(run({ state: autonomous({ phase: "triage", round: 7 }) }).reason).toBe("fix-round-budget");
    expect(run({ state: autonomous({ phase: "parity", round: 6 }) }).action).toBe("continue");
    expect(run({ resumerWaiting: true }).reason).toBe("usage-limit-pause");
    expect(run({ events: ev("paused", "resume-gave-up") }).reason).toBe("resume-gave-up");
  });
});

describe("autonomy Stop hook — the script", () => {
  function migration(state: unknown, raw?: string) {
    const dir = mkdtempSync(join(tmpdir(), "parity-loop-"));
    mkdirSync(join(dir, ".parity"));
    writeFileSync(join(dir, ".parity", "migration.json"), raw ?? JSON.stringify(state));
    return dir;
  }
  function fire(dir: string, payload: unknown = {}, rawInput?: string) {
    return execFileSync("node", [hook], {
      input: rawInput ?? JSON.stringify({ hook_event_name: "Stop", cwd: dir, ...(payload as object) }),
      cwd: dir,
    }).toString();
  }
  const events = (dir: string) => {
    const f = join(dir, ".parity", "events.jsonl");
    return existsSync(f)
      ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
  };

  it("blocks the stop with a reason and keeps its counter in .parity/loop.json", () => {
    const dir = migration(autonomous());
    const out = JSON.parse(fire(dir));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("autonomous loop");
    expect(JSON.parse(readFileSync(join(dir, ".parity", "loop.json"), "utf8"))).toMatchObject({
      continued: true,
      noProgress: 0,
    });
  });

  it("lets the session stop while the hub's run loop conducts the migration, and only then", () => {
    const dir = migration(autonomous());
    const lease = (pid: number) =>
      writeFileSync(join(dir, ".parity", "run-loop.lock"), JSON.stringify({ pid, pst: "", by: "host/run-x" }));
    lease(process.pid);
    expect(fire(dir)).toBe("");
    // A lease its process left behind conducts nothing: the plugin's loop goes on (false-positive guard).
    lease(2 ** 22 + 12345);
    expect(JSON.parse(fire(dir)).decision).toBe("block");
  });

  it("emits stalled after N continuations with nothing happening, then lets go", () => {
    const dir = migration(autonomous());
    const outs = Array.from({ length: MAX_NO_PROGRESS + 2 }, () => fire(dir));
    expect(outs.filter((o) => o.includes("block")).length).toBe(MAX_NO_PROGRESS);
    expect(outs.at(-1)).toBe("");
    expect(events(dir).filter((e) => e.type === "stalled")).toHaveLength(1);
  });

  it("is silent for supervised runs, done runs, and sessions with no migration (false-positive fixture)", () => {
    expect(fire(migration({ ...autonomous(), autonomy: { mode: "supervised" } }))).toBe("");
    expect(fire(migration(autonomous({ phase: "done" })))).toBe("");
    const bare = mkdtempSync(join(tmpdir(), "parity-loop-"));
    expect(fire(bare)).toBe("");
    expect(existsSync(join(bare, ".parity"))).toBe(false);
  });

  it("ignores a subagent", () => {
    expect(fire(migration(autonomous()), { agent_type: "porter" })).toBe("");
  });

  it("fails open on a malformed state, malformed input, and an unwritable counter", () => {
    expect(fire(migration(null, "{not json"))).toBe("");
    expect(fire(migration(autonomous()), {}, "not json at all")).toBe("");
    const dir = migration(autonomous());
    mkdirSync(join(dir, ".parity", "loop.json")); // a directory where the counter file goes
    expect(fire(dir)).toBe(""); // cannot count → cannot cap → does not continue
  });

  it("says why a run stopped (loop-stop), once per (reason, round)", () => {
    const dir = migration(autonomous({ phase: "triage", round: 7 }));
    expect(fire(dir)).toBe("");
    expect(fire(dir)).toBe("");
    const stops = events(dir).filter((e: { type: string }) => e.type === "loop-stop");
    expect(stops).toMatchObject([{ reason: "fix-round-budget", round: 7, phase: "triage" }]);
  });

  it("lets a paused run alone while its resumer is alive", () => {
    const dir = migration(autonomous());
    writeFileSync(join(dir, ".parity", "paused.json"), JSON.stringify({ pid: process.pid }));
    expect(fire(dir)).toBe("");
  });

  it("honours events written by the other hooks (background agent running)", () => {
    const dir = migration(autonomous());
    appendFileSync(
      join(dir, ".parity", "events.jsonl"),
      `${JSON.stringify({ type: "agent-backgrounded", agentId: "a1", ts: new Date().toISOString() })}\n`,
    );
    expect(fire(dir)).toBe("");
  });
});

describe("hook registration", () => {
  const hooks = JSON.parse(read("hooks", "hooks.json")).hooks;

  it("registers the Stop hook on an existing script", () => {
    const stops = hooks.Stop ?? [];
    expect(stops.length, "Stop entries").toBeGreaterThan(0);
    const cmd = stops[0].hooks[0].command as string;
    expect(cmd).toContain("autonomy-loop.mjs");
    expect(existsSync(resolve(root, "hooks", "autonomy-loop.mjs"))).toBe(true);
  });
});

describe("parked questions round trip", () => {
  const park = (id: string, extra = {}) =>
    JSON.stringify({ id, ts: "t", status: "open", kind: "judgement", question: `q ${id}`, applied: "defect", blocks: "x", ...extra });
  const answer = (id: string) => JSON.stringify({ id, ts: "t2", status: "answered", answer: "as-is", by: "user" });

  it("a parked question is open until a later line answers it, and keeps its text", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-q-"));
    const file = join(dir, "questions.jsonl");
    appendFileSync(file, `${park("q-1")}\n${park("q-2", { kind: "hard-stop", applied: "blocked" })}\n`);
    let parsed = parseQuestions(readFileSync(file, "utf8"));
    expect(openQuestions(parsed).map((q: { id: string }) => q.id)).toEqual(["q-1", "q-2"]);

    appendFileSync(file, `${answer("q-1")}\n`);
    parsed = parseQuestions(readFileSync(file, "utf8"));
    expect(openQuestions(parsed).map((q: { id: string }) => q.id)).toEqual(["q-2"]);
    expect(parsed.questions.find((q: { id: string }) => q.id === "q-1")).toMatchObject({
      question: "q q-1",
      answer: "as-is",
      status: "answered",
    });
  });

  it("counts a line that does not parse instead of dropping it", () => {
    const parsed = parseQuestions(`${park("q-1")}\n{broken\n{"no":"id"}\n`);
    expect(parsed.malformed).toBe(2);
    expect(parsed.questions).toHaveLength(1);
  });

  it("an empty file is zero questions, not an error", () => {
    expect(parseQuestions("")).toEqual({ questions: [], malformed: 0 });
  });
});

describe("no unclassified 'ask the user' in the phases", () => {
  // Marker convention. Every paragraph of a phase file (or of the discovery
  // skill) that instructs a human interaction carries one of:
  //   [ask:contract]   covered by the run contract — proceed, cite it
  //   [ask:judgement]  decided by the contract's policy and logged, or parked
  //   [ask:hard-stop]  irreversible / outward-facing / credential — parked
  // A paragraph that names an ask with no marker is an instruction the loop would
  // turn into a stalled turn, which is the failure this whole change removes.
  const ASK =
    /\b(ask(?:s|ed|ing)? (?:the user|the human|which|once|first|before|and|for|whether)|ASK THE USER|then ASK|confirm with the user|escalat\w+ (?:the issue |it )?to the user|pause and ask|stop and (?:ask|tell|report|say)|hand the user|tell the user|show the user|report (?:it )?(?:once )?to the user|propose it and wait|wait for the user)/i;
  const MARKER = /\[ask:(?:contract|judgement|hard-stop)\]/;

  const dirs = ["skills/migration-orchestrator/phases", "skills/migration-discovery"];
  const files = dirs.flatMap((d) =>
    readdirSync(resolve(root, d))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `${d}/${f}`),
  );
  const paragraphs = files.flatMap((file) =>
    read(file)
      .split(/\n\s*\n/)
      .map((text) => ({ file, text })),
  );

  it("finds the phase files and a real number of classified points (floor)", () => {
    expect(files.length).toBeGreaterThanOrEqual(12);
    const tagged = paragraphs.filter((p) => MARKER.test(p.text));
    expect(tagged.length).toBeGreaterThanOrEqual(30);
    // all three classes are in use
    for (const m of ["contract", "judgement", "hard-stop"]) {
      expect(tagged.some((p) => p.text.includes(`[ask:${m}]`)), m).toBe(true);
    }
  });

  it("every paragraph that asks a human carries a marker", () => {
    const offenders = paragraphs
      .filter((p) => ASK.test(p.text) && !MARKER.test(p.text))
      .map((p) => `${p.file}: ${p.text.trim().slice(0, 90).replace(/\n/g, " ")}`);
    expect(offenders).toEqual([]);
  });

  it("the detector itself fires on an unclassified ask (it is not vacuous)", () => {
    expect(ASK.test("Ask the user which wins before going on.")).toBe(true);
    expect(ASK.test("Parked: nothing to say.")).toBe(false);
  });
});

describe("agents never return a question", () => {
  const agentsDir = resolve(root, "agents");
  const agents = readdirSync(agentsDir).filter((f) => f.endsWith(".md") && f !== "runner.md");

  it("finds the agents", () => {
    expect(agents.length).toBeGreaterThan(15);
  });

  it.each(agents)("%s reports choices in `decisions` and blocks instead of asking", (f) => {
    const text = readFileSync(resolve(agentsDir, f), "utf8");
    expect(text).toContain("## Decisions, not questions");
    expect(text).toContain('"decisions"');
    expect(text).toContain('"blocked"');
  });

  it("no agent tells the orchestrator to ask the user", () => {
    const offenders = agents.filter((f) =>
      /orchestrator asks the user|can ask the user|stop and\s+ask|propose it and wait/i.test(
        readFileSync(resolve(agentsDir, f), "utf8").replace(/\n/g, " "),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

describe("the orchestrator states the contract and the loop", () => {
  const skill = read("skills", "migration-orchestrator", "SKILL.md");
  it("documents the autonomy state block, parked questions, the loop and round files", () => {
    for (const needle of [
      '"autonomy"',
      "confirmedAt",
      '"decisions": "delegated"',
      ".parity/questions.jsonl",
      "autonomy-loop.mjs",
      ".parity/rounds/",
      "Delegated decisions",
      "never end a turn with a question",
    ]) {
      expect(skill, needle).toContain(needle);
    }
  });
  it("resume does not ask again and the commands exist", () => {
    expect(read("commands", "resume.md")).toContain("do not ask it again");
    expect(existsSync(resolve(root, "commands", "decide.md"))).toBe(true);
  });
});

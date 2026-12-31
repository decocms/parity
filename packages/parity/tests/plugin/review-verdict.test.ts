import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(__dirname, "..", "..", "..", "..", "hooks", "emit-agent-lifecycle.mjs");
const migration = () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-verdict-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(
    join(dir, ".parity", "migration.json"),
    JSON.stringify({ phase: "fix", currentPage: "/cart", round: 2 }),
  );
  return dir;
};
const fire = (dir: string, payload: unknown) =>
  execFileSync("node", [script], { input: JSON.stringify(payload), cwd: dir });
const events = (dir: string) => {
  const f = join(dir, ".parity", "events.jsonl");
  return existsSync(f)
    ? readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
};
const start = (dir: string, id: string, agent: string, prompt: string) =>
  fire(dir, {
    hook_event_name: "PreToolUse",
    tool_name: "Agent",
    tool_use_id: id,
    cwd: dir,
    tool_input: { subagent_type: agent, prompt, description: "t" },
  });
const stop = (
  dir: string,
  id: string,
  agent: string,
  prompt: string,
  agentId: string,
  result?: unknown,
) =>
  fire(dir, {
    hook_event_name: "PostToolUse",
    tool_name: "Agent",
    tool_use_id: id,
    cwd: dir,
    tool_input: { subagent_type: agent, prompt },
    tool_response: {
      status: "completed",
      agentId,
      totalDurationMs: 1000,
      content: [
        {
          type: "text",
          text: result === undefined ? "done" : `done\nPARITY_RESULT: ${JSON.stringify(result)}`,
        },
      ],
    },
  });

describe("attempt on a producer's agent-start", () => {
  it("counts the producers' dispatches on one card, across porter and fixer; a gate and perf-optimizer have none", () => {
    const dir = migration();
    start(dir, "t1", "parity:porter", "card: C1\nport it");
    start(dir, "t2", "parity:fixer", "card: C1\nfix it");
    start(dir, "t3", "parity:perf-optimizer", "card: C1\nspeed");
    start(dir, "t4", "parity:fixer", "card: C2\nother card");
    start(dir, "t5", "parity:reviewer", "card: C1\nreview");
    const attempts = Object.fromEntries(events(dir).map((e) => [e.id, e.attempt]));
    // Floor: five starts were recorded, so the object below is not an empty read.
    expect(Object.keys(attempts)).toHaveLength(5);
    expect(attempts).toEqual({ t1: 1, t2: 2, t3: undefined, t4: 1, t5: undefined });
  });

  it("falls back to the page when the dispatch names no card, and a non-producer never gets one", () => {
    const dir = migration();
    start(dir, "t1", "porter", "port it");
    start(dir, "t2", "fixer", "fix it");
    start(dir, "t3", "triager", "triage");
    expect(events(dir).map((e) => e.attempt)).toEqual([1, 2, undefined]);
  });
});

describe("review-verdict from a gate's stop", () => {
  it("is emitted with by, reasons, the judged attempt, card and round; changes carries the blockers", () => {
    const dir = migration();
    start(dir, "t1", "parity:porter", "card: C1\nport");
    start(dir, "t2", "parity:fixer", "card: C1\nfix");
    start(dir, "t3", "parity:reviewer", "card: C1\nreview");
    stop(dir, "t3", "parity:reviewer", "card: C1\nreview", "g1", {
      approved: false,
      blockers: ["Hero.tsx:12 — srcset widths dropped"],
    });
    const v = events(dir).filter((e) => e.type === "review-verdict");
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({
      card: "C1",
      verdict: "changes",
      by: "reviewer",
      reasons: ["Hero.tsx:12 — srcset widths dropped"],
      attempt: 2,
      id: "t3",
      agentId: "g1",
      round: 2,
    });
  });

  it("approve with findings as reasons (security), and the qa detail", () => {
    const dir = migration();
    start(dir, "t1", "porter", "card: C1\nport");
    stop(dir, "t2", "parity:security", "card: C1\naudit", "g2", {
      approved: true,
      blockers: [],
      findings: ["note: cookie flag"],
    });
    stop(dir, "t3", "parity:qa", "card: C1\nqa", "g3", {
      approved: true,
      verdict: "identical",
      blockers: [],
    });
    const v = events(dir).filter((e) => e.type === "review-verdict");
    expect(v.map((e) => [e.by, e.verdict, e.reasons, e.detail, e.attempt])).toEqual([
      ["security", "approve", ["note: cookie flag"], undefined, 1],
      ["qa", "approve", [], "identical", 1],
    ]);
  });

  it("inconclusive when the gate says it could not judge: not a change to make", () => {
    const dir = migration();
    stop(dir, "t2", "parity:qa", "card: C1\nqa", "g2", {
      ...{ approved: false, verdict: "inconclusive", findings: ["mobile: no preview answered"] },
    });
    const v = events(dir).filter((e) => e.type === "review-verdict");
    expect(v.map((e) => [e.verdict, e.reasons])).toEqual([
      ["inconclusive", ["mobile: no preview answered"]],
    ]);
  });

  it("a defect it named is a change to make, whole, even when it could not measure the rest", () => {
    const dir = migration();
    const what = `Restore the desktop layout. ${"The rule is in the shared sheet. ".repeat(12)}Edit only that one.`;
    stop(dir, "t2", "parity:qa", "card: C1\nqa", "g2", {
      ...{ approved: false, verdict: "inconclusive", findings: ["mobile: not measured"] },
      blockers: [{ rule: "layout", file: "src/a.tsx:3", what }],
    });
    const v = events(dir).filter((e) => e.type === "review-verdict");
    expect(v.map((e) => [e.verdict, e.keys])).toEqual([["changes", ["src/a.tsx|layout"]]]);
    expect(v[0]?.reasons[0]).toContain("Edit only that one.");
  });

  it("writes none when the gate judged nothing: no PARITY_RESULT, counts only, a producer, no `approved`", () => {
    const dir = migration();
    stop(dir, "t1", "parity:reviewer", "card: C1\nr", "g1");
    stop(dir, "t2", "parity:card-reviewer", "card: C1\nr", "g2", {
      passed: 3,
      rewritten: 1,
      held: 0,
    });
    stop(dir, "t3", "parity:porter", "card: C1\np", "g3", { approved: false });
    stop(dir, "t4", "parity:reviewer", "card: C1\nr", "g4", { ok: false, signal: "api-error 529" });
    expect(events(dir).filter((e) => e.type === "agent-stop")).toHaveLength(4);
    expect(events(dir).filter((e) => e.type === "review-verdict")).toEqual([]);
  });

  it("a foreground gate fires PostToolUse and SubagentStop: one verdict, not two", () => {
    const dir = migration();
    start(dir, "t1", "parity:porter", "card: C1\nport");
    start(dir, "t2", "parity:reviewer", "card: C1\nreview");
    const result = { approved: true, blockers: [] };
    stop(dir, "t2", "parity:reviewer", "card: C1\nreview", "g1", result);
    fire(dir, {
      hook_event_name: "SubagentStop",
      agent_id: "g1",
      agent_type: "parity:reviewer",
      cwd: dir,
      last_assistant_message: `ok\nPARITY_RESULT: ${JSON.stringify(result)}`,
    });
    expect(events(dir).filter((e) => e.type === "review-verdict")).toHaveLength(1);
  });

  it("a background gate gets its verdict from SubagentStop, with the card of its own start", () => {
    const dir = migration();
    start(dir, "t1", "parity:porter", "card: C7\nport");
    start(dir, "t2", "parity:security", "card: C7\naudit");
    fire(dir, {
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_use_id: "t2",
      cwd: dir,
      tool_input: { subagent_type: "parity:security" },
      tool_response: { status: "async_launched", agentId: "bg1" },
    });
    fire(dir, {
      hook_event_name: "SubagentStop",
      agent_id: "bg1",
      agent_type: "parity:security",
      cwd: dir,
      last_assistant_message: 'x\nPARITY_RESULT: {"approved": false, "blockers": ["b1"]}',
    });
    expect(events(dir).find((e) => e.type === "review-verdict")).toMatchObject({
      card: "C7",
      by: "security",
      verdict: "changes",
      attempt: 1,
      id: "t2",
      agentId: "bg1",
    });
  });
});

describe("attempt is rework, not just another dispatch", () => {
  it("false-positive fixture: two components of one page are attempt 1 each", () => {
    const dir = migration();
    start(dir, "t1", "porter", "target: component=Hero page=/cart\nport");
    start(dir, "t2", "porter", "target: component=Footer page=/cart\nport");
    start(dir, "t3", "porter", "target: component=Hero page=/cart\nport again");
    expect(events(dir).map((e) => e.attempt)).toEqual([1, 1, 2]);
  });

  it("a denied or failed dispatch is not an attempt that came back", () => {
    const dir = migration();
    start(dir, "t1", "porter", "card: C1\nport");
    fire(dir, {
      hook_event_name: "PermissionDenied",
      tool_name: "Agent",
      tool_use_id: "t1",
      cwd: dir,
      tool_input: { subagent_type: "porter", prompt: "card: C1\nport" },
    });
    start(dir, "t2", "porter", "card: C1\nport");
    fire(dir, {
      hook_event_name: "PostToolUseFailure",
      tool_name: "Agent",
      tool_use_id: "t2",
      cwd: dir,
      tool_input: { subagent_type: "porter", prompt: "card: C1\nport" },
      error: "boom",
    });
    start(dir, "t3", "porter", "card: C1\nport");
    expect(events(dir).filter((e) => e.type === "agent-start").map((e) => e.attempt)).toEqual([1, 1, 1]);
  });

  it("past the log window the attempt is absent, never a short count", () => {
    const dir = migration();
    start(dir, "t1", "porter", "card: C1\nport");
    // 9 MB of unrelated events pushes the first start out of the tail the hook reads.
    const pad = JSON.stringify({ type: "note", ts: "2026-01-01T00:00:00Z", pad: "x".repeat(900) });
    const f = join(dir, ".parity", "events.jsonl");
    writeFileSync(f, `${readFileSync(f, "utf8")}${`${pad}\n`.repeat(10_000)}`);
    start(dir, "t2", "porter", "card: C1\nport");
    expect(events(dir).find((e) => e.id === "t2")?.attempt).toBeUndefined();
  });
});

describe("verdict attribution when SubagentStop fires first", () => {
  it("a foreground gate: the attributed verdict from PostToolUse is the one that is kept", () => {
    const dir = migration();
    start(dir, "t1", "parity:porter", "target: component=Hero page=/cart\nport");
    start(dir, "t2", "parity:reviewer", "target: component=Hero page=/cart\nreview");
    const result = { approved: false, blockers: ["b"] };
    fire(dir, {
      hook_event_name: "SubagentStop",
      agent_id: "g1",
      agent_type: "parity:reviewer",
      cwd: dir,
      last_assistant_message: `x\nPARITY_RESULT: ${JSON.stringify(result)}`,
    });
    expect(events(dir).filter((e) => e.type === "review-verdict")).toEqual([]);
    stop(dir, "t2", "parity:reviewer", "target: component=Hero page=/cart\nreview", "g1", result);
    const v = events(dir).filter((e) => e.type === "review-verdict");
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ component: "Hero", page: "/cart", attempt: 1, id: "t2", by: "reviewer" });
  });
});

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computeTimeline, parseEvents } from "../../src/timeline/compute.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "emit-agent-lifecycle.mjs");

function migration(phase = "porting") {
  const dir = mkdtempSync(join(tmpdir(), "parity-life-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(
    join(dir, ".parity", "migration.json"),
    JSON.stringify({ phase, currentPage: "/cart" }),
  );
  return dir;
}
function fire(dir: string, payload: unknown, raw?: string, env: Record<string, string> = {}) {
  execFileSync("node", [script], {
    input: raw ?? JSON.stringify(payload),
    cwd: dir,
    env: { ...process.env, ...env },
  });
}
const events = (dir: string) => {
  const f = join(dir, ".parity", "events.jsonl");
  return existsSync(f)
    ? readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
};
const pre = (dir: string, input: Record<string, unknown> = {}) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Agent",
  tool_use_id: "toolu_1",
  cwd: dir,
  session_id: "s1",
  transcript_path: "/Users/x/.claude/projects/p/s1.jsonl",
  tool_input: {
    subagent_type: "parity:porter",
    description: "Port the hero",
    prompt: "SECRET-FREE long prompt",
    model: "sonnet",
    ...input,
  },
});

describe("emit-agent-lifecycle hook", () => {
  it("records agent-start with task, page, phase and model, not the prompt", () => {
    const dir = migration();
    fire(dir, pre(dir));
    const [e] = events(dir);
    expect(e).toMatchObject({
      type: "agent-start",
      agent: "parity:porter",
      id: "toolu_1",
      task: "Port the hero",
      page: "/cart",
      phase: "porting",
      model: "sonnet",
    });
    expect(JSON.stringify(e)).not.toContain("long prompt");
  });

  it("reads the target line from the prompt's first line only", () => {
    const dir = migration();
    fire(dir, pre(dir, { prompt: 'target: component="Mini Cart" page=/cart\nport it' }));
    fire(dir, pre(dir, { prompt: "target: component=hero\nport it" }));
    const [a, b] = events(dir);
    expect(a).toMatchObject({ component: "Mini Cart", page: "/cart" });
    expect(b.component).toBe("hero");
    expect(b.page).toBe("/cart"); // falls back to state.currentPage, as before
  });

  it("drops a free-text currentPage: only a path is a page", () => {
    const dir = migration();
    writeFileSync(
      join(dir, ".parity", "migration.json"),
      JSON.stringify({
        phase: "fix",
        currentPage: "none — all 12 plan pages closed (/ajuda/* closed)",
      }),
    );
    fire(dir, pre(dir));
    expect(events(dir)[0].page).toBeUndefined();
  });

  it("does not guess a component from prose or a later line", () => {
    const dir = migration();
    fire(dir, pre(dir, { prompt: "Port component=hero please\ntarget: component=footer" }));
    fire(dir, pre(dir)); // no line at all
    const evs = events(dir);
    expect(evs).toHaveLength(2);
    for (const e of evs) expect(e.component).toBeUndefined();
  });

  it("uses the first 120 characters of the prompt when there is no description, truncated", () => {
    const dir = migration();
    fire(dir, pre(dir, { description: undefined, prompt: "word ".repeat(100) }));
    expect(events(dir)[0].task.length).toBe(120);
  });

  it("never writes a secret-shaped string from a prompt to the event file", () => {
    const dir = migration();
    const secrets = [
      "sk-ant-api03-abcdefghijklmnop1234",
      "ghp_abcdefghijklmnopqrstuvwx1234",
      "AIzaSyA-abcdefghijklmnopqrstuvwxyz0123",
      "Bearer abcdef1234567890xyz",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkw.abc123",
      "QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTBhYmNkZWY=",
      "password=hunter2hunter2",
    ];
    for (const s of secrets)
      fire(dir, pre(dir, { description: undefined, prompt: `deploy with ${s} now` }));
    const raw = readFileSync(join(dir, ".parity", "events.jsonl"), "utf8");
    expect(raw.split("\n").filter(Boolean)).toHaveLength(secrets.length);
    for (const s of secrets) expect(raw).not.toContain(s.replace(/^password=/, ""));
    expect(raw).toContain("[redacted]");
    // a description is redacted too
    fire(dir, pre(dir, { description: "use sk-abcdefghijklmnop12345" }));
    expect(readFileSync(join(dir, ".parity", "events.jsonl"), "utf8")).not.toContain(
      "sk-abcdefghijklmnop12345",
    );
  });

  it("records the refsUsed an agent declared, strings only, capped", () => {
    const dir = migration();
    fire(dir, pre(dir));
    const refs = [...Array.from({ length: 14 }, (_, i) => `skills/knowledge/x/${i}.md`), 7, ""];
    fire(dir, {
      ...pre(dir),
      hook_event_name: "PostToolUse",
      tool_response: {
        content: [
          {
            type: "text",
            text: `done\nPARITY_RESULT: {"ok": false, "signal": "hydration mismatch", "refsUsed": ${JSON.stringify(refs)}}`,
          },
        ],
      },
    });
    const stop = events(dir).find((e) => e.type === "agent-stop");
    expect(stop.refsUsed).toHaveLength(12);
    expect(stop.refsUsed[0]).toBe("skills/knowledge/x/0.md");
  });

  it("records a foreground stop with PARITY_RESULT, duration, tool uses", () => {
    const dir = migration();
    fire(dir, {
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_use_id: "toolu_1",
      cwd: dir,
      tool_input: { subagent_type: "porter" },
      tool_response: {
        status: "completed",
        agentId: "a1",
        totalDurationMs: 48211,
        totalToolUseCount: 7,
        totalTokens: 12450,
        content: [
          {
            type: "text",
            text: `done\nPARITY_RESULT: {"ok": true, "signal": "${"x".repeat(300)}"}`,
          },
        ],
      },
    });
    const [e] = events(dir);
    expect(e).toMatchObject({
      type: "agent-stop",
      agent: "porter",
      id: "toolu_1",
      agentId: "a1",
      ok: true,
      durationMs: 48211,
      toolUses: 7,
      lastRequestTokens: 12450,
    });
    expect(e.signal.length).toBe(160);
  });

  it("records background launch, then pairs the SubagentStop through agentId", () => {
    const dir = migration();
    fire(dir, pre(dir));
    fire(dir, {
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_use_id: "toolu_1",
      cwd: dir,
      tool_input: { subagent_type: "porter" },
      tool_response: { status: "async_launched", agentId: "bg1" },
    });
    fire(dir, {
      hook_event_name: "SubagentStop",
      agent_id: "bg1",
      agent_type: "porter",
      cwd: dir,
      agent_transcript_path: "/Users/x/.claude/projects/p/s1/subagents/agent-bg1.jsonl",
      last_assistant_message: 'ok\nPARITY_RESULT: {"approved": false}',
    });
    const ev = events(dir);
    expect(ev.map((e) => e.type)).toEqual(["agent-start", "agent-backgrounded", "agent-stop"]);
    expect(ev[2].refsUsed).toBeUndefined();
    const t = computeTimeline(parseEvents(ev.map((e) => JSON.stringify(e)).join("\n")).events);
    expect(t.agents.total).toBe(1);
    expect(t.agents.finished).toBe(1);
    expect(t.agents.unmatched).toEqual([]);
  });

  it("stamps round and card on start and stop, and a background stop inherits them with a duration", () => {
    const dir = migration();
    writeFileSync(
      join(dir, ".parity", "migration.json"),
      JSON.stringify({ phase: "parity", round: 3, currentPage: "/cart" }),
    );
    fire(dir, pre(dir, { prompt: "target: component=hero\ncard: card-7\nport it" }));
    fire(dir, pre(dir, { tool_use_id: "x", prompt: "no card here\ncard: late" }));
    const [a, b] = events(dir);
    expect(a).toMatchObject({ round: 3, card: "card-7", component: "hero" });
    expect(b.card).toBe("late"); // within the first lines: read; prose further down is not
    const second = pre(dir, { prompt: "a\nb\nc\nd\ncard: too-deep" });
    fire(dir, second);
    expect(events(dir)[2].card).toBeUndefined();
    fire(dir, {
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_use_id: "toolu_1",
      cwd: dir,
      tool_input: { subagent_type: "porter" },
      tool_response: { status: "async_launched", agentId: "bg9" },
    });
    // state moved on to round 4 before the agent finished: the stop reports the START's round.
    writeFileSync(
      join(dir, ".parity", "migration.json"),
      JSON.stringify({ phase: "parity", round: 4 }),
    );
    fire(dir, { hook_event_name: "SubagentStop", agent_id: "bg9", agent_type: "porter", cwd: dir });
    const stop = events(dir).at(-1);
    expect(stop).toMatchObject({
      type: "agent-stop",
      id: "toolu_1",
      agentId: "bg9",
      round: 3,
      card: "card-7",
    });
    expect(typeof stop.durationMs).toBe("number");
    expect(stop.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("records a failed agent call as ok:false", () => {
    const dir = migration();
    fire(dir, {
      hook_event_name: "PostToolUseFailure",
      tool_name: "Agent",
      tool_use_id: "toolu_1",
      cwd: dir,
      tool_input: { subagent_type: "porter" },
      error: "boom",
    });
    expect(events(dir)[0]).toMatchObject({ type: "agent-stop", ok: false, signal: "boom" });
  });

  it("a denied dispatch closes its start: PermissionDenied, and a PostToolUse with no agent", () => {
    for (const hook of [
      { hook_event_name: "PermissionDenied" },
      { hook_event_name: "PostToolUse", tool_response: { content: [{ type: "text", text: "Permission to use Agent has been denied." }] } },
      { hook_event_name: "PostToolUse", tool_response: { error: "denied" } },
    ]) {
      const dir = migration();
      fire(dir, { ...hook, tool_name: "Agent", tool_use_id: "toolu_9", cwd: dir, tool_input: { subagent_type: "runner" } });
      expect(events(dir)[0]).toMatchObject({ type: "agent-stop", id: "toolu_9", ok: false, signal: "denied" });
    }
  });

  it("PermissionDenied and the PostToolUse that follows it make ONE stop", () => {
    const dir = migration();
    const base = { tool_name: "Agent", tool_use_id: "toolu_d", cwd: dir, tool_input: { subagent_type: "runner" } };
    fire(dir, { ...base, hook_event_name: "PermissionDenied" });
    fire(dir, { ...base, hook_event_name: "PostToolUse", tool_response: { error: "permission denied" } });
    expect(events(dir).filter((e) => e.type === "agent-stop")).toHaveLength(1);
  });

  it("a completion with no agentId or status is not denied", () => {
    const dir = migration();
    const base = { hook_event_name: "PostToolUse", tool_name: "Agent", cwd: dir, tool_input: { subagent_type: "porter" } };
    fire(dir, { ...base, tool_use_id: "t1", tool_response: { content: [{ type: "text", text: 'done\nPARITY_RESULT: {"ok":true}' }] } });
    fire(dir, { ...base, tool_use_id: "t2", tool_response: { content: [{ type: "text", text: "all good" }], totalDurationMs: 1200 } });
    fire(dir, { ...base, tool_use_id: "t3", tool_response: { content: [{ type: "text", text: "fixed the permission check" }], totalDurationMs: 5 } });
    expect(events(dir).map((e) => e.signal)).not.toContain("denied");
    expect(events(dir)[0]).toMatchObject({ type: "agent-stop", ok: true });
  });

  it("a completed or backgrounded agent is never marked denied", () => {
    const dir = migration();
    fire(dir, { hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "t1", cwd: dir, tool_input: {}, tool_response: { status: "completed", agentId: "a1" } });
    fire(dir, { hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "t2", cwd: dir, tool_input: {}, tool_response: { status: "async_launched", agentId: "a2" } });
    expect(events(dir).map((e) => e.signal)).toEqual([undefined, undefined]);
  });

  const post = (dir: string, text: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name: "PostToolUse",
    tool_name: "Agent",
    tool_use_id: "toolu_1",
    cwd: dir,
    tool_input: { subagent_type: "parity:porter", prompt: "target: component=hero\ncard: B04b\nport it" },
    tool_response: { status: "completed", agentId: "a1", totalDurationMs: 900, content: [{ type: "text", text }] },
    ...extra,
  });
  const subStop = (dir: string, text: string, agentType = "parity:porter") => ({
    hook_event_name: "SubagentStop",
    agent_id: "a1",
    agent_type: agentType,
    cwd: dir,
    agent_transcript_path: "/Users/x/.claude/projects/p/s1/subagents/agent-a1.jsonl",
    last_assistant_message: text,
  });
  const stops = (dir: string) => events(dir).filter((e) => e.type === "agent-stop");

  it("an API error with no PARITY_RESULT is ok:false with its status code", () => {
    const dir = migration();
    fire(dir, post(dir, 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}'));
    expect(stops(dir)[0]).toMatchObject({ ok: false, signal: "api-error 429", reason: "api-error" });
    const d2 = migration();
    fire(d2, {
      hook_event_name: "PostToolUseFailure",
      tool_name: "Agent",
      tool_use_id: "toolu_2",
      cwd: d2,
      tool_input: { subagent_type: "porter" },
      error: "API Error: 529 overloaded",
    });
    expect(stops(d2)[0]).toMatchObject({ ok: false, signal: "api-error 529", reason: "api-error" });
  });

  it("no PARITY_RESULT: a plugin agent failed its contract, another agent's outcome stays unknown", () => {
    const dir = migration();
    fire(dir, post(dir, "I ported the hero."));
    expect(stops(dir)[0]).toMatchObject({ ok: false, signal: "no-result", reason: "no-result" });
    const d2 = migration();
    fire(d2, post(d2, "found 3 files", { tool_input: { subagent_type: "Explore" } }));
    expect(stops(d2)[0]).toMatchObject({ reason: "no-result" });
    expect(stops(d2)[0].ok).toBeUndefined();
  });

  it("one agent-stop per agent: PostToolUse then SubagentStop, or the other way round", () => {
    const ok = 'done\nPARITY_RESULT: {"ok": true}';
    for (const order of ["post-first", "sub-first"]) {
      const dir = migration();
      fire(dir, pre(dir, { prompt: "target: component=hero\ncard: B04b\nport it" }));
      if (order === "post-first") {
        fire(dir, post(dir, ok));
        fire(dir, subStop(dir, ok));
      } else {
        fire(dir, subStop(dir, ok));
        fire(dir, post(dir, ok));
      }
      fire(dir, post(dir, ok)); // a hook that ran twice
      const ev = events(dir);
      expect(stops(dir), order).toHaveLength(1);
      expect(stops(dir)[0], order).toMatchObject({ id: "toolu_1", agentId: "a1", card: "B04b", ok: true });
      const details = ev.filter((e) => e.type === "agent-stop-detail");
      expect(details.some((e) => e.agentTranscript?.endsWith("agent-a1.jsonl")), order).toBe(true);
      const t = computeTimeline(parseEvents(ev.map((e) => JSON.stringify(e)).join("\n")).events);
      expect(t.agents.finished, order).toBe(1);
      expect(t.agents.unmatched, order).toEqual([]);
    }
  });

  it("a gate's PARITY_RESULT becomes one review-verdict", () => {
    const dir = migration();
    const reviewer = (id: string, agentId: string, text: string, agent = "parity:reviewer") => ({
      ...post(dir, text),
      tool_use_id: id,
      tool_input: { subagent_type: agent, prompt: "target: component=hero\ncard: B04b\nreview PR" },
      tool_response: { status: "completed", agentId, content: [{ type: "text", text }] },
    });
    const no = 'PARITY_RESULT: {"approved": false, "blockers": ["Hero.tsx:12 — keep the srcset widths"]}';
    fire(dir, reviewer("r1", "ra", no));
    fire(dir, reviewer("r1", "ra", no)); // duplicate hook: no second verdict
    fire(dir, reviewer("q1", "qa1", 'PARITY_RESULT: {"approved": true, "verdict": "identical", "blockers": []}', "qa"));
    fire(dir, reviewer("p1", "pa", 'PARITY_RESULT: {"approved": true}', "parity:porter"));
    const v = events(dir).filter((e) => e.type === "review-verdict");
    expect(v).toHaveLength(2);
    expect(v[0]).toMatchObject({
      card: "B04b",
      verdict: "changes",
      by: "reviewer",
      reasons: ["Hero.tsx:12 — keep the srcset widths"],
      id: "r1",
    });
    expect(v[1]).toMatchObject({ card: "B04b", verdict: "approve", by: "qa", detail: "identical", reasons: [] });
  });

  it("includes capacity when `parity capacity` is on PATH", () => {
    const dir = migration();
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    writeFileSync(
      join(bin, "parity"),
      `#!/bin/sh\necho '{"slots":2,"limitedBy":"cpu","inputs":{"load1":3.5,"availableGB":8}}'\n`,
    );
    chmodSync(join(bin, "parity"), 0o755);
    fire(dir, pre(dir), undefined, { PATH: `${bin}:${process.env.PATH}` });
    expect(events(dir)[0].capacity).toEqual({
      slots: 2,
      limitedBy: "cpu",
      load1: 3.5,
      availableGB: 8,
    });
  });

  it("ignores internal agents (empty agent_type) and other tools", () => {
    const dir = migration();
    fire(dir, { hook_event_name: "SubagentStop", agent_type: "", agent_id: "x", cwd: dir });
    fire(dir, { ...pre(dir), tool_name: "Bash" });
    expect(events(dir)).toEqual([]);
  });

  it("is inactive outside a migration and when the migration is done", () => {
    const plain = mkdtempSync(join(tmpdir(), "plain-"));
    fire(plain, pre(plain));
    expect(existsSync(join(plain, ".parity"))).toBe(false);
    const finished = migration("done");
    fire(finished, pre(finished));
    expect(events(finished)).toEqual([]);
  });

  it("fails open on malformed input and ignores unknown fields", () => {
    const dir = migration();
    expect(() => fire(dir, null, "not json{")).not.toThrow();
    expect(() => fire(dir, null, "")).not.toThrow();
    expect(() =>
      fire(dir, { ...pre(dir), tool_response: "weird", surprise: { a: 1 } }),
    ).not.toThrow();
    expect(events(dir)).toHaveLength(1);
  });
});

describe("hooks.json wiring", () => {
  const hooks = JSON.parse(readFileSync(resolve(root, "hooks", "hooks.json"), "utf8")).hooks;
  it("wires the lifecycle script to the Agent tool events and SubagentStop", () => {
    for (const ev of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
      const m = (hooks[ev] ?? []).find((h: { matcher?: string }) => h.matcher === "Agent|Task");
      expect(m?.hooks[0].command, ev).toContain("emit-agent-lifecycle.mjs");
    }
    expect(hooks.SubagentStop?.[0]?.hooks[0].command).toContain("emit-agent-lifecycle.mjs");
    // the denied-dispatch stop and the merge guard exist only through these two entries
    const denied = (hooks.PermissionDenied ?? []).find((h: { matcher?: string }) => h.matcher === "Agent|Task");
    expect(denied?.hooks[0].command, "PermissionDenied").toContain("emit-agent-lifecycle.mjs");
    const bash = (hooks.PreToolUse ?? []).find((h: { matcher?: string }) => h.matcher === "Bash");
    expect(bash?.hooks.map((h: { command: string }) => h.command).join("\n"), "PreToolUse Bash").toContain("merge-guard.mjs");
    expect(existsSync(resolve(root, "hooks", "merge-guard.mjs"))).toBe(true);
    expect(existsSync(script)).toBe(true);
  });
});

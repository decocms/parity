import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { parseChat, sessionChat } from "../../src/hub/chat.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const line = (o: unknown) => JSON.stringify(o);
const ev = (ts: string, type: string, extra: Record<string, unknown> = {}): MigrationEvent => ({
  ts,
  type,
  ...extra,
});

describe("parseChat", () => {
  it("keeps what was said, summarizes tools, flags harness text and errors, drops the rest", () => {
    const items = parseChat(
      [
        line({ type: "user", timestamp: "t1", message: { content: "port the Header" } }),
        line({
          type: "user",
          timestamp: "t1",
          message: { content: "<system-reminder>hook</system-reminder>" },
        }),
        line({
          type: "assistant",
          timestamp: "t2",
          message: {
            content: [
              { type: "thinking", thinking: "" },
              { type: "text", text: "On it." },
            ],
          },
        }),
        line({
          type: "assistant",
          timestamp: "t3",
          message: {
            content: [
              {
                type: "tool_use",
                name: "Agent",
                input: { subagent_type: "porter", description: "Header" },
              },
            ],
          },
        }),
        line({
          type: "assistant",
          timestamp: "t3",
          message: {
            content: [{ type: "tool_use", name: "Bash", input: { command: "bun test" } }],
          },
        }),
        line({
          type: "user",
          timestamp: "t4",
          message: { content: [{ type: "tool_result", content: "ok" }] },
        }),
        line({
          type: "user",
          timestamp: "t4",
          message: { content: [{ type: "tool_result", is_error: true, content: "boom" }] },
        }),
        line({ type: "attachment", timestamp: "t5" }),
        "not json",
      ].join("\n"),
    );
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ["user", "port the Header"],
      ["meta", "<system-reminder>hook</system-reminder>"],
      ["assistant", "On it."],
      ["tool", "→ porter: Header"],
      ["tool", "Bash · bun test"],
      ["error", "boom"],
    ]);
  });
});

describe("sessionChat", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let prev: string | undefined;
  let proj: string;
  beforeEach(() => {
    tmp = makeTmpDir();
    prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmp.path;
    proj = join(tmp.path, "projects", "p");
    mkdirSync(join(proj, "s1", "subagents"), { recursive: true });
    writeFileSync(
      join(proj, "s1.jsonl"),
      line({ type: "assistant", timestamp: "t", message: { content: "orchestrator here" } }),
    );
    writeFileSync(
      join(proj, "s1", "subagents", "agent-x.jsonl"),
      line({ type: "assistant", timestamp: "t", message: { content: "porter here" } }),
    );
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
    tmp.cleanup();
  });

  const start = (extra: Record<string, unknown> = {}) =>
    ev(new Date(Date.now() - 60000).toISOString(), "agent-start", {
      agent: "porter",
      id: "a",
      transcript: join(proj, "s1.jsonl"),
      ...extra,
    });

  it("the orchestrator reads the dispatcher's file; the subagent reads its own, never the dispatcher's", () => {
    const events = [
      start(),
      ev(new Date().toISOString(), "agent-backgrounded", { id: "a", agentId: "x" }),
    ];
    const orch = sessionChat(events, "orchestrator");
    expect(orch.items.length).toBe(1);
    expect(orch.items[0]?.text).toBe("orchestrator here");
    const porter = sessionChat(events, "a");
    expect(porter.items.length).toBe(1);
    expect(porter.items[0]?.text).toBe("porter here");
  });

  it("a running foreground agent with two fresh unclaimed files is ambiguous, not guessed", () => {
    writeFileSync(join(proj, "s1", "subagents", "agent-y.jsonl"), "");
    const r = sessionChat([start()], "a");
    expect(r.path).toBeNull();
    expect(r.reason).toBe("ambiguous");
  });

  it("refuses a transcript outside the Claude projects dir, whatever events.jsonl says", () => {
    const outside = join(tmp.path, "secret.jsonl");
    writeFileSync(outside, line({ type: "user", timestamp: "t", message: { content: "secret" } }));
    const r = sessionChat([start({ transcript: outside })], "orchestrator");
    expect(r.items).toEqual([]);
    expect(r.path).toBeNull();
  });
});

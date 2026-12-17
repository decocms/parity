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
  it("ids are the line's uuid + block place, unique, and survive the window sliding", () => {
    const l1 = line({
      type: "assistant",
      uuid: "u1",
      timestamp: "t",
      message: {
        content: [
          { type: "text", text: "a" },
          { type: "tool_use", name: "Bash", input: { command: "x" } },
        ],
      },
    });
    const l2 = line({ type: "assistant", uuid: "u2", timestamp: "t", message: { content: "b" } });
    const both = parseChat([l1, l2].join("\n"));
    expect(both.map((i) => i.id)).toEqual(["u1:0", "u1:1", "u2:0"]);
    expect(parseChat(l2)[0]?.id).toBe("u2:0");
    const noUuid = parseChat(
      [
        line({ type: "user", timestamp: "t", message: { content: "x" } }),
        line({ type: "user", timestamp: "t", message: { content: "y" } }),
      ].join("\n"),
    );
    expect(noUuid).toHaveLength(2);
    expect(new Set(noUuid.map((i) => i.id)).size).toBe(2);
  });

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
            model: "claude-sonnet-5-5",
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
    expect(items.find((i) => i.kind === "assistant")?.model).toBe("claude-sonnet-5-5");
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
      [
        line({
          type: "assistant",
          timestamp: "t",
          message: { model: "claude-opus-5-5", content: "earlier" },
        }),
        line({
          type: "assistant",
          timestamp: "t",
          message: { model: "<synthetic>", content: "interrupted" },
        }),
        line({
          type: "assistant",
          timestamp: "t",
          message: { model: "claude-sonnet-5-5", content: "orchestrator here" },
        }),
      ].join("\n"),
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
    expect(orch.items.length).toBe(3);
    expect(orch.items.at(-1)?.text).toBe("orchestrator here");
    // In order of first use, the current one last; the harness's `<synthetic>` is not a model.
    expect(orch.models).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    const porter = sessionChat(events, "a");
    expect(porter.items.length).toBe(1);
    expect(porter.items[0]?.text).toBe("porter here");
  });

  it("the owner's hub messages to this session sit in the conversation by time, marked delivered or not", () => {
    const events = [start(), ev("x", "chat-delivered", { message: "m1", to: "orchestrator" })];
    const inbox = [
      { id: "m1", ts: "s", text: "how is it going?", from: "owner", via: "web", kind: "message" as const, to: "orchestrator" },
      { id: "m2", ts: "u", text: "start two more fixers", from: "owner", via: "web", kind: "message" as const, to: "orchestrator" },
      { id: "m3", ts: "u", text: "for the porter", from: "owner", via: "web", kind: "message" as const, to: "a" },
      { id: "t1", ts: "u", text: "a task, not a chat line", from: "owner", via: "web" },
    ];
    const orch = sessionChat(events, "orchestrator", inbox);
    const mine = orch.items.filter((i) => i.owner);
    expect(mine.map((i) => [i.text, i.owner?.delivered])).toEqual([
      ["how is it going?", true],
      ["start two more fixers", false],
    ]);
    // Merged by ts around the transcript's lines ("t"), not appended at the end.
    expect(orch.items[0]?.id).toBe("owner:m1");
    expect(orch.items.at(-1)?.id).toBe("owner:m2");
    // A session with no transcript yet still shows what the owner sent it.
    expect(sessionChat([], "orchestrator", inbox).items.map((i) => i.id)).toEqual(["owner:m1", "owner:m2"]);
  });

  it("a running foreground agent with two fresh unclaimed files is ambiguous, not guessed", () => {
    writeFileSync(join(proj, "s1", "subagents", "agent-y.jsonl"), "");
    const r = sessionChat([start()], "a");
    expect(r.path).toBeNull();
    expect(r.reason).toBe("ambiguous");
  });

  it("a dispatch that never became an agent does not take a later agent's file", () => {
    const later = new Date(Date.now() - 30000).toISOString();
    const events = [
      start(),
      ev(new Date(Date.now() - 59000).toISOString(), "agent-stop", { id: "a", signal: "denied" }),
      ev(later, "agent-start", { agent: "fixer", id: "b", transcript: join(proj, "s1.jsonl") }),
    ];
    const denied = sessionChat(events, "a");
    expect(denied.path).toBeNull();
    expect(denied.reason).toBe("no-transcript");
    // The one fresh file (agent-x, born after b's dispatch) is still b's.
    const running = sessionChat(events, "b");
    expect(running.items.length).toBe(1);
    expect(running.items[0]?.text).toBe("porter here");
  });

  it("a running agent does not take a file born after the next dispatch from the same session", () => {
    const events = [
      start(),
      ev(new Date(Date.now() - 30000).toISOString(), "agent-start", {
        agent: "fixer",
        id: "b",
        transcript: join(proj, "s1.jsonl"),
      }),
    ];
    const r = sessionChat(events, "a");
    expect(r.path).toBeNull();
    expect(r.reason).toBe("starting");
  });

  it("refuses a transcript outside the Claude projects dir, whatever events.jsonl says", () => {
    const outside = join(tmp.path, "secret.jsonl");
    writeFileSync(outside, line({ type: "user", timestamp: "t", message: { content: "secret" } }));
    const r = sessionChat([start({ transcript: outside })], "orchestrator");
    expect(r.items).toEqual([]);
    expect(r.path).toBeNull();
  });
});

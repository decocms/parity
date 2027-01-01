import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskAddCommand } from "../../src/commands/task.ts";
import type { MigrationEvent } from "../../src/events.ts";
import { sessionChat } from "../../src/hub/chat.ts";
import { dispatch } from "../../src/hub/dispatch.ts";
import { HUB_ASKED, askPrompt, messageReader, noReader } from "../../src/hub/session-ask.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { INIT, fakeSdk, rig, success } from "./dispatch.rig.ts";

// The dispatch below runs on a scripted SDK; the setup's stand-in provider has no credential lease.
vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

const NOW = Date.parse("2027-01-01T02:00:00.000Z");
const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
const start = (id: string, min: number, extra: Record<string, unknown> = {}): MigrationEvent => ({
  ts: at(min),
  type: "agent-start",
  agent: "parity:scout",
  id,
  task: "task: full-discovery",
  source: "dispatch",
  ...extra,
});
const stop = (id: string, min: number): MigrationEvent => ({
  ts: at(min),
  type: "agent-stop",
  agent: "parity:scout",
  id,
  ok: true,
  status: "done",
});
const msg = (id: string, to: string, text = "why were there 3 errors?") => ({
  id,
  ts: at(1),
  text,
  from: "owner",
  via: "web",
  kind: "message" as const,
  to,
});

let t: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  t = makeTmpDir();
  dir = join(t.path, ".parity");
  mkdirSync(dir);
});
afterEach(() => t.cleanup());

describe("who reads a message to a session", () => {
  it("a running hub dispatch reads its own; an ended one, and the orchestrator of a hub-run migration, nobody", () => {
    const events = [start("d-run", 5), start("d-done", 50), stop("d-done", 49)];
    expect(messageReader(events, "d-run", dir, NOW)).toBe("agent");
    expect(messageReader(events, "d-done", dir, NOW)).toBeNull();
    expect(messageReader(events, "orchestrator", dir, NOW)).toBeNull();
    expect(messageReader(events, "d-nobody", dir, NOW)).toBeNull();
  });

  it("with a Claude Code orchestrator session the orchestrator, and a running plugin subagent through it, read theirs", () => {
    const events = [start("d-sub", 5, { source: undefined })];
    expect(messageReader(events, "d-sub", dir, NOW)).toBeNull();
    writeFileSync(join(dir, "pane.json"), JSON.stringify({ pane: "%1" }));
    expect(messageReader(events, "orchestrator", dir, NOW)).toBe("orchestrator");
    expect(messageReader(events, "d-sub", dir, NOW)).toBe("orchestrator");
  });
});

describe("a message nobody reads is refused before it is written", () => {
  it("`parity task add --to` an ended session or the orchestrator fails and writes nothing", () => {
    appendFileSync(
      join(dir, "events.jsonl"),
      `${[start("d-done", 50), stop("d-done", 49)].map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    expect(taskAddCommand("why?", { dir, to: "d-done", wake: false })).toBe(1);
    expect(taskAddCommand("status?", { dir, to: "orchestrator", wake: false })).toBe(1);
    expect(existsSync(join(dir, "inbox.jsonl"))).toBe(false);
    expect(noReader(dir, "d-done")).toMatch(/chat do hub/);
    expect(noReader(dir, "orchestrator")).toMatch(/hub's code runs this migration's loop/);
  });

  it("the hub chat's question names the session, its task and where its steps are", () => {
    const events = [start("d-done", 50), stop("d-done", 49)];
    mkdirSync(join(dir, "steps"));
    writeFileSync(join(dir, "steps", "d-done.jsonl"), "");
    const p = askPrompt(events, "d-done", "why were there 3 errors?", { name: "acme", dir });
    expect(p).toContain("why were there 3 errors?");
    expect(p).toContain("parity:scout");
    expect(p).toContain(join(dir, "steps", "d-done.jsonl"));
    expect(p).toMatch(/ended .* \(done\)/);
    expect(askPrompt(events, "orchestrator", "status?", { name: "acme", dir })).toMatch(
      /no orchestrator agent to ask/,
    );
  });
});

describe("the owner's message in the session's conversation", () => {
  const chatDir = () => {
    const d = join(t.path, "chat");
    mkdirSync(d, { recursive: true });
    return join(d, "stream.jsonl");
  };
  const line = (o: unknown) => `${JSON.stringify(o)}\n`;

  it("to an ended session and never answered: unanswered, not waiting", () => {
    const events = [start("d-done", 50), stop("d-done", 49)];
    const c = sessionChat(events, "d-done", [msg("m1", "d-done")], undefined, dir);
    const mine = c.items.filter((i) => i.owner);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.owner?.state).toBe("unanswered");
  });

  it("to a running dispatch: waiting until handed over, then delivered", () => {
    const events: MigrationEvent[] = [{ ...start("d-run", 1), ts: new Date().toISOString() }];
    const before = sessionChat(events, "d-run", [msg("m1", "d-run")], undefined, dir);
    expect(before.items.find((i) => i.owner)?.owner?.state).toBe("waiting");
    events.push({
      ts: new Date().toISOString(),
      type: "chat-delivered",
      message: "m1",
      to: "d-run",
      via: "dispatch",
    });
    expect(
      sessionChat(events, "d-run", [msg("m1", "d-run")], undefined, dir).items.find((i) => i.owner)
        ?.owner?.state,
    ).toBe("delivered");
  });

  it("asked of the hub chat: its answer sits under the question — answering, answered, or failed", () => {
    const stream = chatDir();
    const events = [
      start("d-done", 50),
      stop("d-done", 49),
      { ts: at(1), type: HUB_ASKED, message: "m1", to: "d-done", turn: "turn-1" },
    ];
    const inbox = [msg("m1", "d-done")];
    const answer = () =>
      sessionChat(events, "d-done", inbox, undefined, dir, stream).items.find((i) => i.owner)
        ?.owner;

    writeFileSync(
      stream,
      line({
        type: "user",
        uuid: "turn-0",
        timestamp: at(9),
        message: { content: "an older, unrelated question" },
      }),
    );
    appendFileSync(
      stream,
      line({
        type: "user",
        uuid: "turn-1",
        timestamp: at(1),
        message: { content: "why were there 3 errors?" },
      }),
    );
    expect(answer()).toMatchObject({ state: "hub", answer: { state: "answering", items: [] } });

    appendFileSync(
      stream,
      line({
        type: "assistant",
        uuid: "a1",
        timestamp: at(0),
        message: { content: "None of them stopped the work." },
      }),
    );
    writeFileSync(join(stream, "..", "exit"), "0\n");
    const done = answer();
    expect(done?.answer?.state).toBe("answered");
    expect(done?.answer?.items.map((i) => i.text)).toEqual(["None of them stopped the work."]);

    // A turn that ended with nothing said is a failure, never an answer.
    writeFileSync(
      stream,
      line({ type: "user", uuid: "turn-1", timestamp: at(1), message: { content: "q" } }),
    );
    writeFileSync(join(stream, "..", "exit"), "1\n");
    expect(answer()?.answer).toEqual({ state: "failed", items: [] });
  });

  it("without the hub's stream the answer cannot be read, and says so", () => {
    const events = [
      start("d-done", 50),
      stop("d-done", 49),
      {
        ts: at(1),
        type: HUB_ASKED,
        message: "m1",
        to: "d-done",
        turn: "turn-1",
        stream: "/etc/passwd",
      },
    ];
    // The event's own `stream` is never read: a log line does not choose a file for the hub.
    expect(
      sessionChat(events, "d-done", [msg("m1", "d-done")], undefined, dir).items.find(
        (i) => i.owner,
      )?.owner?.answer?.state,
    ).toBe("failed");
  });
});

describe("a running hub dispatch hears the owner after its next tool call", () => {
  it("hands over the messages to THIS dispatch once, marks them delivered, and ignores its runner's calls", async () => {
    vi.stubEnv("PARITY_HUB_URL", "");
    const r = rig();
    try {
      const said: Array<string | undefined> = [];
      const sdk = fakeSdk(async function* (o) {
        yield INIT;
        const post = o.hooks?.PostToolUse?.[0]?.hooks[0];
        if (!post) throw new Error("no PostToolUse hook");
        const call = (sub?: string) =>
          post(
            {
              hook_event_name: "PostToolUse",
              session_id: "s",
              transcript_path: "",
              cwd: r.work,
              tool_name: "Read",
              tool_input: {},
              tool_response: "",
              tool_use_id: "toolu_1",
              ...(sub ? { agent_id: sub, agent_type: "runner" } : {}),
            } as HookInput,
            "toolu_1",
            { signal: new AbortController().signal },
          ) as Promise<{ hookSpecificOutput?: { additionalContext?: string } }>;
        appendFileSync(
          join(r.dir, "inbox.jsonl"),
          `${[msg("m1", "d-me", "why did it fail?"), msg("m2", "d-other")].map((m) => JSON.stringify(m)).join("\n")}\n`,
        );
        said.push((await call("sub-1")).hookSpecificOutput?.additionalContext);
        said.push((await call()).hookSpecificOutput?.additionalContext);
        said.push((await call()).hookSpecificOutput?.additionalContext);
        yield success() as SDKMessage;
      });
      const out = await dispatch(r.input({ id: "d-me" }), sdk.deps);
      expect(out.status, JSON.stringify(out)).toBe("done");
      expect(said).toHaveLength(3);
      expect(said[0]).toBeUndefined();
      expect(said[1]).toContain("why did it fail?");
      expect(said[1]).not.toContain("3 errors");
      expect(said[2]).toBeUndefined();
      const delivered = r.events("chat-delivered");
      expect(delivered.map((e) => [e.message, e.to, e.via])).toEqual([["m1", "d-me", "dispatch"]]);
      expect(readFileSync(join(r.dir, "inbox.jsonl"), "utf8")).toContain("m2");
    } finally {
      r.cleanup();
      vi.unstubAllEnvs();
    }
  });
});

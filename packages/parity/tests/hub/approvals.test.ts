import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { approvalsView } from "../../src/hub/approvals.ts";
import { sessionCall, sessionChat } from "../../src/hub/chat.ts";
import { answerQuestion as fromHub, readEvents } from "../../src/hub/data.ts";
import { askOwner } from "../../src/hub/dispatch-approval.ts";
import { answerQuestion, parkQuestion, readQuestions } from "../../src/questions.ts";
import { openSteps } from "../../src/steps/ledger.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  tmp = makeTmpDir("approvals-");
  dir = join(tmp.path, ".parity");
  mkdirSync(dir);
});
afterEach(() => tmp.cleanup());

const ask = (over: Partial<Parameters<typeof askOwner>[1]> = {}) =>
  askOwner(dir, {
    verdict: { action: "deploy", reason: "`wrangler deploy` is a deploy" },
    tool: "Bash",
    cwd: "",
    input: { command: "wrangler deploy" },
    agent: "fixer",
    task: "fix/7",
    blocks: "7",
    dispatchId: "d-1",
    toolUseId: "toolu_1",
    ...over,
  }) as { state: string; id: string };
const items = () => approvalsView(dir).items;
const raw = (line: object) =>
  appendFileSync(join(dir, "questions.jsonl"), `${JSON.stringify(line)}\n`);

describe("the list", () => {
  it("nothing recorded is an empty list, a torn line is counted, and an unreadable file throws", () => {
    expect(approvalsView(dir)).toEqual({ items: [], torn: 0, sealed: false });
    // A question of the run is not an approval.
    parkQuestion(dir, {
      code: "agent",
      kind: "judgement",
      phase: "fix",
      question: "which?",
      applied: "a",
      blocks: "x",
    });
    appendFileSync(join(dir, "questions.jsonl"), '{"id":"q-appro\n');
    expect(approvalsView(dir)).toEqual({ items: [], torn: 1, sealed: false });
    const bad = join(tmp.path, "bad");
    mkdirSync(join(bad, "questions.jsonl"), { recursive: true });
    expect(() => approvalsView(bad)).toThrow();
    const log = join(tmp.path, "log");
    mkdirSync(join(log, "events.jsonl"), { recursive: true });
    expect(() => approvalsView(log)).toThrow();
  });

  it("has the risk, a preview of its kind, the step that asked, and then who decided", () => {
    const { id } = ask({ cwd: "apps/a" });
    ask({
      verdict: { action: "cms-publish", reason: "publishes" },
      tool: "mcp__cms__PUBLISH",
      input: { entry: "home", draft: { a: 1 } },
      toolUseId: undefined,
    });
    expect(items()).toMatchObject([
      {
        id,
        status: "pending",
        action: "deploy",
        agent: "fixer",
        task: "fix/7",
        preview: { type: "command", command: "wrangler deploy", cwd: "apps/a", options: null },
        step: { session: "d-1", call: "toolu_1" },
      },
      {
        action: "cms-publish",
        preview: {
          type: "tool",
          tool: "mcp__cms__PUBLISH",
          args: [
            ["entry", "home"],
            ["draft", '{\n  "a": 1\n}'],
          ],
        },
        step: null,
      },
    ]);
    const askedAt = items()[0]?.askedAt;
    answerQuestion(dir, id, "Approve ", { by: "ana@example.com", via: "hub" });
    const done = items().at(-1);
    expect(done).toMatchObject({
      id,
      status: "approved",
      askedAt,
      decision: { by: "person", name: "ana@example.com", via: "hub", answer: "Approve" },
    });
    expect(done).not.toHaveProperty("revision");
  });

  it("anything but the yes is a no, and an answer with no name does not invent one", () => {
    answerQuestion(dir, ask().id, "approve the other one");
    expect(items()).toMatchObject([{ status: "denied", decision: { name: null, via: "cli" } }]);
  });

  it("a delegated decision says so; one the owner took is not on the list", () => {
    emitEvent(dir, "decision", {
      surface: "Header",
      decision: "as-is",
      why: "3 px",
      delegated: true,
    });
    emitEvent(dir, "decision", {
      surface: "Footer",
      decision: "as-is",
      why: "x",
      delegated: false,
    });
    expect(items()).toMatchObject([
      {
        status: "decided",
        action: "delegated",
        reason: "3 px",
        decision: { by: "delegation", answer: "as-is" },
        preview: { text: "Header" },
      },
    ]);
  });

  it("a request from before the call was recorded still shows, and says what it does not know", () => {
    raw({
      id: "q-approval-aaaa-1",
      ts: "2026-01-01T00:00:00Z",
      status: "open",
      question: "deploy?",
    });
    expect(items()).toMatchObject([
      {
        status: "pending",
        action: null,
        step: null,
        askedAt: "2026-01-01T00:00:00Z",
        preview: { type: "text", text: "deploy?" },
      },
    ]);
  });

  it("takes the credentials out, also of a line its writer did not redact", () => {
    const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz";
    ask({ input: { command: `CF_TOKEN=${secret} wrangler deploy` } });
    const approval = readQuestions(dir)[0]?.approval;
    expect(JSON.stringify(readQuestions(dir))).not.toContain(secret);
    raw({
      id: "q-approval-bbbb-1",
      status: "open",
      question: `run with ${secret}`,
      approval: {
        ...approval,
        tool: "X",
        input: { password: "hunter2", note: `Bearer ${secret}`, deep: { token: "s3cret" } },
      },
    });
    expect(items()).toHaveLength(2);
    const out = JSON.stringify(items());
    for (const s of [secret, "hunter2", "s3cret"]) expect(out).not.toContain(s);
    expect(out).toContain("wrangler deploy");
  });
});

describe("the answer", () => {
  it("counts only for the content that was shown", () => {
    const { id } = ask();
    const revision = items()[0]?.revision;
    expect(revision).toMatch(/^[0-9a-f]{16}$/);
    const last = readQuestions(dir)[0];
    raw({
      ...last,
      approval: { ...readQuestions(dir)[0]?.approval, input: { command: "wrangler delete" } },
    });
    expect(fromHub(dir, id, "approve", { revision })).toMatchObject({
      ok: false,
      error: expect.stringContaining("not the one that was shown"),
    });
    // The hub takes no approval from a caller that does not say what it read.
    expect(fromHub(dir, id, "approve")).toMatchObject({ ok: false });
    expect(readQuestions(dir)[0]?.status).toBe("open");
    expect(fromHub(dir, id, "approve", { revision: items()[0]?.revision })).toEqual({ ok: true });
  });

  it("the first of two wins, and the file keeps one answer", () => {
    const { id } = ask();
    const revision = items()[0]?.revision;
    expect(fromHub(dir, id, "deny", { revision, by: "ana@example.com" })).toEqual({ ok: true });
    expect(fromHub(dir, id, "approve", { revision, by: "bia@example.com" })).toMatchObject({
      ok: false,
      error: `question ${id} is already answered`,
    });
    expect(items()).toMatchObject([{ status: "denied", decision: { name: "ana@example.com" } }]);
    expect(readEvents(dir).filter((e) => e.type === "question-answered")).toHaveLength(1);
  });

  it("the first wins between processes too: the CLI while the hub answers", async () => {
    const src = join(import.meta.dirname, "..", "..", "src", "questions.ts");
    // They all start answering at the same instant, or the first would be done before the last began.
    const code = `import { answerQuestion } from ${JSON.stringify(src)};
      const [dir, id, at, by] = process.argv.slice(1);
      while (Date.now() < Number(at)) {}
      console.log(answerQuestion(dir, id, "approve", { by }).ok);`;
    const run = promisify(execFile);
    for (let round = 0; round < 3; round++) {
      const { id } = ask({ task: `fix/${round}` });
      const at = String(Date.now() + 1000);
      const out = await Promise.all(
        ["a", "b", "c", "d"].map((by) => run("bun", ["-e", code, dir, id, at, by])),
      );
      expect(out.filter((o) => o.stdout.trim() === "true")).toHaveLength(1);
      const lines = readFileSync(join(dir, "questions.jsonl"), "utf8").trim().split("\n");
      expect(lines.filter((l) => JSON.parse(l).id === id && l.includes('"answered"'))).toHaveLength(
        1,
      );
    }
  }, 30_000);

  it("a question of the run is still answered without a revision", () => {
    parkQuestion(dir, {
      code: "agent",
      id: "q-fix-1",
      kind: "judgement",
      phase: "fix",
      question: "which?",
      applied: "a",
      blocks: "x",
    });
    expect(fromHub(dir, "q-fix-1", "this one")).toEqual({ ok: true });
  });
});

describe("the conversation of an agent the hub ran", () => {
  it("comes from its step ledger: pages back, pairs a call with its result, and says what was lost", async () => {
    emitEvent(dir, "agent-start", {
      id: "d-1",
      agent: "parity:fixer",
      source: "dispatch",
      task: "menu",
    });
    expect(sessionChat(readEvents(dir), "d-1", [], undefined, dir)).toMatchObject({
      path: null,
      reason: "no-transcript",
    });
    const steps = openSteps(dir, "d-1");
    const say = (content: unknown[], type = "assistant", more = {}) =>
      steps.message({ type, parent_tool_use_id: null, message: { content }, ...more });
    say([{ type: "text", text: "first" }]);
    for (let i = 0; i < 400; i++) say([{ type: "text", text: `line ${i}` }]);
    say([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", token: "abc" } }]);
    say([{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }], "user");
    say([{ type: "text", text: "the runner's words" }], "assistant", { parent_tool_use_id: "t9" });
    await steps.close();
    const events = readEvents(dir);
    const page = sessionChat(events, "d-1", [], undefined, dir);
    expect(page.items).toHaveLength(401);
    expect(page.items.slice(-2)).toMatchObject([
      { kind: "tool", text: "Bash · ls", callId: "t1" },
      { kind: "result", callId: "t1" },
    ]);
    const before = sessionChat(events, "d-1", [], String(page.older), dir);
    expect(before.items.map((i) => i.text)).toEqual(["first", "line 0"]);
    expect(before.older).toBeNull();
    expect(() => sessionChat(events, "d-1", [], "3:other:x", dir)).toThrow(/not a cursor/);
    expect(sessionCall(events, "d-1", "t1", dir)).toEqual({
      id: "t1",
      input: "command: ls\ntoken: [redacted]",
      output: "a.txt",
      error: false,
    });
    expect(sessionCall(events, "d-1", "t2", dir)).toBeNull();
    // Only an agent the log says the hub ran is read from there: the key comes from a request.
    expect(sessionChat(events, "d-2", [], undefined, dir)).toMatchObject({
      path: null,
      reason: "unknown",
    });

    writeFileSync(
      join(dir, "steps", "d-1.jsonl"),
      [1, 4]
        .map((seq) =>
          JSON.stringify({
            dispatchId: "d-1",
            seq,
            ts: "2026-01-01T00:00:00Z",
            type: "text",
            text: `s${seq}`,
          }),
        )
        .join("\n"),
    );
    expect(sessionChat(events, "d-1", [], undefined, dir).items.map((i) => i.text)).toEqual([
      "s1",
      "[2 step(s) lost here]",
      "s4",
    ]);
  });
  it("reads only the page asked for: a ledger too big to read whole still shows its end", () => {
    emitEvent(dir, "agent-start", {
      id: "d-1",
      agent: "parity:fixer",
      source: "dispatch",
      task: "menu",
    });
    const file = join(dir, "steps", "d-1.jsonl");
    mkdirSync(join(dir, "steps"));
    const line = (seq: number, more: object) =>
      `${JSON.stringify({ dispatchId: "d-1", seq, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), toolUseId: null, parentAgent: null, ...more })}\n`;
    writeFileSync(file, line(1, { type: "session", event: "init", model: "model-a" }));
    // A sparse hole longer than a string can be (V8 caps one near 512 MB): the old whole-file read
    // failed here and showed "unreadable". It costs no disk.
    truncateSync(file, 600 * 1024 * 1024);
    appendFileSync(
      file,
      [
        "\n",
        ...Array.from({ length: 400 }, (_, i) => line(10 + i, { type: "text", text: `say ${i}` })),
        "{torn\n",
        line(410, { type: "steps-lost", count: 2 }),
        line(413, { type: "text", text: "last" }),
        '{"dispatchId":"d-1","seq":414,"ty',
      ].join(""),
    );
    const page = sessionChat(readEvents(dir), "d-1", [], undefined, dir);
    expect(page.items).toHaveLength(400);
    expect(page.items.slice(-5).map((i) => i.text)).toEqual([
      "say 399",
      // A torn line, then the 2 the writer gave up, then 2 numbers skipped. The write in progress
      // after the last step is not a loss.
      "[1 step(s) lost here]",
      "[2 step(s) lost here]",
      "[2 step(s) lost here]",
      "last",
    ]);
    expect(page.models).toEqual(["model-a"]);
    expect(page.truncated).toBe(true);
    // The cursor is the byte the page starts at, as for a transcript.
    expect(Number(String(page.older).split(":")[0])).toBeGreaterThan(600 * 1024 * 1024);
  });
  it("tells a loss once wherever a page ends, right at it included", () => {
    emitEvent(dir, "agent-start", { id: "d-1", agent: "parity:fixer", source: "dispatch", task: "menu" });
    mkdirSync(join(dir, "steps"));
    // The newest page holds 400 steps: with the loss just before the 400th from the end, and well inside it.
    for (const lostAfter of [600, 800]) {
      const seqs = [...Array(1005).keys()].map((n) => n + 1).filter((n) => n <= lostAfter || n > lostAfter + 5);
      writeFileSync(
        join(dir, "steps", "d-1.jsonl"),
        seqs
          .map((seq) => `${JSON.stringify({ dispatchId: "d-1", seq, ts: "2026-01-01T00:00:00Z", type: "text", text: `s${seq}` })}\n`)
          .join(""),
      );
      const seen: string[] = [];
      let pages = 0;
      for (let older: string | null | undefined; older !== null; pages++) {
        const page = sessionChat(readEvents(dir), "d-1", [], older, dir);
        seen.unshift(...page.items.map((i) => i.text));
        older = page.older;
      }
      expect(pages).toBeGreaterThan(1);
      expect(seen.filter((t) => t.includes("lost here"))).toEqual(["[5 step(s) lost here]"]);
      expect(seen[seen.indexOf("[5 step(s) lost here]") + 1]).toBe(`s${lostAfter + 6}`);
      expect(seen.filter((t) => t.startsWith("s"))).toHaveLength(1000);
    }
  });
});

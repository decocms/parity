import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIELD_CAP, openSteps, readStep, readSteps } from "../../src/steps/ledger.ts";
import { mapMessage } from "../../src/steps/map.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { STREAM } from "./stream.fixture.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
});
afterEach(() => {
  vi.restoreAllMocks();
  tmp.cleanup();
});

const raw = (id: string) => readFileSync(join(dir, "steps", `${id}.jsonl`), "utf8");
const text = (t: string) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "text", text: t }] },
});
/** Real failures, no mock: a file where the directory should be refuses every write under it. */
const breakSteps = () => writeFileSync(join(dir, "steps"), "");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("replay of a recorded stream", () => {
  it("produces exactly the expected steps", async () => {
    expect(STREAM).toHaveLength(17);
    const rec = openSteps(dir, "d-1");
    for (const m of STREAM) rec.message(m);
    expect(await rec.close()).toEqual({ lost: 0 });

    const list = readSteps(dir, "d-1");
    expect(list).toMatchObject({ status: "ok", gaps: [], lastSeq: 17 });
    expect(
      list.steps.map(
        (s) => `${s.seq} ${s.type} ${s.toolUseId ?? "-"} ${s.parentAgent?.id ?? "main"}`,
      ),
    ).toEqual([
      "1 session - main",
      "2 reasoning - main",
      "3 text - main",
      "4 tool-start toolu_bash main",
      "5 tool-end toolu_bash main",
      "6 api-retry - main",
      "7 rate-limit - main",
      "8 tool-start toolu_agent main",
      "9 subagent-start toolu_agent main",
      "10 tool-start toolu_edit task_1",
      "11 tool-end toolu_edit task_1",
      "12 permission-denied toolu_push task_1",
      "13 subagent-end toolu_agent main",
      "14 tool-end toolu_agent main",
      "15 compaction - main",
      "16 compaction - main",
      "17 result - main",
    ]);
    const step = (seq: number) => readStep(dir, "d-1", seq);
    expect(step(1)).toMatchObject({
      event: "init",
      sessionId: "11111111-2222-4333-8444-555555555555",
    });
    expect(step(5)).toMatchObject({
      toolName: "Bash",
      isError: true,
      output: "exit 2: could not compare",
      durationMs: expect.any(Number),
    });
    expect(step(10)).toMatchObject({
      input: { file_path: "/work/acme/src/Header.tsx" },
      parentAgent: { id: "task_1", type: "fixer", toolUseId: "toolu_agent" },
    });
    expect(step(12)).toMatchObject({
      reason: "push to the default branch",
      parentAgent: { type: "fixer" },
    });
    expect(step(17)).toMatchObject({
      status: "success",
      isError: false,
      turns: 7,
      costUsd: 0.42,
      usageByModel: { "claude-sonnet-5": { inputTokens: 1200, outputTokens: 340 } },
    });
  });

  it("takes the steps the stream does not carry from the caller", async () => {
    const rec = openSteps(dir, "d-1");
    rec.record({
      type: "router-decision",
      decision: "fix",
      reason: "2 open cards",
      state: { round: 3 },
    });
    rec.record({
      type: "permission-requested",
      toolUseId: "toolu_1",
      toolName: "Bash",
      input: { command: "ls" },
    });
    rec.record({
      type: "permission-resolved",
      toolUseId: "toolu_1",
      toolName: "Bash",
      outcome: "allow",
      by: "owner",
    });
    await rec.close();
    expect(readSteps(dir, "d-1").steps.map((s) => s.type)).toEqual([
      "router-decision",
      "permission-requested",
      "permission-resolved",
    ]);
    expect(readStep(dir, "d-1", 1)).toMatchObject({ decision: "fix", state: { round: 3 } });
  });
});

describe("what the mapper does not know", () => {
  it.each([
    ["a new type", { type: "hologram", data: 1 }],
    ["a new system subtype", { type: "system", subtype: "teleported" }],
    ["a name every object has", { type: "constructor" }],
    ["a new content block", { type: "assistant", message: { content: [{ type: "smell" }] } }],
    ["a known type with its fields gone", { type: "assistant" }],
    ["an assistant message with no content", { type: "assistant", message: { content: [] } }],
    ["not even an object", null],
  ])("%s is an `unknown` step that keeps the message", (_, message) => {
    const steps = mapMessage(message);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.type).toBe("unknown");
    expect(steps[0]).toHaveProperty("raw");
  });

  it("a background shell is not a subagent", () => {
    const start = {
      type: "system",
      subtype: "task_started",
      task_id: "t",
      task_type: "local_bash",
    };
    const end = { type: "system", subtype: "task_notification", task_id: "t", status: "completed" };
    expect([start, end].flatMap((m) => mapMessage(m)).map((s) => s.type)).toEqual([
      "session",
      "session",
    ]);
  });
});

describe("identity", () => {
  it("two dispatches of the same agent in parallel never share a step", async () => {
    const [a, b] = [openSteps(dir, "fixer-a"), openSteps(dir, "fixer-b")];
    for (let i = 0; i < 20; i++) {
      a.message(text(`from a ${i}`));
      b.message(text(`from b ${i}`));
    }
    await Promise.all([a.close(), b.close()]);
    for (const [id, other] of [
      ["fixer-a", "from b"],
      ["fixer-b", "from a"],
    ] as const) {
      const { steps } = readSteps(dir, id);
      expect(steps.map((s) => s.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(raw(id)).not.toContain(other);
    }
  });

  it("a restart goes on from the last seq, after a torn line, and closes the tools left open", async () => {
    const first = openSteps(dir, "d-1");
    first.message(STREAM[2]); // text + the start of toolu_bash
    await first.close();
    appendFileSync(join(dir, "steps", "d-1.jsonl"), '{"dispatchId":"d-1","seq":3,"ty');
    expect(readSteps(dir, "d-1").gaps).toEqual([{ afterSeq: 2, count: 1, reason: "corrupt-line" }]);

    const second = openSteps(dir, "d-1");
    second.message(STREAM[4]);
    await second.close();
    const list = readSteps(dir, "d-1", 2);
    expect(list.steps).toMatchObject([
      { seq: 4, type: "tool-end", toolName: "Bash", durationMs: expect.any(Number) },
    ]);
    expect(list.gaps).toEqual([{ afterSeq: 2, count: 1, reason: "corrupt-line" }]);
  });
});

describe("failing writes", () => {
  it("queues, goes on, and writes everything in order when the disk is back", async () => {
    mkdirSync(dir, { recursive: true });
    breakSteps();
    const rec = openSteps(dir, "d-1", { retryMs: 5 });
    for (const t of ["one", "two", "three"]) rec.message(text(t));
    expect(readSteps(dir, "d-1").status).toBe("unreadable");
    rmSync(join(dir, "steps"));
    await vi.waitFor(() => expect(readSteps(dir, "d-1").steps).toHaveLength(3));
    expect(readSteps(dir, "d-1")).toMatchObject({
      gaps: [],
      steps: [
        { seq: 1, summary: "one" },
        { seq: 2, summary: "two" },
        { seq: 3, summary: "three" },
      ],
    });
    expect(await rec.close()).toEqual({ lost: 0 });
  });

  it("a full queue gives up the oldest and marks the place where they were", async () => {
    const rec = openSteps(dir, "d-1", { retryMs: 5, maxQueueChars: 400 });
    rec.message(text("before"));
    rmSync(join(dir, "steps"), { recursive: true });
    breakSteps();
    for (let i = 0; i < 10; i++) rec.message(text(`during ${i}`));
    rmSync(join(dir, "steps"));
    await rec.close();
    const { steps, gaps } = readSteps(dir, "d-1", 1);
    expect(steps[0]?.type).toBe("steps-lost");
    expect(steps.at(-1)?.summary).toBe("during 9");
    const lost = 10 - (steps.length - 1);
    expect(lost).toBeGreaterThan(0);
    expect(gaps).toContainEqual({ afterSeq: 1, count: lost, reason: "steps-lost" });
    const events = readFileSync(join(dir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(
      events.reduce(
        (n, e) => n + (e.type === "steps-lost" && e.dispatchId === "d-1" ? e.count : 0),
        0,
      ),
    ).toBe(lost);
  });

  it("with the whole disk failing, the loss is still readable, and reaches the disk when it can", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(dir, ""); // `.parity` itself: the ledger, its marker and events.jsonl all fail
    const rec = openSteps(dir, "d-1", { retryMs: 2 });
    rec.message(text("one"));
    rec.message(text("two"));
    expect(await rec.close()).toEqual({ lost: 2 });
    expect(err).toHaveBeenCalledOnce();
    expect(readSteps(dir, "d-1").gaps).toEqual([{ afterSeq: 0, count: 2, reason: "steps-lost" }]);

    rmSync(dir);
    await vi.waitFor(() => expect(existsSync(join(dir, "events.jsonl"))).toBe(true), 3000);
    expect(readSteps(dir, "d-1")).toMatchObject({
      status: "ok",
      steps: [{ type: "steps-lost" }],
      gaps: [{ afterSeq: 0, count: 2, reason: "steps-lost" }],
    });
    expect(JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8"))).toMatchObject({
      type: "steps-lost",
      dispatchId: "d-1",
      count: 2,
    });
    await wait(20);
    expect(raw("d-1").trim().split("\n")).toHaveLength(1);
  });

  it("content that cannot be serialized becomes a step that says so", async () => {
    const loop: Record<string, unknown> = { password: "hunter2" };
    loop.self = loop;
    const rec = openSteps(dir, "d-1");
    rec.message({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t", name: "X", input: loop }] },
    });
    await rec.close();
    expect(readStep(dir, "d-1", 1)).toMatchObject({
      type: "tool-start",
      unrecordable: "RangeError",
    });
  });
});

describe("secrets and size", () => {
  const SECRETS = [
    "hunter2 with spaces",
    "sk-abcdefghijklmnop12345",
    "tiny",
    "aHVudGVyMg",
    "s3cr3tpw",
    "482913",
    "flagword",
    "curlword",
    "pairword",
  ];

  it("no secret of a tool input or output reaches the disk", async () => {
    expect(SECRETS).toHaveLength(9);
    const rec = openSteps(dir, "d-1");
    rec.message({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Bash",
            input: {
              command: `curl -H 'Authorization: Basic ${SECRETS[3]}' https://acme:${SECRETS[4]}@example.com -u acme:${SECRETS[7]} && tool --admin-token ${SECRETS[6]}`,
              env: [{ name: "DB_PASSWORD", value: SECRETS[2] }],
              nested: { credentials: { deep: [{ code: Number(SECRETS[5]) }] } },
              max_tokens: 4096,
            },
          },
        ],
      },
    });
    rec.message({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [
              {
                type: "text",
                text: `{"password": "${SECRETS[0]}", "other": 1}\nkey ${SECRETS[1]}\n${JSON.stringify([{ name: "DB_PASSWORD", value: SECRETS[8] }])}`,
              },
            ],
          },
        ],
      },
    });
    rec.message({ type: "hologram", token: SECRETS[2] });
    await rec.close();
    expect(readSteps(dir, "d-1").steps).toHaveLength(3);
    for (const s of SECRETS) expect(raw("d-1")).not.toContain(s);
    // and it is not a ledger of nothing but "[redacted]"
    expect(readStep(dir, "d-1", 1)).toMatchObject({
      toolName: "Bash",
      input: { max_tokens: 4096 },
    });
    expect(raw("d-1")).toContain("example.com");
  });

  it("redacts before it cuts, and says what it cut", async () => {
    const secret = ["sk-abcdefghi", "jklmnop12345"].join(""); // in halves: the secret scan of CI reads this file too
    // The cap falls inside the secret: cutting first would leave a prefix no pattern matches.
    const output = `${"x ".repeat(FIELD_CAP / 2 - 3)}${secret}${" é".repeat(5000)}`;
    const rec = openSteps(dir, "d-1");
    rec.message({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t", content: output }] },
    });
    await rec.close();
    expect(raw("d-1")).not.toContain("sk-");
    const step = readStep(dir, "d-1", 1);
    expect(step?.output).toHaveLength(FIELD_CAP);
    expect(step?.truncated).toEqual({ output: Buffer.byteLength(output) });
    expect(readSteps(dir, "d-1").steps[0]).toMatchObject({ truncated: true });
    expect(readSteps(dir, "d-1").steps[0]?.summary.length).toBeLessThanOrEqual(200);
  });
});

describe("reader", () => {
  it("a missing ledger is missing, not an agent that did nothing", () => {
    expect(readSteps(dir, "d-1")).toEqual({ status: "missing", steps: [], gaps: [], lastSeq: 0 });
    expect(readStep(dir, "d-1", 1)).toBeNull();
  });

  it("reports a corrupt line, a jump in seq and another dispatch's line, each where it is", () => {
    mkdirSync(join(dir, "steps"), { recursive: true });
    const line = (seq: number, dispatchId = "d-1") =>
      JSON.stringify({
        dispatchId,
        seq,
        ts: "",
        type: "text",
        toolUseId: null,
        parentAgent: null,
        text: `${seq}`,
      });
    writeFileSync(
      join(dir, "steps", "d-1.jsonl"),
      `${[line(1), "{oops", line(3), line(6), line(7, "d-2"), line(8)].join("\n")}\n`,
    );
    const all = readSteps(dir, "d-1");
    expect(all.steps.map((s) => s.seq)).toEqual([1, 3, 6, 8]);
    expect(all.gaps).toEqual([
      { afterSeq: 1, count: 1, reason: "corrupt-line" },
      { afterSeq: 3, count: 2, reason: "missing-seq" },
      { afterSeq: 6, count: 1, reason: "corrupt-line" },
    ]);
    const later = readSteps(dir, "d-1", 6);
    expect(later.steps.map((s) => s.seq)).toEqual([8]);
    expect(later.gaps).toHaveLength(1);
  });

  it.each([
    "",
    "..",
    "../events",
    "a/b",
    "a\\b",
    "a.b",
    "/etc/passwd",
    "a\0b",
    "a\n",
    "x".repeat(101),
  ])("refuses the dispatch id %j", (id) => {
    expect(() => openSteps(dir, id)).toThrow("invalid dispatch id");
    expect(() => readSteps(dir, id)).toThrow("invalid dispatch id");
    expect(() => readStep(dir, id, 1)).toThrow("invalid dispatch id");
    expect(existsSync(dir)).toBe(false);
  });

  it("git in the target repo never sees the ledger, even with no ignore rule there", async () => {
    execFileSync("git", ["init", "-q", tmp.path]);
    const rec = openSteps(dir, "d-1");
    rec.message(text("hi"));
    await rec.close();
    writeFileSync(join(dir, "seen.txt"), "");
    expect(readdirSync(join(dir, "steps"))).toContain("d-1.jsonl");
    const status = execFileSync("git", ["-C", tmp.path, "status", "--porcelain", "-uall"], {
      encoding: "utf8",
    });
    expect(status.trim()).toBe("?? .parity/seen.txt");
  });
});

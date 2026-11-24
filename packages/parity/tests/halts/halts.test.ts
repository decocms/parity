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
import { emitEvent } from "../../src/events.ts";
import { runState } from "../../src/hub/data.ts";
import { PROGRESS_EVENTS, isProgress, isStop, openHalts, readEvents, startHalt } from "../../src/halts.ts";
// @ts-expect-error plain .mjs hook modules, no types
import { emit } from "../../../../hooks/lib/state.mjs";
// @ts-expect-error plain .mjs hook modules, no types
import { PROGRESS_EVENTS as HOOK_PROGRESS, isProgress as hookIsProgress, isStop as hookIsStop } from "../../../../hooks/lib/loop.mjs";

const root = resolve(__dirname, "..", "..", "..", "..");
const parityDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-halts-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
  return dir;
};
const ev = (dir: string) => readEvents(join(dir, ".parity"));
const of = (dir: string, type: string) => ev(dir).filter((e) => e.type === type);

describe("usage-limit halt (on-limit + resume-when-ready)", () => {
  it("opens with resetAt from the message and closes with the same haltId when the session resumes", async () => {
    const dir = parityDir();
    const bin = join(dir, "fake-claude.sh");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("CONDUCTOR_")),
    );
    execFileSync("node", [join(root, "hooks", "on-limit.mjs")], {
      input: JSON.stringify({
        session_id: "s1",
        cwd: dir,
        error_type: "rate_limit",
        error_message: `usage limit reached|${resetSec}`,
      }),
      cwd: dir,
      env: {
        ...env,
        PARITY_CLAUDE_BIN: bin,
        PARITY_CONDUCTOR_BIN: bin,
        PARITY_PROBE_INTERVAL_MS: "10",
      },
    });
    const [start] = of(dir, "halt-start");
    expect(start).toMatchObject({
      reason: "usage-limit",
      resetAt: new Date(resetSec * 1000).toISOString(),
    });
    expect(of(dir, "paused")).toHaveLength(1); // the existing event is kept
    expect(JSON.parse(readFileSync(join(dir, ".parity", "paused.json"), "utf8")).haltId).toBe(
      start?.haltId,
    );
    const end = Date.now() + 5000;
    while (!of(dir, "halt-end").length && Date.now() < end)
      await new Promise((r) => setTimeout(r, 25));
    expect(of(dir, "halt-end")[0]).toMatchObject({ haltId: start?.haltId, reason: "usage-limit" });
    expect(typeof of(dir, "halt-end")[0]?.durationMs).toBe("number");
    expect(openHalts(ev(dir))).toEqual([]);
  });

  it("an unparseable reset leaves resetAt out instead of guessing", () => {
    const dir = parityDir();
    // The hook exits without a resumer only when attempts are exhausted; here we just
    // check the start record through a message with no reset.
    const bin = join(dir, "c.sh");
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    chmodSync(bin, 0o755);
    execFileSync("node", [join(root, "hooks", "on-limit.mjs")], {
      input: JSON.stringify({
        session_id: "s1",
        cwd: dir,
        error_type: "rate_limit",
        error_message: "resets 3pm",
      }),
      cwd: dir,
      env: { ...process.env, PARITY_CLAUDE_BIN: bin, PARITY_PROBE_INTERVAL_MS: "600000" },
    });
    const [start] = of(dir, "halt-start");
    expect(start?.reason).toBe("usage-limit");
    expect(start).not.toHaveProperty("resetAt");
    // Stand the long-sleeping resumer down: deleting paused.json is the supported way.
    execFileSync("rm", [join(dir, ".parity", "paused.json")]);
  });
});

describe("waiting-owner halt", () => {
  it.each([
    ["run-parked", { reason: "parked" }],
    ["run-parked", { reason: "hard-stop" }],
    ["loop-stop", { reason: "parked-only" }],
    ["loop-stop", { reason: "fix-round-budget" }],
  ])("%s %j opens it; the next progress event closes it", (type, data) => {
    const dir = parityDir();
    const p = join(dir, ".parity");
    emitEvent(p, type, data);
    expect(openHalts(readEvents(p)).map((h) => h.reason)).toEqual(["waiting-owner"]);
    emitEvent(p, "loop-stop", data); // same reason again: still one
    expect(openHalts(readEvents(p))).toHaveLength(1);
    emitEvent(p, "work", {}); // not progress
    expect(openHalts(readEvents(p))).toHaveLength(1);
    emitEvent(p, "question-answered", { id: "q1" });
    expect(openHalts(readEvents(p))).toEqual([]);
    expect(of(dir, "halt-end")[0]).toMatchObject({ reason: "waiting-owner" });
  });

  it("a stop that is not about the owner opens nothing (blocked, background-work)", () => {
    const dir = parityDir();
    const p = join(dir, ".parity");
    emitEvent(p, "run-parked", { reason: "blocked" });
    emitEvent(p, "loop-stop", { reason: "background-work" });
    expect(of(dir, "halt-start")).toEqual([]);
  });

  it("the hook-side emit does the same (the Stop hook and the lifecycle path)", () => {
    const dir = parityDir();
    const p = join(dir, ".parity");
    emit(p, "loop-stop", { reason: "parked-only" });
    expect(openHalts(readEvents(p)).map((h) => h.reason)).toEqual(["waiting-owner"]);
    emit(p, "commit", {});
    expect(openHalts(readEvents(p))).toEqual([]);
  });

  it("a different reason closes the previous halt first; never two open", () => {
    const dir = parityDir();
    const p = join(dir, ".parity");
    emitEvent(p, "run-parked", { reason: "parked" });
    const id = startHalt(p, "usage-limit");
    expect(startHalt(p, "usage-limit")).toBe(id); // same reason: the open one
    expect(openHalts(readEvents(p)).map((h) => h.reason)).toEqual(["usage-limit"]);
    expect(of(dir, "halt-end")[0]).toMatchObject({
      reason: "waiting-owner",
      detail: "superseded by usage-limit",
    });
  });
});

describe("resume-when-ready closes the halt on every way out", () => {
  it("standing down because the session carried on ends it, with the reason", () => {
    const dir = parityDir();
    const p = join(dir, ".parity");
    const at = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      join(p, "paused.json"),
      JSON.stringify({ at, sessionId: "s", cwd: dir, haltId: "h9" }),
    );
    writeFileSync(
      join(p, "events.jsonl"),
      `${JSON.stringify({ ts: at, type: "halt-start", haltId: "h9", reason: "usage-limit" })}\n${JSON.stringify({ ts: new Date().toISOString(), type: "agent-start" })}\n`,
    );
    execFileSync("node", [join(root, "hooks", "resume-when-ready.mjs"), join(p, "paused.json")], {
      env: { ...process.env, PARITY_PROBE_INTERVAL_MS: "10" },
    });
    expect(of(dir, "halt-end")[0]).toMatchObject({
      haltId: "h9",
      detail: "resume-skipped: session-active",
    });
  });
});

describe("hub runState", () => {
  it("lists open halts in plain words and nothing when none are open", () => {
    const now = Date.parse("2026-11-18T12:00:00Z");
    const e = (ts: string, o: object) => ({ ts, ...o }) as never;
    const open = [
      e("2026-11-18T11:00:00Z", {
        type: "halt-start",
        haltId: "a",
        reason: "usage-limit",
        resetAt: "2026-11-18T13:00:00.000Z",
      }),
    ];
    expect(runState(open, now).halts).toEqual([
      {
        reason: "usage-limit",
        sinceMin: 60,
        sentence: "stopped on the account's usage limit until 2026-11-18T13:00:00.000Z",
        resetAt: "2026-11-18T13:00:00.000Z", // the hub panel prints the reset time
      },
    ]);
    const closed = [
      ...open,
      e("2026-11-18T11:30:00Z", {
        type: "halt-end",
        haltId: "a",
        reason: "usage-limit",
        durationMs: 1800000,
      }),
    ];
    expect(runState(closed, now)).not.toHaveProperty("halts");
  });
});

describe("the two copies agree", () => {
  it("progress events are identical in the CLI and the hooks, and not empty", () => {
    expect(HOOK_PROGRESS.size).toBeGreaterThan(0);
    expect([...PROGRESS_EVENTS].sort()).toEqual([...HOOK_PROGRESS].sort());
  });

  it("a denied or orphaned stop closes a start but is not progress, in both copies", () => {
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ type: "agent-stop", ok: true }, true],
      [{ type: "agent-stop" }, true],
      [{ type: "agent-stop", ok: false, signal: "boom" }, true],
      [{ type: "agent-stop", ok: false, signal: "denied" }, false],
      [{ type: "agent-stop", ok: false, signal: "orphaned" }, false],
      [{ type: "agent-stop", ok: false, signal: "api-error 429", reason: "api-error" }, false],
      [{ type: "agent-stop", ok: false, signal: "no-result", reason: "no-result" }, true],
      [{ type: "agent-orphaned" }, false],
      [{ type: "commit" }, true],
    ];
    expect(cases.length).toBeGreaterThan(0);
    for (const [e, want] of cases) {
      expect(isProgress(e as { type: string }), JSON.stringify(e)).toBe(want);
      expect(hookIsProgress(e), JSON.stringify(e)).toBe(want);
    }
    for (const t of ["agent-stop", "agent-orphaned"]) expect([isStop({ type: t }), hookIsStop({ type: t })]).toEqual([true, true]);
  });

  it("hooks and CLI read the same open halts from one log", () => {
    const dir = parityDir();
    const file = join(dir, ".parity", "events.jsonl");
    expect(existsSync(file)).toBe(false);
    emitEvent(join(dir, ".parity"), "run-parked", { reason: "parked" });
    expect(readFileSync(file, "utf8")).toContain('"halt-start"');
  });
});

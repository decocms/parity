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
import { noProcessWith, waitFor } from "../helpers/wait-for.ts";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "on-limit.mjs");

function migrationDir(phase: string) {
  const dir = mkdtempSync(join(tmpdir(), "parity-limit-"));
  mkdirSync(join(dir, ".parity"), { recursive: true });
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase }));
  return dir;
}

// A stand-in `claude` that records every invocation and succeeds, so the
// detached resumer's probe passes at once and its resume call is observable.
function fakeClaude(dir: string) {
  const bin = join(dir, "fake-claude.sh");
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${join(dir, "calls.log")}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

// The suite may itself run inside Conductor; its CONDUCTOR_* vars must not
// leak into the hook under test.
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("CONDUCTOR_")),
);

function fire(dir: string, extra: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  execFileSync("node", [script], {
    input: JSON.stringify({
      hook_event_name: "StopFailure",
      session_id: "sess-1",
      cwd: dir,
      error_type: "rate_limit",
      error_message: "usage limit reached",
      ...extra,
    }),
    cwd: dir,
    env: {
      ...baseEnv,
      PARITY_CLAUDE_BIN: fakeClaude(dir),
      PARITY_CONDUCTOR_BIN: fakeClaude(dir),
      PARITY_PROBE_INTERVAL_MS: "10",
      ...env,
    },
  });
}

const events = (dir: string) =>
  existsSync(join(dir, ".parity", "events.jsonl"))
    ? readFileSync(join(dir, ".parity", "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        // halt-* pairs are asserted in tests/halts; this file is about pause/resume order.
        .filter((e) => !e.type.startsWith("halt-"))
    : [];

// `resumed` is written before the resumer's release() drops its pid from paused.json: done is
// that event AND the detached resumer has exited (#815).
const resumed = (dir: string) =>
  waitFor(
    () =>
      events(dir).some((e) => e.type === "resumed") &&
      noProcessWith(join(dir, ".parity", "paused.json")),
  );

describe("on-limit StopFailure hook", () => {
  it("pauses, then resumes the same session once the probe passes", async () => {
    const dir = migrationDir("fix");
    fire(dir);
    expect(events(dir)[0]).toMatchObject({ type: "paused", errorType: "rate_limit", attempts: 1 });
    expect(await resumed(dir)).toBe(true);

    const calls = readFileSync(join(dir, "calls.log"), "utf8");
    expect(calls).toContain("-p ok"); // the probe
    expect(calls).toContain("--bg --resume sess-1 --permission-mode acceptEdits /parity:resume");
    // pid released, so the next limit can spawn a fresh resumer
    expect(
      JSON.parse(readFileSync(join(dir, ".parity", "paused.json"), "utf8")).pid,
    ).toBeUndefined();
  });

  it("resumes into the same chat in a Conductor cloud workspace", async () => {
    const dir = migrationDir("fix");
    fire(dir, {}, { CONDUCTOR_SESSION_ID: "chat-1", CONDUCTOR_API_TOKEN: "t" });
    expect(await resumed(dir)).toBe(true);
    expect(events(dir).find((e) => e.type === "resumed").via).toBe("conductor");
    expect(readFileSync(join(dir, "calls.log"), "utf8")).toContain(
      "message create --session chat-1 --message /parity:resume",
    );
  });

  it("skips Conductor in the desktop app, where its API cannot reach the chat", async () => {
    const dir = migrationDir("fix");
    const env = { CONDUCTOR_SESSION_ID: "chat-1", CONDUCTOR_API_KEY: "k", CONDUCTOR_IS_LOCAL: "1" };
    fire(dir, {}, env);
    expect(await resumed(dir)).toBe(true);
    expect(events(dir).find((e) => e.type === "resumed").via).toBe("claude --bg");
    expect(readFileSync(join(dir, "calls.log"), "utf8")).not.toContain("message create");
  });

  it("touches nothing when no migration is active (false-positive fixture)", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-limit-"));
    fire(dir);
    expect(existsSync(join(dir, ".parity"))).toBe(false);
  });

  it("touches nothing when the migration is done", () => {
    const dir = migrationDir("done");
    fire(dir);
    expect(existsSync(join(dir, ".parity", "paused.json"))).toBe(false);
  });

  it("ignores a subagent's failure — only the main session is resumed", () => {
    const dir = migrationDir("fix");
    fire(dir, { agent_type: "porter" });
    expect(existsSync(join(dir, ".parity", "paused.json"))).toBe(false);
  });

  it("does not stack a second resumer while one is waiting", () => {
    const dir = migrationDir("fix");
    const paused = { at: new Date().toISOString(), attempts: 1, pid: process.pid };
    writeFileSync(join(dir, ".parity", "paused.json"), JSON.stringify(paused));
    fire(dir);
    expect(events(dir)).toEqual([]);
  });

  it("gives up out loud after too many pauses in a day", () => {
    const dir = migrationDir("fix");
    const paused = { at: new Date().toISOString(), attempts: 12 };
    writeFileSync(join(dir, ".parity", "paused.json"), JSON.stringify(paused));
    fire(dir);
    const log = events(dir);
    expect(log).toHaveLength(1);
    expect(log[0].type).toBe("resume-gave-up");
  });
});

describe("resume-notice SessionStart hook", () => {
  const notice = resolve(root, "hooks", "resume-notice.mjs");
  const run = (dir: string, env: Record<string, string>) =>
    execFileSync("node", [notice], {
      input: JSON.stringify({ hook_event_name: "SessionStart", cwd: dir }),
      cwd: dir,
      env: { ...baseEnv, ...env },
      encoding: "utf8",
    });

  it("warns in the Conductor desktop app during an active migration", () => {
    expect(run(migrationDir("fix"), { CONDUCTOR_IS_LOCAL: "1" })).toContain("background");
  });

  it("stays silent outside Conductor, in the cloud, or with no active migration", () => {
    expect(run(migrationDir("fix"), {})).toBe("");
    expect(run(migrationDir("fix"), { CONDUCTOR_IS_LOCAL: "0" })).toBe("");
    expect(run(migrationDir("done"), { CONDUCTOR_IS_LOCAL: "1" })).toBe("");
  });
});

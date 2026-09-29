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

function fire(dir: string, extra: Record<string, unknown> = {}) {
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
      ...process.env,
      PARITY_CLAUDE_BIN: fakeClaude(dir),
      PARITY_PROBE_INTERVAL_MS: "10",
      CONDUCTOR_API_KEY: "",
    },
  });
}

const events = (dir: string) =>
  existsSync(join(dir, ".parity", "events.jsonl"))
    ? readFileSync(join(dir, ".parity", "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];

async function waitFor(pred: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return pred();
}

describe("on-limit StopFailure hook", () => {
  it("pauses, then resumes the same session once the probe passes", async () => {
    const dir = migrationDir("fix");
    fire(dir);
    expect(events(dir)[0]).toMatchObject({ type: "paused", errorType: "rate_limit", attempts: 1 });
    expect(await waitFor(() => events(dir).some((e) => e.type === "resumed"))).toBe(true);

    const calls = readFileSync(join(dir, "calls.log"), "utf8");
    expect(calls).toContain("-p ok"); // the probe
    expect(calls).toContain("--bg --resume sess-1 --permission-mode acceptEdits /parity:resume");
    // pid released, so the next limit can spawn a fresh resumer
    expect(
      JSON.parse(readFileSync(join(dir, ".parity", "paused.json"), "utf8")).pid,
    ).toBeUndefined();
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

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { lineWritten, noProcessWith, waitFor } from "../helpers/wait-for.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "on-limit.mjs");
const pool = await import(resolve(root, "hooks", "lib", "token-pool.mjs"));

// Recognisable, so a leak is greppable. Never a real credential.
const T = {
  primary: "sk-ant-oat01-TESTTOKEN-primary-0000000000000000",
  secondary: "sk-ant-oat01-TESTTOKEN-secondary-111111111111111",
};
const HOUR = 3_600_000;

function tokenDir(tokens: Record<string, string> = T, active = "primary") {
  const dir = mkdtempSync(join(tmpdir(), "parity-pool-"));
  for (const [label, value] of Object.entries(tokens)) {
    writeFileSync(join(dir, label), value, { mode: 0o600 });
  }
  if (active in tokens) symlinkSync(active, join(dir, "active"));
  return dir;
}

function migrationDir() {
  const dir = mkdtempSync(join(tmpdir(), "parity-fo-"));
  mkdirSync(join(dir, ".parity"), { recursive: true });
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
  return dir;
}

// Spy `claude`: argv to calls.log, the token it was started with to env.log.
// env.log is the spy's own output, not the hook's, so the leak scan skips it.
function fakeClaude(dir: string) {
  const bin = join(dir, "fake-claude.sh");
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$*" >> "${join(dir, "calls.log")}"\necho "$CLAUDE_CODE_OAUTH_TOKEN" >> "${join(dir, "env.log")}"\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !k.startsWith("CONDUCTOR_") && k !== "CLAUDE_CODE_OAUTH_TOKEN",
  ),
);

function fire(dir: string, env: Record<string, string>, extra: Record<string, unknown> = {}) {
  const r = spawnSync("node", [script], {
    input: JSON.stringify({
      hook_event_name: "StopFailure",
      session_id: "sess-1",
      cwd: dir,
      error: "rate_limit",
      last_assistant_message: "API Error: Rate limit reached",
      ...extra,
    }),
    cwd: dir,
    encoding: "utf8",
    env: {
      ...baseEnv,
      PARITY_CLAUDE_BIN: fakeClaude(dir),
      PARITY_CONDUCTOR_BIN: join(dir, "fake-claude.sh"),
      PARITY_PROBE_INTERVAL_MS: "10",
      ...env,
    },
  });
  return `${r.stdout}${r.stderr}`;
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

// Done = `resumed` is written AND the detached resumer has exited. `resumed` alone is not the end:
// release() still rewrites paused.json after it (a readdir then lists a `.tmp` that is renamed away
// before it can be read), and closes the halt.
const done = (dir: string) =>
  waitFor(
    () =>
      events(dir).some((e) => e.type === "resumed") &&
      noProcessWith(join(dir, ".parity", "paused.json")),
  );
const lines = (f: string) => readFileSync(f, "utf8").trim().split("\n");

describe("token-pool: pure decisions", () => {
  const labels = ["alpha", "beta", "gamma"];
  const now = 1_000_000_000_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const none = { limited: {}, switches: [] as string[] };

  it("takes the next label in name order after the current one", () => {
    const limits = { ...none, limited: { alpha: iso(now + HOUR) } };
    expect(pool.decide({ labels, limits, current: "alpha", now })).toEqual({
      to: "beta",
      switched: true,
    });
    expect(pool.decide({ labels, limits: none, current: "gamma", now })).toEqual({
      to: "alpha",
      switched: true,
    });
  });

  it("skips limited labels, and waits for the earliest reset when all are limited", () => {
    const limited = {
      alpha: iso(now + 3 * HOUR),
      beta: iso(now + HOUR),
      gamma: iso(now + 2 * HOUR),
    };
    const d = pool.decide({ labels, limits: { ...none, limited }, current: "alpha", now });
    expect(d).toEqual({ wait: now + HOUR });
    const partial = { ...none, limited: { alpha: limited.alpha, beta: limited.beta } };
    expect(pool.decide({ labels, limits: partial, current: "alpha", now }).to).toBe("gamma");
  });

  it("makes a label selectable again once its reset time has passed", () => {
    const limited = { alpha: iso(now - 1), beta: iso(now + HOUR) };
    const d = pool.decide({
      labels: ["alpha", "beta"],
      limits: { ...none, limited },
      current: "beta",
      now,
    });
    expect(d).toEqual({ to: "alpha", switched: true });
    // the current label comes back last, not never
    const own = { ...none, limited: { alpha: iso(now + HOUR), beta: iso(now - 1) } };
    expect(pool.decide({ labels: ["alpha", "beta"], limits: own, current: "beta", now })).toEqual({
      to: "beta",
      switched: false,
    });
  });

  it("caps switches at one per label per hour, then waits for the oldest to age out", () => {
    const switches = [iso(now - 50 * 60_000), iso(now - 10 * 60_000), iso(now - 5 * 60_000)];
    const d = pool.decide({ labels, limits: { ...none, switches }, current: "alpha", now });
    expect(d).toEqual({ wait: now - 50 * 60_000 + HOUR });
    const old = [iso(now - 2 * HOUR), iso(now - 3 * HOUR), iso(now - 4 * HOUR)];
    expect(
      pool.decide({ labels, limits: { ...none, switches: old }, current: "alpha", now }).to,
    ).toBe("beta");
  });

  it("parses only unambiguous reset times", () => {
    const at = Math.floor((now + HOUR) / 1000);
    expect(pool.parseResetMs(`Claude AI usage limit reached|${at}`, now)).toBe(at * 1000);
    expect(pool.parseResetMs(`resets ${iso(now + HOUR)}`, now)).toBe(now + HOUR);
    expect(pool.parseResetMs("resets 3pm (America/Sao_Paulo)", now)).toBeNull();
    expect(pool.parseResetMs(`limit|${Math.floor((now - HOUR) / 1000)}`, now)).toBeNull(); // past
    expect(pool.parseResetMs(undefined, now)).toBeNull();
  });
});

describe("token-pool: the directory", () => {
  it("ignores files that are not tokens", () => {
    const dir = tokenDir();
    writeFileSync(join(dir, ".limits.json"), "{}");
    writeFileSync(join(dir, ".hidden"), T.primary);
    writeFileSync(join(dir, "empty"), "");
    writeFileSync(join(dir, "README"), "these are my tokens, do not share them\n");
    writeFileSync(join(dir, "short"), "abc");
    mkdirSync(join(dir, "subdir"));
    symlinkSync("secondary", join(dir, "alias"));
    expect(pool.listLabels(dir)).toEqual(["primary", "secondary"]);
  });

  it("is not a pool with fewer than two tokens, no dir, or a missing dir", () => {
    expect(pool.poolLabels(tokenDir({ primary: T.primary }))).toEqual([]);
    expect(pool.poolLabels(null)).toEqual([]);
    expect(pool.poolLabels("/nonexistent/parity-pool")).toEqual([]);
  });

  it("repoints `active` atomically and leaves no temp file", () => {
    const dir = tokenDir();
    pool.repoint(dir, "secondary");
    expect(readlinkSync(join(dir, "active"))).toBe("secondary");
    pool.repoint(dir, "primary");
    expect(readlinkSync(join(dir, "active"))).toBe("primary");
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("identifies the running label by env token first, then by the symlink", () => {
    const dir = tokenDir();
    const labels = pool.listLabels(dir);
    expect(pool.currentLabel(dir, labels, T.secondary)).toBe("secondary");
    expect(pool.currentLabel(dir, labels, undefined)).toBe("primary");
    expect(pool.currentLabel(dir, labels, "sk-ant-oat01-unknown-token-xxxxxxxxxx")).toBeNull();
  });
});

describe("token-pool: circuit breaker", () => {
  const now = 1_000_000_000_000;
  const MIN = 60_000;

  it("steps the cooldown 1m -> 5m -> 30m, and starts over after a quiet hour", () => {
    const dir = tokenDir();
    expect(pool.tripAccount(dir, "primary", now)).toBe(now + MIN);
    expect(pool.tripAccount(dir, "primary", now + 2 * MIN)).toBe(now + 7 * MIN);
    expect(pool.tripAccount(dir, "primary", now + 8 * MIN)).toBe(now + 38 * MIN);
    expect(pool.tripAccount(dir, "primary", now + 40 * MIN)).toBe(now + 70 * MIN); // last rung repeats
    expect(pool.tripAccount(dir, "primary", now + 200 * MIN)).toBe(now + 201 * MIN);
  });

  it("one session's hard failure makes the next session skip that account", () => {
    const dir = tokenDir();
    pool.tripAccount(dir, "primary", now);
    // a different session: nothing shared but the pool directory
    const d = pool.decide({
      labels: pool.listLabels(dir),
      limits: pool.readLimits(dir),
      current: "primary",
      now: now + 1,
    });
    expect(d).toEqual({ to: "secondary", switched: true });
  });

  it("never shortens a longer usage-limit block, and keeps it across later writes", () => {
    const dir = tokenDir();
    pool.markLimited(dir, "primary", now + 5 * HOUR);
    pool.tripAccount(dir, "primary", now);
    pool.recordSwitch(dir, now);
    const l = pool.readLimits(dir);
    expect(Date.parse(l.limited.primary)).toBe(now + 5 * HOUR);
    expect(l.trips.primary.n).toBe(1);
  });
});

describe("on-limit with a token pool", () => {
  it("a hard account failure trips the account and switches to the other one", async () => {
    const dir = migrationDir();
    const tokens = tokenDir();
    fire(
      dir,
      { PARITY_CLAUDE_TOKEN_DIR: tokens, CLAUDE_CODE_OAUTH_TOKEN: T.primary },
      { error: "billing_error", last_assistant_message: "Credit balance is too low" },
    );
    expect(await done(dir)).toBe(true);
    expect(events(dir).find((e) => e.type === "token-switched")).toMatchObject({
      from: "primary",
      to: "secondary",
    });
    expect(pool.readLimits(tokens).trips.primary.n).toBe(1);
  });

  it("a hard account failure with no pool does not start a resumer that cannot help", () => {
    const dir = migrationDir();
    fire(dir, { CLAUDE_CODE_OAUTH_TOKEN: T.primary }, { error: "authentication_failed" });
    expect(events(dir)).toEqual([]);
    expect(existsSync(join(dir, ".parity", "paused.json"))).toBe(false);
  });

  it("switches to the other label and resumes with its token in the child env only", async () => {
    const dir = migrationDir();
    const tokens = tokenDir();
    fire(dir, { PARITY_CLAUDE_TOKEN_DIR: tokens, CLAUDE_CODE_OAUTH_TOKEN: T.primary });
    expect(await done(dir)).toBe(true);

    const sw = events(dir).find((e) => e.type === "token-switched");
    expect(sw).toMatchObject({ from: "primary", to: "secondary" });
    expect(Date.parse(sw.limitedUntil)).toBeGreaterThan(Date.now());
    expect(readlinkSync(join(tokens, "active"))).toBe("secondary");

    // The spy is detached from the resumer and writes calls.log, then env.log.
    expect(await waitFor(() => lineWritten(join(dir, "env.log")))).toBe(true);
    // the resumed process got the secondary token, from the file, via env
    expect(lines(join(dir, "env.log")).at(-1)).toBe(T.secondary);
    const calls = readFileSync(join(dir, "calls.log"), "utf8");
    expect(calls).toContain("--resume sess-1");
    expect(calls).toContain("/parity:resume");
    expect(calls).not.toContain("sk-ant");

    const limits = JSON.parse(readFileSync(join(tokens, ".limits.json"), "utf8"));
    expect(Object.keys(limits.limited)).toEqual(["primary"]);
    expect(statSync(join(tokens, ".limits.json")).mode & 0o777).toBe(0o600);
  });

  it("waits for the earliest reset when every label is limited", async () => {
    const dir = migrationDir();
    const tokens = tokenDir();
    const resetAt = Date.now() + 700;
    writeFileSync(
      join(tokens, ".limits.json"),
      JSON.stringify({ limited: { secondary: new Date(resetAt).toISOString() }, switches: [] }),
      { mode: 0o600 },
    );
    fire(dir, { PARITY_CLAUDE_TOKEN_DIR: tokens, CLAUDE_CODE_OAUTH_TOKEN: T.primary });
    expect(await done(dir)).toBe(true);
    const sw = events(dir).find((e) => e.type === "token-switched");
    expect(sw.to).toBe("secondary");
    // The invariant, independent of how slow the machine is: a label is never
    // chosen before its reset time. An earlier version asserted "no switch
    // 300ms after fire()", but fire() is a blocking spawn that can itself
    // outlast resetAt on a loaded runner, at which point switching is correct.
    expect(Date.parse(sw.ts)).toBeGreaterThanOrEqual(resetAt);
  });

  it("does not treat an outage as an account limit", async () => {
    const dir = migrationDir();
    const tokens = tokenDir();
    fire(
      dir,
      { PARITY_CLAUDE_TOKEN_DIR: tokens, CLAUDE_CODE_OAUTH_TOKEN: T.primary },
      { error: "server_error" },
    );
    expect(await done(dir)).toBe(true);
    expect(events(dir).some((e) => e.type === "token-switched")).toBe(false);
    expect(existsSync(join(tokens, ".limits.json"))).toBe(false);
    expect(readlinkSync(join(tokens, "active"))).toBe("primary");
  });

  // One test per case: three hook + resumer round trips in one test shared one timeout, and on a
  // loaded machine their sum ran past it (#815).
  it.each([
    ["unset", {}],
    ["one token", { PARITY_CLAUDE_TOKEN_DIR: tokenDir({ primary: T.primary }) }],
    ["missing dir", { PARITY_CLAUDE_TOKEN_DIR: "/nonexistent/parity-pool" }],
  ] as [string, Record<string, string>][])(
    "does nothing different without a usable pool: %s",
    async (_, env) => {
      const dir = migrationDir();
      fire(dir, { ...env, CLAUDE_CODE_OAUTH_TOKEN: T.primary });
      expect(await done(dir)).toBe(true);
      expect(events(dir).map((e) => e.type)).toEqual(["paused", "resumed"]);
      expect(readFileSync(join(dir, "calls.log"), "utf8")).toContain(
        "--bg --resume sess-1 --permission-mode acceptEdits /parity:resume",
      );
      expect(existsSync(join(dir, ".parity", "resume.log"))).toBe(false);
      expect(
        JSON.parse(readFileSync(join(dir, ".parity", "paused.json"), "utf8")).tokenLabel,
      ).toBeUndefined();
    },
  );

  it("records `paused` before the resumer can emit, and leaves no pid behind", async () => {
    const dir = migrationDir();
    // Preload that stalls the hook for 600ms right after it spawns the resumer
    // (the resumer, probing every 10ms, finishes well inside that). Only the
    // code before the spawn can then be ordered ahead of the resumer's events:
    // this is the interleaving a loaded CI box produces by chance.
    const stall = join(dir, "stall.cjs");
    writeFileSync(
      stall,
      `const cp = require("node:child_process");
const real = cp.spawn;
cp.spawn = (...a) => { const c = real(...a); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600); return c; };
require("node:module").syncBuiltinESMExports();`,
    );
    fire(dir, { NODE_OPTIONS: `--require ${stall}` });
    expect(await done(dir)).toBe(true);
    expect(events(dir).map((e) => e.type)).toEqual(["paused", "resumed"]);
    // the hook's late write must not re-add the pid the resumer already released. Both processes
    // have exited (fire() is blocking, done() waits for the resumer), so this is the final file,
    // read once: polling for the pid to go away would wait out exactly the bug it checks for.
    const paused = JSON.parse(readFileSync(join(dir, ".parity", "paused.json"), "utf8"));
    expect(paused.pid).toBeUndefined();
  });

  it("leaves the Conductor cloud path alone even with a pool", async () => {
    const dir = migrationDir();
    const tokens = tokenDir();
    fire(dir, {
      PARITY_CLAUDE_TOKEN_DIR: tokens,
      CLAUDE_CODE_OAUTH_TOKEN: T.primary,
      CONDUCTOR_SESSION_ID: "chat-1",
      CONDUCTOR_API_TOKEN: "t",
    });
    expect(await done(dir)).toBe(true);
    expect(events(dir).find((e) => e.type === "resumed").via).toBe("conductor");
    expect(existsSync(join(tokens, ".limits.json"))).toBe(false);
  });

  it("never writes or prints a token value (no-leak)", async () => {
    const dir = migrationDir();
    const tokens = tokenDir();
    const out = fire(dir, { PARITY_CLAUDE_TOKEN_DIR: tokens, CLAUDE_CODE_OAUTH_TOKEN: T.primary });
    expect(await done(dir)).toBe(true);
    // the detached child may still be starting when `resumed` is emitted
    expect(await waitFor(() => lineWritten(join(dir, "calls.log")))).toBe(true);
    const files = [
      ...readdirSync(join(dir, ".parity")).map((n) => join(dir, ".parity", n)),
      join(tokens, ".limits.json"),
      join(dir, "calls.log"), // argv of every spawned claude
    ];
    expect(files.length).toBeGreaterThan(3); // migration, events, paused, limits, calls...
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const t of Object.values(T)) expect(text, f).not.toContain(t);
    }
    for (const t of Object.values(T)) expect(out).not.toContain(t);
    // the token files themselves are untouched
    expect(readFileSync(join(tokens, "primary"), "utf8")).toBe(T.primary);
    expect(readFileSync(join(tokens, "secondary"), "utf8")).toBe(T.secondary);
  });
});

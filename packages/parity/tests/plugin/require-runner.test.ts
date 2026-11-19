import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "require-runner.mjs");

// Run the hook with a given stdin payload + cwd; return {stdout, denied}.
function runHook(input: Record<string, unknown>, cwd = root) {
  const stdout = execFileSync("node", [script], {
    input: JSON.stringify(input),
    cwd,
    encoding: "utf8",
  });
  const denied = stdout.includes('"permissionDecision":"deny"');
  return { stdout, denied };
}

function migrationDir(phase: string) {
  const dir = mkdtempSync(join(tmpdir(), "parity-hook-"));
  mkdirSync(join(dir, ".parity"), { recursive: true });
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase }));
  return dir;
}

describe("require-runner PreToolUse hook", () => {
  const bash = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "gh pr list" } };

  it("allows bash inside a subagent (agent_type present)", () => {
    const dir = migrationDir("fix"); // active migration, but we're a subagent
    expect(runHook({ ...bash, agent_type: "runner", cwd: dir }, dir).denied).toBe(false);
  });

  it("allows main-thread bash when no migration is active", () => {
    // root has no .parity/migration.json
    expect(runHook({ ...bash, cwd: root }, root).denied).toBe(false);
  });

  it("allows main-thread bash when the migration is done", () => {
    const dir = migrationDir("done");
    expect(runHook({ ...bash, cwd: dir }, dir).denied).toBe(false);
  });

  it("denies main-thread bash during an active migration", () => {
    const dir = migrationDir("fix");
    const { denied, stdout } = runHook({ ...bash, cwd: dir }, dir);
    expect(denied).toBe(true);
    expect(stdout).toContain("runner");
  });

  it("fails open on unparseable stdin", () => {
    const out = execFileSync("node", [script], { input: "not json", cwd: root, encoding: "utf8" });
    expect(out.includes('"deny"')).toBe(false);
  });
});

describe("require-runner guardrails (any thread, active migration)", () => {
  // A workspace checkout (`.git` dir) holding the migration, a worktree nested
  // inside it (`.git` file, as `git worktree add` and Claude Code leave it)
  // and a tracked-looking file for the restore case.
  function workspace(phase = "fix") {
    const dir = migrationDir(phase);
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "wt"));
    writeFileSync(join(dir, "wt", ".git"), "gitdir: ../.git/worktrees/wt\n");
    writeFileSync(join(dir, "README.md"), "x");
    return dir;
  }
  const sub = (command: string, cwd: string) =>
    runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        agent_type: "runner",
        cwd,
        tool_input: { command },
      },
      cwd,
    );

  it("denies deploys and live syncs from a subagent", () => {
    const dir = workspace();
    for (const cmd of [
      "wrangler deploy",
      "bunx wrangler deploy --env production",
      "npx wrangler@3 versions deploy",
      "cd app && CI=1 npx wrangler deploy",
      "bun run sync:kv --set-live",
      "npm run sync:kv -- --set-live",
      "yarn deploy",
      "bun run deploy:prod",
      "nohup wrangler deploy > deploy.log 2>&1 &",
    ]) {
      const { denied, stdout } = sub(cmd, dir);
      expect(denied, cmd).toBe(true);
      expect(stdout).toContain("deployer");
    }
  });

  it("allows commands that only mention or dry-run a deploy (false-positive fixture)", () => {
    const dir = workspace();
    for (const cmd of [
      "wrangler deploy --dry-run --outdir dist",
      "grep -rn wrangler .",
      'grep -n "wrangler deploy" wrangler.jsonc',
      "cat wrangler.jsonc | grep deploy",
      "wrangler whoami",
      "git commit -m 'chore: remove deploy workflow, never wrangler deploy'",
      "bun run build && bun run check",
      "gh run list --workflow deploy.yml",
      "mkdir -p .parity/jobs; nohup bun run import > .parity/jobs/import.log 2>&1 & echo $!",
    ]) {
      expect(sub(cmd, dir).denied, cmd).toBe(false);
    }
  });

  it("denies branch moves in the orchestrator's workspace", () => {
    const dir = workspace();
    for (const cmd of [
      "git checkout parity-fix/12-header",
      "git checkout -b parity-fix/12-header",
      "git switch main",
      "gh pr checkout 42",
      "git branch -m old-name",
      `git -C ${dir} checkout abc1234`,
      "cd wt && git checkout x && cd .. && git checkout y",
    ]) {
      expect(sub(cmd, dir).denied, cmd).toBe(true);
    }
  });

  it("allows branch work in a worktree and file restores in the workspace (false-positive fixture)", () => {
    const dir = workspace();
    const wt = join(dir, "wt");
    for (const [cmd, cwd] of <[string, string][]>[
      ["git checkout -b parity-fix/12-header", wt],
      ["gh pr checkout 42", wt],
      ["git -C wt switch main", dir],
      ["cd wt && git checkout main", dir],
      ["git checkout -- README.md", dir],
      ["git checkout README.md", dir],
      ["git checkout main -- README.md", dir],
      ["git worktree add .parity/wt/12 -b parity-fix/12 origin/main", dir],
      ["git status && git log --oneline -5 && git pull --ff-only", dir],
      ["git branch --show-current", dir],
    ]) {
      expect(sub(cmd, cwd).denied, cmd).toBe(false);
    }
  });

  it("denies killing processes found by name or port (shared dev server)", () => {
    const dir = workspace();
    for (const cmd of [
      "pkill -f vite",
      "killall node",
      "kill -9 $(lsof -ti :3000)",
      "kill $(pgrep -f 'wrangler dev')",
      "lsof -ti :5173 | xargs kill",
      "fuser -k 3000/tcp",
    ]) {
      expect(sub(cmd, dir).denied, cmd).toBe(true);
    }
  });

  it("allows killing a pid the agent started itself (false-positive fixture)", () => {
    const dir = workspace();
    for (const cmd of [
      "kill 12345",
      "kill -TERM $DEV_PID",
      "kill $(cat .parity/jobs/dev.pid)",
      "kill -0 4242; tail -5 .parity/jobs/import.log",
      "lsof -ti :3000",
      "grep -rn pkill agents",
    ]) {
      expect(sub(cmd, dir).denied, cmd).toBe(false);
    }
  });

  it("stays out of the way when no migration is active or it is done", () => {
    expect(sub("wrangler deploy", root).denied).toBe(false);
    expect(sub("git switch main", workspace("done")).denied).toBe(false);
  });
});

describe("require-runner: nothing may block the shell forever", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-hook-"));
  mkdirSync(join(dir, ".parity"), { recursive: true });
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
  const run = (command: string) =>
    runHook({ hook_event_name: "PreToolUse", tool_name: "Bash", agent_type: "runner", cwd: dir, tool_input: { command } }, dir);

  it("denies a foreground server and an unbounded readiness loop", () => {
    const bad = [
      "bunx vite preview",
      "cd app && bunx vite preview --port 4810",
      "bun run dev",
      "npm run preview",
      "pnpm dev",
      "wrangler dev",
      "bunx vite preview | tee log",
      "python3 -m http.server 8000",
      "until [ $(curl -s -o /dev/null -w '%{http_code}' http://localhost:4810/) = \"200\" ]; do sleep 2; done",
      "while ! nc -z localhost 4810; do sleep 1; done",
      "until [ -n \"$(grep -c . /tmp/task.out)\" ] && [ $(grep -cE '^(prod|v7|cand)' /tmp/task.out) -eq 0 ]; do sleep 5; done",
      "bash -c 'until [ -s /tmp/out ]; do sleep 2; done'",
      "sh -c \"while [ ! -f /tmp/done ]; do sleep 1; done\"",
      "echo start && until test -f /tmp/x; do sleep 1; done",
      "while true; do sleep 60; done",
      "sleep infinity",
      "tail -f .parity/jobs/p.log",
      "tail -F app.log",
      "bash -c 'tail -f app.log'",
      "wait $!",
      "bash -c 'sleep 1 & wait $!'",
      "curl --connect-timeout 5 http://x/ && until [ -s /tmp/out ]; do sleep 2; done",
      "echo timeout 5; until [ -s /tmp/out ]; do sleep 2; done",
      "timeout 5 true; until [ -s /tmp/out ]; do sleep 2; done",
      "timeout abc bash -c 'until [ -s /tmp/out ]; do sleep 2; done'",
    ];
    expect(bad.length).toBeGreaterThan(5);
    for (const cmd of bad) {
      const { denied, stdout } = run(cmd);
      expect(denied, cmd).toBe(true);
      expect(stdout, cmd).toMatch(/detached|Bound it|no bound/);
    }
  });

  it("an unbounded wait gets its specific message, without the guardrail's kill/deploy suffix", () => {
    const { stdout } = run("until [ -s /tmp/out ]; do sleep 2; done");
    expect(stdout).toMatch(/Bound it/);
    expect(stdout).not.toMatch(/Kill only a pid|deco control/);
  });

  it("allows builds, detached servers and bounded waits (false-positive fixture)", () => {
    for (const cmd of [
      "bunx vite build",
      "bun run build",
      "timeout 60 bunx vite preview",
      "nohup bunx vite preview > .parity/jobs/p.log 2>&1 & echo $! > .parity/jobs/p.pid",
      "setsid bun run dev > dev.log 2>&1 &",
      "tmux new -d -s preview 'bunx vite preview'",
      "timeout 60 bash -c 'until curl -sf http://localhost:4810/; do sleep 2; done'",
      "while read l; do echo $l; done < list.txt",
      "i=0; while [ $i -lt 5 ]; do i=$((i+1)); done",
      "grep -rn 'vite preview' docs",
      "timeout 120 bash -c 'until [ -s /tmp/out ]; do sleep 2; done'",
      "for i in $(seq 60); do [ -s /tmp/out ] && break; sleep 2; done",
      "while IFS= read -r l; do echo \"$l\"; done < list.txt",
      "git log --format=%H | while read sha; do echo $sha; done",
      "i=0; until [ -s /tmp/out ] || [ $i -ge 30 ]; do i=$((i+1)); sleep 2; done",
      "for f in a b; do echo $f; done",
      "timeout 30 tail -f app.log",
      "tail -f app.log &",
      "tail -n 50 app.log",
      "sleep 5",
      "echo \"wait for it\"",
      "git commit -m 'until we wait, tail -f is fine'",
    ])
      expect(run(cmd).denied, cmd).toBe(false);
  });
});

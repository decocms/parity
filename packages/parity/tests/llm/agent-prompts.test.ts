import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { remoteWorkerPrompt, workerPrompt } from "../../src/commands/workers.ts";
import { type BundleInputs, assembleSectionDiffBundle } from "../../src/diff/section-bundle.ts";
import { chatSystemPrompt } from "../../src/hub/general-chat.ts";
import { buildMigrationPrompt } from "../../src/migrate/prompt.ts";
import { SOURCE_KINDS, getSource } from "../../src/migrate/sources/index.ts";
import { getTargetPlaybook, listTargets } from "../../src/migrate/targets/index.ts";
import { buildLlmPrompt } from "../../src/report/prompt-builder.ts";
import { buildVisualPrompt } from "../../src/report/visual-prompt-builder.ts";
import { saveSettings } from "../../src/server/cockpit-settings.ts";
import { type Task, retryTask, sizesMarkdown, taskPrompt } from "../../src/server/cockpit-tasks.ts";
import type { MigrationBundle } from "../../src/types/migrate.ts";
import { makeIssue, makeRun } from "../helpers/make-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * The final text of every prompt written for an agent (#916), hashed from the code at v0.36.0, when
 * the instructions still lived in it. One case per branch. Changing a prompt means changing its
 * hash here, on purpose. The `issues` and `visual: differences` hashes changed in slice (c): their
 * stack hints moved to `skills/<name>/<stack>.md`, sent only to a run that recorded that stack. The `chat` hashes
 * changed when the hub chat stopped sending questions to an orchestrator that a run the hub drives does not have.
 */
const SENT: Record<string, string> = {
  "migration: bare": "baf08896e555f5c4",
  "migration: every block": "3b063a69cf08e7a1",
  "issues: none": "531fd6f9664e91af",
  "issues: listed": "8651524c6d5024e9",
  "visual: not run": "dac012eeec70279a",
  "visual: identical": "e9211f5d7d844b19",
  "visual: differences": "6941ad68c7e1b44c",
  "section: minimal": "f57355bbf5173c5f",
  "section: everything": "13cf41ca62e4019a",
  "worker: local": "867070aee89c5331",
  "worker: remote": "67ecb04301055904",
  "chat: no migration": "8f9387600d1195b6",
  "chat: migrations": "3a8ed32a7544021a",
  "task: measured, own worktree, release flow": "feb3a6170dfeb384",
  "task: nothing measured, nothing found": "aeadff352974aeb6",
  "task: sizes, both sides": "f4d5a2bb0fc7f458",
  "task: sizes, one side": "f2df4157dc06d8d8",
  "retry: new worktree, old commits, note": "2700987aac6441b8",
  "retry: new worktree, no commits": "cb62e7a2c31e7034",
  "retry: same worktree": "33938b361801384b",
  "playbook: source deco-fresh": "8eabf1090637da1d",
  "playbook: source deco-tanstack": "d6197db5cd086114",
  "playbook: source vtex-io": "4d1c4fc145ff9435",
  "playbook: source wake": "ea6feef8d3d97a8e",
  "playbook: source figma": "29ea78e515acc188",
  "playbook: source live-only": "f65cda1ca3bfd923",
  "playbook: target faststore-v4": "f0148992e5405a61",
  "playbook: target faststore-deco-file": "025a6447f0442659",
  "playbook: target tanstack-deco": "ece668bfd7e388b0",
};

// Page-derived text that looks like a slot and like a `String.replace` pattern: it must arrive as is.
const HOSTILE = ".a[title='{{dir}} {{request}} $& $1']";

const tmp = makeTmpDir();
const repo = join(tmp.path, "repo");
const planDir = join(repo, ".parity");
const saved = { ...process.env };
const git = (...a: string[]) =>
  execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

beforeAll(() => {
  mkdirSync(planDir, { recursive: true });
  // No `gh` account and no `claude`: neither the machine's logins nor a real run is part of a prompt.
  script(join(tmp.path, "gh"), "exit 1");
  script(join(tmp.path, "claude"), "exec sleep 60");
  process.env.PATH = `${tmp.path}:${process.env.PATH}`;
  process.env.PARITY_CLAUDE_BIN = join(tmp.path, "claude");
  process.env.PARITY_HOME = join(tmp.path, "home");
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", repo); // the retry fetches before it cuts a worktree
  git(
    "-c",
    "user.email=a@example.com",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "a",
  );
});
afterAll(() => {
  process.env = saved;
  tmp.cleanup();
});

const bundle = (over: object = {}) =>
  ({
    url: "https://store-a.example.com",
    platform: "vtex",
    timestamp: "2026-01-01",
    viewport: "mobile",
    pages: [],
    components: [],
    ...over,
  }) as unknown as MigrationBundle;

const page = (over: object = {}) => ({
  pageKey: "/::mobile",
  pagePath: "/",
  pageLabel: "Home · mobile",
  viewport: "mobile",
  prodUrl: "https://prod/",
  candUrl: "https://cand/",
  prodScreenshotPath: "/tmp/run/p.png",
  candScreenshotPath: "/tmp/run/c.png",
  heatmapPath: "/tmp/run/d.png",
  pctDiff: 0.04,
  verdict: "diffs",
  prodSections: [],
  candSections: [],
  sectionsOnlyInProd: ["Hero"],
  sectionsOnlyInCand: ["Extra"],
  differences: [{ type: "color", region: "hero", severity: "high", description: HOSTILE }],
  llmCalled: true,
  ...over,
});
const visual = (results: object[]) =>
  makeRun({
    visualDiff: {
      pagesChecked: 2,
      pagesWithDiffs: 1,
      pagesPassed: 1,
      pagesFailed: 0,
      llmCallsUsed: 0,
      parityOk: false,
      pagesFromCache: 0,
      results,
    } as never,
  });

const section = (over: Partial<BundleInputs>) => {
  const { markdownPath } = assembleSectionDiffBundle({
    selector: "header",
    viewport: "mobile",
    prodUrl: "https://prod.example.com/",
    candUrl: "https://cand.example.com/",
    outDir: tmp.path,
    filePrefix: "s",
    ...over,
  });
  return readFileSync(markdownPath, "utf8");
};

const snap = (width: number, gap: string) => ({
  selector: ".x",
  url: "https://example.com/",
  viewport: { width: 412, height: 839, dpr: 2, scale: 1 },
  scrollY: 0,
  rect: { x: 0, y: 10, width, height: 40 },
  styles: { gap, display: "flex" },
  children: [{ tag: "li", x: 0, y: 0, width: width / 2, height: 40 }],
  childCount: 1,
  text: "a",
  html: "<ul></ul>",
});
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  createdAt: "2026-01-01T00:00:00Z",
  sessionId: "s-1",
  page: "/p",
  side: "cand",
  text: `fix {{dir}} $& "gap"`,
  device: "mobile",
  selector: HOSTILE,
  counterpart: HOSTILE,
  matchedBy: "text",
  prodUrl: "https://prod.example.com",
  candUrl: "https://cand.example.com",
  context: { prod: snap(400, "8px"), cand: snap(380, "4px") },
  shots: { prod: "/shots/p.png", cand: "/shots/c.png" },
  ...over,
});
const taskDir = (id: string) => join(planDir, "tasks", id);
const full = {
  githubUser: "nobody",
  prBase: "develop",
  cutFrom: "main",
  mergeMethod: "squash",
  releaseBase: undefined,
};

/** Runs the real retry: the continuation prompt is only written on the way to a launch. */
const retry = (t: Task, stream: object[], note?: string) => {
  saveSettings(planDir, full as never);
  mkdirSync(taskDir(t.id), { recursive: true });
  writeFileSync(join(taskDir(t.id), "task.json"), JSON.stringify({ ...t, pid: undefined }));
  writeFileSync(
    join(taskDir(t.id), "stream.jsonl"),
    `${stream.map((l) => JSON.stringify(l)).join("\n")}\n`,
  );
  writeFileSync(join(taskDir(t.id), "exit"), "1\n");
  const { pid } = retryTask(planDir, t.id, note);
  if (pid) process.kill(-pid, "SIGKILL");
  return readFileSync(join(taskDir(t.id), "prompt-2.md"), "utf8");
};
const fixerRan = [
  {
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      content: [
        { type: "tool_use", id: "a1", name: "Agent", input: { subagent_type: "parity:fixer" } },
      ],
    },
  },
  {
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "a1",
          content: 'PARITY_RESULT: {"ok":true,"branch":"cockpit/old"}',
        },
      ],
    },
  },
];

const CASES: Record<string, () => string> = {
  "migration: bare": () => buildMigrationPrompt(bundle()),
  "migration: every block": () =>
    buildMigrationPrompt(
      bundle({
        pages: [
          { path: "/", kind: "home", deferral: { complete: false, unresolved: [HOSTILE] } },
          { path: "/c", kind: "plp" },
        ],
        components: [
          { role: "header", scope: "global" },
          { role: HOSTILE, scope: "page", synthetic: true },
        ],
      }),
      "TARGET {{x}} $&",
      { playbook: "SOURCE {{x}} $&", notes: [HOSTILE] },
    ),
  ...Object.fromEntries(
    SOURCE_KINDS.map((k) => [`playbook: source ${k}`, () => getSource(k)?.playbook ?? ""]),
  ),
  ...Object.fromEntries(
    listTargets().map((t) => [`playbook: target ${t.id}`, () => getTargetPlaybook(t.id) ?? ""]),
  ),
  "issues: none": () => buildLlmPrompt(makeRun({ prodUrl: "https://prod/{{candUrl}}$&" })),
  "issues: listed": () =>
    buildLlmPrompt(
      makeRun({
        issues: [
          makeIssue({ severity: "high", summary: HOSTILE, details: "d", page: "/::mobile" }),
        ],
      }),
    ),
  "visual: not run": () => buildVisualPrompt(makeRun(), "/tmp/run"),
  "visual: identical": () =>
    buildVisualPrompt(
      visual([page({ verdict: "ok", differences: [], sectionsOnlyInProd: [], pctDiff: 0 })]),
      "/tmp/run",
    ),
  "visual: differences": () => buildVisualPrompt(visual([page()]), "/tmp/run"),
  "section: minimal": () => section({ selector: HOSTILE }),
  "section: everything": () =>
    section({
      candSelector: HOSTILE,
      pageKey: "/::mobile",
      html: { prod: "a", cand: "b", diffPatch: `-a\n+${HOSTILE}` },
      screenshots: {
        prodPath: join(tmp.path, "p.png"),
        candPath: join(tmp.path, "c.png"),
        heatmapPath: join(tmp.path, "h.png"),
      },
      heatmap: {
        imageWidth: 10,
        imageHeight: 10,
        diffPixels: 5,
        pctDiff: 0.05,
        boundingBox: null,
        hotspots: [],
      },
      computedStyles: {
        prod: { found: true, styles: { color: "red" }, rect: { x: 0, y: 0, width: 9, height: 9 } },
        cand: { found: true, styles: { color: "blue" }, rect: { x: 0, y: 0, width: 8, height: 9 } },
      } as never,
    }),
  "worker: local": () => workerPrompt("/tmp/{{id}} $& x/.parity", "worker-1"),
  "worker: remote": () => remoteWorkerPrompt("worker-2", ["/", "/p/{{id}}$&"]),
  "chat: no migration": () => chatSystemPrompt([]),
  "chat: migrations": () =>
    chatSystemPrompt([{ id: "m1", name: "acme {{migrations}} $&", dir: "/srv/acme/.parity" }]),
  "task: measured, own worktree, release flow": () => {
    saveSettings(planDir, { ...full, releaseBase: "main" } as never);
    mkdirSync(taskDir("task-full"), { recursive: true });
    writeFileSync(join(taskDir("task-full"), "sizes.md"), "");
    const wt = {
      worktree: "/wt",
      branch: "cockpit/x",
      base: { ref: "origin/main", sha: "0123456789abcdef" },
    };
    return taskPrompt(task("task-full", wt), planDir, taskDir("task-full"));
  },
  "task: nothing measured, nothing found": () => {
    saveSettings(planDir, { ...full, prBase: undefined, mergeMethod: undefined } as never);
    return taskPrompt(
      task("task-bare", {
        counterpart: null,
        matchedBy: null,
        context: undefined,
        side: "prod",
        shots: { prod: null, cand: null },
        captureError: "timeout",
      }),
      planDir,
      taskDir("task-bare"),
    );
  },
  "task: sizes, both sides": () => {
    const t = task("x");
    return sizesMarkdown(t, [{ file: "src/a.tsx", rule: "grid", line: 3 }]);
  },
  "task: sizes, one side": () =>
    sizesMarkdown(task("x", { context: { cand: snap(380, "4px") } }), []),
  "retry: new worktree, old commits, note": () =>
    retry(task("retry-moved"), fixerRan, "check {{port}} $& at 1280"),
  "retry: new worktree, no commits": () => retry(task("retry-clean"), []),
  "retry: same worktree": () => {
    const worktree = join(tmp.path, "wt");
    mkdirSync(worktree);
    return retry(task("retry-same", { worktree, branch: "cockpit/y", counterpart: null }), []);
  },
};

/** The run's paths, its commit and the untrusted-data nonce are all that changes between two runs. */
const stable = (s: string) =>
  s
    .replaceAll(tmp.path, "<tmp>")
    .replaceAll(git("rev-parse", "HEAD").slice(0, 10), "<sha>")
    .replace(/nonce=[0-9a-f]{24}/g, "nonce=<nonce>");

describe("prompts written for an agent: the text did not change when it left the code (#916)", () => {
  it("covers every prompt", () => {
    expect(Object.keys(CASES).length).toBeGreaterThanOrEqual(29);
    expect(Object.keys(SENT).sort()).toEqual(Object.keys(CASES).sort());
  });

  it.each(Object.entries(CASES))("%s", (name, build) => {
    const text = stable(build());
    expect(createHash("sha256").update(text).digest("hex").slice(0, 16)).toBe(SENT[name]);
  });
});

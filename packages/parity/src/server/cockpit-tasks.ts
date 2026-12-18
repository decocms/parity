import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { alive as pidAlive } from "../hub/dir-lock.ts";
import { effectiveSettings, getSettings, ghEnv, remoteRepo } from "./cockpit-settings.ts";

/**
 * A cockpit note that became work: two element screenshots, then a headless
 * Claude Code run of the orchestrator scoped to that one element, ending in QA.
 *
 * State is files under `<planDir>/tasks/<id>/`, never memory. `claude` writes
 * its stream-json straight into `stream.jsonl` through a shell redirect and the
 * shell writes `exit` when it ends, so a run outlives the cockpit that started
 * it, and a restarted cockpit reads the same answer the first one would have.
 */

export interface TaskNote {
  page: string;
  side: "prod" | "cand";
  text: string;
  device: "mobile" | "tablet" | "desktop";
  /** Unique CSS path of the clicked element, on the side it was clicked. */
  selector: string;
  /** The counterpart on the other side, when the cockpit could find one. */
  counterpart: string | null;
  /** How the counterpart was found — a guess is labelled, not dressed as a match. */
  matchedBy: "text" | "image" | "position" | null;
  prodUrl: string;
  candUrl: string;
  /** Measured in the live panes at click time — see `ElementSnapshot` in the cockpit UI. */
  context?: { prod?: Snapshot; cand?: Snapshot };
}

interface Snapshot {
  selector: string;
  url: string;
  viewport: { width: number; height: number; dpr: number; scale: number };
  scrollY: number;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
  children: Array<{ tag: string; x?: number; y?: number; width: number; height: number }>;
  childCount: number;
  text: string;
  html: string;
}

export interface Task extends TaskNote {
  id: string;
  createdAt: string;
  sessionId: string;
  pid?: number;
  /** The run's own checkout — see `prepareWorktree`. */
  worktree?: string;
  branch?: string;
  /** Where `claude` ran; `--resume` only finds the session from the same dir. */
  cwd?: string;
  /** One entry per retry: why the attempt before it ended, and what was added. */
  attempts?: Array<{ at: string; reason: string; note?: string }>;
  base?: { ref: string; sha: string };
  worktreeError?: string;
  shots: { prod: string | null; cand: string | null };
  captureError?: string;
}

export type TaskStatus = "capturing" | "running" | "stalled" | "done" | "failed";

/** Fallback only — a task carries the viewport measured at click time. */
const VIEWPORT = {
  mobile: { width: 412, height: 839 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
} as const;
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
/** No stream write for this long while the process is alive reads as stuck. */
const STALL_MS = Number(process.env.PARITY_STALL_MS ?? 10 * 60_000);

const tasksDir = (planDir: string) => join(planDir, "tasks");
const taskDir = (planDir: string, id: string) => join(tasksDir(planDir), id);

export function validTaskId(id: string): boolean {
  return /^[\w-]{6,64}$/.test(id);
}

/** Repo root of this checkout when it carries the plugin — so a run gets the
 *  agents that ship with this code (qa included), not an older installed copy. */
function pluginDir(): string | null {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  return existsSync(join(root, ".claude-plugin", "plugin.json")) ? root : null;
}

function targetDir(planDir: string): string {
  try {
    const state = JSON.parse(readFileSync(join(planDir, "migration.json"), "utf8"));
    if (typeof state?.target?.dir === "string" && existsSync(state.target.dir))
      return state.target.dir;
  } catch {
    /* fall through */
  }
  return dirname(resolve(planDir));
}

function withPath(base: string, path: string): string {
  try {
    return new URL(path, base).toString();
  } catch {
    return base;
  }
}

async function capture(task: Task, dir: string): Promise<Pick<Task, "shots" | "captureError">> {
  const { launchBrowser } = await import("../engine/browser.ts");
  const browser = await launchBrowser();
  const shots: Task["shots"] = { prod: null, cand: null };
  const misses: string[] = [];
  try {
    for (const side of ["prod", "cand"] as const) {
      const selector = side === task.side ? task.selector : task.counterpart;
      if (!selector) {
        misses.push(`${side}: no counterpart found in the cockpit`);
        continue;
      }
      // The exact frame the reviewer was looking at, not the device's nominal
      // size: the pane stretches its height to fill the screen, and a 100vh
      // hero is a different page at 900 than at 1021.
      const seen = task.context?.[side]?.viewport ?? task.context?.[task.side]?.viewport;
      const ctx = await browser.newContext({
        viewport: seen ? { width: seen.width, height: seen.height } : VIEWPORT[task.device],
        deviceScaleFactor: seen?.dpr ?? 1,
        ...(task.device === "desktop" ? {} : { userAgent: MOBILE_UA, isMobile: true }),
      });
      try {
        const page = await ctx.newPage();
        await page.goto(withPath(side === "prod" ? task.prodUrl : task.candUrl, task.page), {
          waitUntil: "load",
          timeout: 45_000,
        });
        await page.waitForTimeout(2_500);
        const el = page.locator(selector).first();
        await el.scrollIntoViewIfNeeded({ timeout: 8_000 });
        const file = join(dir, `${side}.png`);
        await el.screenshot({ path: file, timeout: 10_000 });
        shots[side] = file;
      } catch (err) {
        misses.push(`${side}: ${(err as Error).message.split("\n")[0]}`);
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  return { shots, ...(misses.length ? { captureError: misses.join("; ") } : {}) };
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".faststore",
  "dist",
  "build",
  ".parity",
  ".turbo",
]);

/**
 * Where cand's element comes from, found without an agent: CSS-module class
 * names (`CategoryBlocks_categoryBlocks__grid__pMJWd`) carry the file stem and
 * the local rule. The fixer in the first real run spent six turns grepping for
 * what this finds in a directory walk.
 */
export function locateSource(
  html: string,
  root: string,
): Array<{ file: string; rule?: string; line?: number }> {
  const mods = new Map<string, Set<string>>();
  for (const m of html.matchAll(
    /\b([A-Z][A-Za-z0-9]+)_([A-Za-z0-9]+(?:__[A-Za-z0-9-]+)*?)__[A-Za-z0-9_-]{5}\b/g,
  )) {
    const [, stem, local] = m;
    if (!stem || !local) continue;
    if (!mods.has(stem)) mods.set(stem, new Set());
    mods.get(stem)?.add(local);
  }
  if (mods.size === 0) return [];
  const hits: Array<{ file: string; rule?: string; line?: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || hits.length >= 12) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(join(dir, e.name), depth + 1);
        continue;
      }
      const stem = e.name.split(".")[0] ?? "";
      if (!mods.has(stem)) continue;
      const file = join(dir, e.name);
      if (/\.(s?css|less)$/.test(e.name)) {
        const lines = readFileSync(file, "utf8").split("\n");
        for (const local of mods.get(stem) ?? []) {
          const leaf = local.split("__").pop() ?? local;
          const i = lines.findIndex((l) => l.includes(`.${local}`) || l.includes(`&__${leaf}`));
          hits.push(i >= 0 ? { file, rule: local, line: i + 1 } : { file, rule: local });
        }
      } else if (/\.(tsx|jsx|ts|js)$/.test(e.name)) {
        hits.push({ file });
      }
    }
  };
  walk(existsSync(join(root, "src")) ? join(root, "src") : root, 0);
  return hits;
}

/** Rows and columns from child offsets — "8 in one row" vs "7 + 1". */
function grid(s?: Snapshot): string {
  const kids = s?.children ?? [];
  if (!kids.length || kids[0]?.y === undefined) return "—";
  const rows: number[] = [];
  for (const k of kids) if (!rows.some((y) => Math.abs(y - (k.y ?? 0)) <= 2)) rows.push(k.y ?? 0);
  const perRow = rows.map((y) => kids.filter((k) => Math.abs((k.y ?? 0) - y) <= 2).length);
  return `${rows.length} row${rows.length === 1 ? "" : "s"} (${perRow.join(" + ")})`;
}

const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? (v[Math.floor(v.length / 2)] as number) : null;
};

/**
 * The numbers to hit, written by the cockpit itself — no agent, no screenshot
 * archaeology. Prod is the target column. Markup differs between the stacks
 * (prod's cards can sit three wrappers deeper), so the table is about rendered
 * sizes; copying prod's CSS verbatim is not the ask.
 */
export function sizesMarkdown(
  task: TaskNote & { id?: string },
  sources: ReturnType<typeof locateSource>,
): string {
  const { prod, cand } = task.context ?? {};
  const vp = (prod ?? cand)?.viewport;
  const cellKid = (s?: Snapshot, i?: number) => {
    const k = s?.children[i ?? 0];
    return k ? `${k.width} × ${k.height}` : "—";
  };
  const med = (s: Snapshot | undefined, key: "width" | "height") =>
    s?.children.length ? String(median(s.children.map((c) => c[key]))) : "—";
  const rows: Array<[string, string, string]> = [
    [
      "element box (w × h)",
      prod ? `${prod.rect.width} × ${prod.rect.height}` : "—",
      cand ? `${cand.rect.width} × ${cand.rect.height}` : "—",
    ],
    ["items", prod ? String(prod.childCount) : "—", cand ? String(cand.childCount) : "—"],
    ["layout", grid(prod), grid(cand)],
    ["item width (median)", med(prod, "width"), med(cand, "width")],
    ["item height (median)", med(prod, "height"), med(cand, "height")],
  ];
  const LAYOUT = [
    "display",
    "gap",
    "grid-template-columns",
    "padding",
    "margin",
    "font-size",
    "line-height",
    "font-weight",
    "border-radius",
    "justify-content",
  ];
  const styleRows = prod && cand ? LAYOUT.filter((k) => prod.styles[k] !== cand.styles[k]) : [];
  const n = Math.max(prod?.children.length ?? 0, cand?.children.length ?? 0, 0);
  const out = [
    `# Size adjustments — ${task.page} at ${vp ? `${vp.width}×${vp.height}` : "unknown viewport"} (${task.device})`,
    "",
    `Note: ${task.text}`,
    "",
    "Make cand's **rendered** sizes match the prod column at this viewport. Prod's markup differs; match the numbers, not its CSS.",
    "",
    "| measure | prod (target) | cand (now) |",
    "| --- | --- | --- |",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    ...styleRows.map(
      (k) => `| \`${k}\` on the element | ${prod?.styles[k]} | ${cand?.styles[k]} |`,
    ),
    "",
  ];
  if (n) {
    out.push("## Items", "", "| # | prod | cand |", "| --- | --- | --- |");
    for (let i = 0; i < Math.min(n, 12); i++)
      out.push(`| ${i + 1} | ${cellKid(prod, i)} | ${cellKid(cand, i)} |`);
    out.push("");
  }
  out.push("## Source (cand)", "");
  if (sources.length) {
    for (const h of sources)
      out.push(`- ${h.file}${h.line ? `:${h.line}` : ""}${h.rule ? ` — \`.${h.rule}\`` : ""}`);
  } else {
    out.push("- Not located from class names — find it by the element's text.");
  }
  if (!prod || !cand) {
    out.push(
      "",
      `**Missing side:** ${!prod ? "prod" : "cand"} was not measured — the counterpart was not found. These numbers are one-sided.`,
    );
  }
  return `${out.join("\n")}\n`;
}

/** The measured facts, compact enough for a prompt: what differs, not everything. */
function contextLines(task: Task, dir: string): string[] {
  const { prod, cand } = task.context ?? {};
  const any = prod ?? cand;
  if (!any) return ["- No measurements were captured."];
  const box = (s?: Snapshot) =>
    s ? `${s.rect.width}×${s.rect.height} at (${s.rect.x}, ${s.rect.y})` : "not found";
  const kids = (s?: Snapshot) =>
    s?.children.length
      ? `${s.childCount} children, first: ${s.children
          .slice(0, 6)
          .map((c) => `${c.width}×${c.height}`)
          .join(", ")}`
      : "no visible children";
  const out = [
    `- Viewport the reviewer was looking at: ${any.viewport.width}×${any.viewport.height} CSS px (device "${task.device}", dpr ${any.viewport.dpr}; shown scaled to ${any.viewport.scale} in the cockpit)`,
    `- Element box — prod: ${box(prod)} · cand: ${box(cand)}`,
    `- Layout — prod: ${kids(prod)} · cand: ${kids(cand)}`,
  ];
  if (prod && cand) {
    const diff = Object.keys(prod.styles).filter((k) => prod.styles[k] !== cand.styles[k]);
    out.push(
      diff.length
        ? `- Computed styles that differ (prod → cand):\n${diff.map((k) => `    ${k}: ${prod.styles[k]} → ${cand.styles[k]}`).join("\n")}`
        : "- Computed styles: no difference in the tracked properties (the difference is in children or content).",
    );
  }
  out.push(
    `- Full measurements (styles, children, HTML of both sides): ${join(dir, "context.json")}`,
  );
  return out;
}

/**
 * How a task's work leaves the machine: always as a PR, into the branch this
 * repo's merged work targets, opened by the orchestrator once QA passes. The
 * reviewer asked for exactly this — no button. `main` only takes releases.
 */
function deliveryRule(planDir: string, task: Task): string {
  const s = effectiveSettings(planDir, targetDir(planDir));
  const base = s.prBase ?? "the repo's integration branch";
  return [
    `Delivery: when QA passes, have \`runner\` push \`${task.branch ?? `cockpit/${task.id}`}\` and open ONE PR into \`${base}\` with \`gh pr create --base ${base}\` (gh is already authenticated as the account that can reach this repo — do not switch accounts). Use the repo's PR template if it has one; title in the repo's commit convention; body: the reviewer's note (verbatim), what was measured, what changed, what QA verified.`,
    s.releaseBase && s.releaseBase !== base
      ? `This repo's flow: work goes into \`${base}\`; \`${s.releaseBase}\` only receives release PRs — never open a task PR into \`${s.releaseBase}\`.`
      : "",
    `Then wait for EVERY check on the PR: have \`runner\` run \`gh pr checks <number>\` about once a minute (one call per turn — no \`--watch\`, which outlives a command's time limit) until none is pending. When all passed and at least one ran, merge it: \`gh pr merge <number> --${s.mergeMethod ?? "merge"}\` — this repo's merge method. Never \`--admin\`, never bypass a failing or missing check. Zero checks after 10 minutes is not green: do not merge, report it.`,
    `A failing check blocks the merge unless it is the base branch's, not yours: it failed on at least 3 of the last 5 PRs merged into \`${s.prBase ?? "the base"}\`, and every spec failing here also failed on the latest of those. Then merge, and first comment on the PR which check you waived and that evidence. If you cannot read the failing specs on both sides, it is not waivable.`,
    "If a check fails: have `runner` fetch the failing job's log (`gh run view <run-id> --log-failed`), dispatch `fixer` with it on the same branch, push, and wait for all checks again — at most 2 CI rounds, then stop and report which check still fails. Never deploy.",
    "If QA did not pass, do not open a PR — report why.",
    'Final line: PARITY_RESULT: {"ok": boolean, "branch": string|null, "pr_url": string|null, "merged": boolean, "qa": "pass"|"fail"|"not-run", "summary": string}',
  ]
    .filter(Boolean)
    .join("\n");
}

/** The exact `parity section` call for this task: the pair, page and frame
 *  size come from the task dir, so QA compares the element the reviewer meant,
 *  at the size they saw it. The first real QA spent four calls guessing
 *  selectors, at parity's desktop width instead of the pane's. */
function qaCommand(
  task: Task,
  dir: string,
  cand = `http://localhost:${previewPort(task.id)}`,
): string {
  if (!task.counterpart) return "(no counterpart — find it with `parity pair` first)";
  return `parity section --task '${dir}' --cand ${cand} --box-tree --computed-styles --screenshot --json`;
}

/** One port per task, stable across retries, so its preview server is found
 *  again instead of a second one started beside it. */
export function previewPort(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 4100 + (h % 800);
}

function prompt(task: Task, planDir: string, dir: string): string {
  const other = task.side === "prod" ? "cand" : "prod";
  return [
    "You are the parity migration orchestrator. Load the `parity:migration-orchestrator` skill and follow its rules (dispatch, never work inline; shell goes through `runner`).",
    `The migration state is in ${join(resolve(planDir), "migration.json")}.`,
    "",
    "A reviewer left this note in the parity cockpit. Treat it as ONE scoped fix round for this element only — not a full migration pass.",
    `- Note: ${JSON.stringify(task.text)}`,
    `- Page: ${task.page}  (prod ${task.prodUrl} · cand ${task.candUrl}) at the ${task.device} viewport`,
    `- Clicked on ${task.side}: \`${task.selector}\``,
    task.counterpart
      ? `- Counterpart on ${other} (found by ${task.matchedBy}; verify it): \`${task.counterpart}\``
      : `- No counterpart was found on ${other}; locate it yourself (\`parity locate\`).`,
    task.shots.prod ? `- Screenshot, prod: ${task.shots.prod}` : "- No prod screenshot.",
    task.shots.cand ? `- Screenshot, cand: ${task.shots.cand}` : "- No cand screenshot.",
    task.captureError ? `- Capture problems: ${task.captureError}` : "",
    "",
    "Measured in the cockpit at the moment of the click:",
    ...contextLines(task, dir),
    "",
    "Steps:",
    // Reproduce before fixing. The first carousel run spent two fixer rounds
    // (~21 min) on a theory QA then showed the live cand did not even have the
    // bug — one `parity section` against the deployed cand, no build, says so.
    `0. Reproduce first, against the DEPLOYED cand (no build needed): have \`runner\` run \`parity section --task '${dir}' --box-tree --computed-styles --screenshot --json\`. If it shows no difference in what the note is about, STOP: report ok:false, qa:"not-run", summary "does not reproduce" plus what was measured — do not dispatch a fixer. Chromium is not Safari: when the note could be engine- or device-specific (icons, SVG sprites, vh, a phone or tablet), also reproduce with \`parity ios --prod … --cand … --selector … --cand-selector … --device "iPad Pro 13-inch (M5)"\` (or an iPhone) before concluding it does not reproduce.`,
    existsSync(join(dir, "sizes.md"))
      ? `1. The numbers are already measured and written to ${join(dir, "sizes.md")} (prod = target, cand = now, plus the source file and CSS rule). Dispatch \`fixer\` DIRECTLY with the note, sizes.md, context.json, the screenshots, and the TARGET repo's conventions.rules + gates from migration.json. Do not dispatch \`briefer\` — sizes.md is the brief.`
      : `1. Nothing was measured. Dispatch \`briefer\` first (note, screenshots, target dir; out: ${join(dir, "brief.md")}), then \`fixer\` with brief.md and the TARGET repo's conventions.rules + gates.`,
    "   Tell the fixer, verbatim: (a) hit the prod column's numbers at this viewport; do not re-measure from the screenshots; (b) do not start dev servers or browsers — qa verifies the render; (c) if dependencies are missing run the target's install once in the worktree, never look in other directories; (d) run only the configured gates.",
    `2. ONE preview server for the whole task, at http://localhost:${previewPort(task.id)}: after the fixer commits, have \`runner\` build the worktree once and start it there with the target's own build/start (see its AGENTS.md). Reuse it for every QA round; after a new commit, rebuild and restart that same one — never a second server, never on another port. Each agent building and starting its own cost dozens of commands per round.`,
    "3. Dispatch `qa` to verify this element against prod at the same viewport, using sizes.md (or brief.md) as the acceptance criteria. Hand it the pair and the command — do not let it rediscover selectors or start servers:",
    `   ${qaCommand(task, dir)}`,
    "   If QA fails, one more fix+QA cycle at most, then stop and report. Stop the preview server before your final message.",
    task.worktree && task.base
      ? `You work in your own git worktree: ${task.worktree}, on branch \`${task.branch ?? `cockpit/${task.id}`}\`, cut from ${task.base.ref} (${task.base.sha.slice(0, 10)}). Every agent works and commits ONLY there; pass that path as target_dir. The reviewer's checkout (${targetDir(planDir)}) is not yours to touch.`
      : `Commit on a local branch \`cockpit/${task.id}\`.`,
    deliveryRule(planDir, task),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Every run gets its own git worktree, cut from what the deployed candidate
 * runs — `origin/<default branch>` after a fetch, or `PARITY_TASK_BASE`.
 *
 * Two runs shared the reviewer's checkout once: the second started on the
 * first's branch and reported its 31-file history as its own; and that
 * checkout sat 862 commits behind the deployed main, so the fixer patched code
 * the live cand does not run and QA could not reproduce the bug. The worktree
 * lives under `.parity/tasks/<id>/wt` so the plugin's hooks still find the
 * migration walking up from it, and the tasks' `.gitignore` hides it.
 */
export function prepareWorktree(
  task: Task,
  planDir: string,
  dir: string,
  branch = `cockpit/${task.id}`,
): Pick<Task, "worktree" | "branch" | "base" | "worktreeError"> {
  const repo = targetDir(planDir);
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", timeout: 90_000 }).trim();
  try {
    try {
      git("fetch", "origin", "--quiet");
    } catch {
      /* offline: cut from what the local remote-tracking ref already has */
    }
    // Where this client's work starts: an explicit override, the cockpit's
    // per-migration setting (a git-flow repo cuts from develop, not from its
    // default branch), then the remote's default branch.
    let ref = process.env.PARITY_TASK_BASE ?? effectiveSettings(planDir, repo).cutFrom ?? "";
    if (!ref) {
      try {
        ref = git("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
      } catch {
        ref = "HEAD";
      }
    }
    const sha = git("rev-parse", ref);
    const wt = join(dir, "wt");
    git("worktree", "add", "-b", branch, wt, sha);
    // Reuse the checkout's dependencies only when they are the same ones:
    // installing takes minutes, a stale node_modules gives wrong answers.
    const locks = ["package.json", "yarn.lock", "bun.lock", "package-lock.json", "pnpm-lock.yaml"];
    const sameDeps = (() => {
      try {
        execFileSync("git", ["-C", repo, "diff", "--quiet", "HEAD", sha, "--", ...locks], {
          timeout: 10_000,
        });
        return true;
      } catch {
        return false;
      }
    })();
    if (
      sameDeps &&
      existsSync(join(repo, "node_modules")) &&
      !existsSync(join(wt, "node_modules"))
    ) {
      symlinkSync(join(repo, "node_modules"), join(wt, "node_modules"));
    }
    return { worktree: wt, branch, base: { ref, sha } };
  } catch (err) {
    return { worktreeError: (err as Error).message.split("\n")[0] };
  }
}

/**
 * Shell that stops everything whose working directory is inside \`worktree\`.
 * Guarded: if the worktree is gone, the resolved path is empty — and an empty
 * prefix matches EVERY process on the machine. This once killed the
 * reviewer's own shell. No directory, no sweep; the trailing slash keeps
 * \`wt\` from matching \`wt2\`.
 */
export function sweepShell(worktree: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `d=$(cd ${q(worktree)} 2>/dev/null && pwd -P); if [ -n "$d" ] && [ "$d" != "/" ]; then lsof -d cwd -Fpn 2>/dev/null | awk -v d="$d/" '/^p/{p=substr($0,2)} /^n/{n=substr($0,2)"/"; if(index(n,d)==1) print p}' | while read p; do kill "$p" 2>/dev/null; done; fi`;
}

function launch(
  task: Task,
  planDir: string,
  dir: string,
  resume?: { promptFile: string },
): number | undefined {
  const promptFile = resume?.promptFile ?? join(dir, "prompt.md");
  if (!resume) writeFileSync(promptFile, prompt(task, planDir, dir));
  const plugin = pluginDir();
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const args = [
    // `claude -p` kills background agents 600s after its own last turn — a
    // fixer plus a QA routinely take longer, and the kill landed mid-QA on the
    // first real run. Our own ceiling instead, generous but finite.
    `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=${Number(process.env.PARITY_TASK_TIMEOUT_MS ?? 45 * 60_000)}`,
    // orchestrator → agent → runner and no deeper; the delegation-guard hook allows only the runner.
    "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2",
    // Overridable so the pipe can be exercised without spending a real run.
    q(process.env.PARITY_CLAUDE_BIN ?? "claude"),
    "-p",
    `"$(cat ${q(promptFile)})"`,
    "--output-format stream-json --verbose",
    // A retry is the SAME conversation: everything the orchestrator and its
    // agents found stays in context, and the new message says what changed.
    resume ? `--resume ${task.sessionId}` : `--session-id ${task.sessionId}`,
    // Pinned, not inherited: a headless run takes the user's default model
    // (often Sonnet), and the orchestrator is the one call where sequencing
    // judgment is the job. Subagents keep the model in their own front-matter.
    `--model ${q(process.env.PARITY_ORCHESTRATOR_MODEL ?? "claude-opus-5-5")}`,
    // A headless run cannot answer permission prompts. The deny rules still
    // hold under bypass, and they are the ones that make the run reviewable.
    "--permission-mode bypassPermissions",
    // A task opens its PR, waits for every check and merges (the reviewer's
    // standing instruction). History rewrites on the remote stay denied; the
    // deny rules hold under bypass.
    `--disallowedTools ${q("Bash(git push --force:*)")} ${q("Bash(git push -f:*)")} ${q("Bash(gh pr merge --admin:*)")}`,
    plugin ? `--plugin-dir ${q(plugin)}` : "",
  ].filter(Boolean);
  // A retry appends: one transcript, attempts separated by their init lines.
  const out = resume ? ">>" : ">";
  // After claude exits — however it exits — stop whatever still runs inside
  // this task's worktree. Agents start servers as their own process groups,
  // orphaned to init when the agent ends, so killing claude's group misses
  // them; the working directory does not. Done in the shell, not the cockpit,
  // so it happens even if the cockpit is gone.
  const sweep = task.worktree ? `; ${sweepShell(task.worktree)}` : "";
  const sh = `${args.join(" ")} ${out} ${q(join(dir, "stream.jsonl"))} 2> ${q(join(dir, "stderr.log"))}; code=$?${sweep}; echo $code > ${q(join(dir, "exit"))}`;
  task.cwd ??= task.worktree ?? targetDir(planDir);
  const child = spawn("sh", ["-c", sh], {
    // The account that can reach the client's repo, for every gh call in the
    // run — through the environment, never on a command line `ps` shows.
    env: { ...process.env, ...ghEnv(effectiveSettings(planDir, targetDir(planDir)).githubUser) },
    cwd: task.cwd,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child.pid;
}

/**
 * Continue a run that did not finish, from where it stopped. Same session
 * (`--resume`), so nothing already learned is re-learned; the new message says
 * why the last attempt ended, what changed, and which results still stand.
 * A run from before worktrees (it worked in the reviewer's checkout, possibly
 * on stale code) gets one now, on a new branch — its old commits stay behind.
 */
export function retryTask(planDir: string, id: string, note?: string): Task {
  const dir = taskDir(planDir, id);
  const d = readTask(planDir, id);
  if (!d) throw new Error("no such task");
  if (d.status === "running" || d.status === "capturing")
    throw new Error("the task is still running");
  const task = d.task;
  const n = (task.attempts?.length ?? 0) + 2;
  const previousBranch = task.branch ?? d.delivery?.branch ?? null;
  let moved = false;
  if (!task.worktree || !existsSync(task.worktree)) {
    Object.assign(task, prepareWorktree(task, planDir, dir, `cockpit/${task.id}-r${n}`));
    if (!task.worktree) throw new Error(`could not create a worktree: ${task.worktreeError}`);
    moved = true;
  }
  const line = (a: AgentRun) =>
    `- ${a.type} (${a.status}${a.result ? "" : a.status === "running" ? ", stopped mid-run" : ", no PARITY_RESULT"}): ${
      a.result
        ? JSON.stringify(a.result).slice(0, 600)
        : (a.summary ?? "").slice(0, 300).replace(/\s+/g, " ")
    }`;
  const lines = [
    `Continue this cockpit task — attempt ${n}. This is the same session: everything you and the agents found before is above.`,
    `The previous attempt ended: ${d.reason ?? d.status}.`,
    moved
      ? `What changed: that attempt did not run in the code the deployed cand runs. You now have your own git worktree at ${task.worktree}, on branch \`${task.branch}\`, cut from ${task.base?.ref} (${task.base?.sha.slice(0, 10)}). All work and commits go there; pass it as target_dir to every agent.${previousBranch ? ` Commits on \`${previousBranch}\` are NOT in it — re-apply only what still applies to this code.` : ""}`
      : `Work continues in the same worktree (${task.worktree}), on branch \`${task.branch ?? previousBranch}\`.`,
    "",
    "Where each agent ended:",
    ...(d.agents.length ? d.agents.map(line) : ["- no agent was dispatched"]),
    "",
    "Redo only what did not finish; reuse sizes.md / brief.md and every result above that still holds. If the fix stands and QA did not finish, go straight to QA.",
    note ? `The reviewer adds: ${JSON.stringify(note)}` : "",
    `Preview: ONE server for this task at http://localhost:${previewPort(task.id)} — reuse it if it is already up, rebuild and restart it only after a new commit; never a second one. QA: ${qaCommand(task, dir)}`,
    "Before any new fix, if it was never shown that the difference reproduces on the deployed cand, reproduce it first with `parity section --task` (no build); if it does not, stop and say so.",
    `Same rules as ${join(dir, "prompt.md")}, and this delivery rule:`,
    deliveryRule(planDir, task),
  ].filter(Boolean);
  const promptFile = join(dir, `prompt-${n}.md`);
  writeFileSync(promptFile, lines.join("\n"));
  // Last attempt's stderr is the one a verdict reads; keep the old one aside.
  if (existsSync(join(dir, "stderr.log")))
    renameSync(join(dir, "stderr.log"), join(dir, `stderr-${n - 1}.log`));
  if (existsSync(join(dir, "exit"))) unlinkSync(join(dir, "exit"));
  if (existsSync(join(dir, "stopped"))) unlinkSync(join(dir, "stopped"));
  task.attempts = [
    ...(task.attempts ?? []),
    { at: new Date().toISOString(), reason: d.reason ?? d.status, ...(note ? { note } : {}) },
  ];
  // Tasks from before `cwd` was recorded ran in the target dir.
  task.cwd ??= targetDir(planDir);
  appendFileSync(
    join(dir, "stream.jsonl"),
    `${JSON.stringify({ type: "parity", subtype: "attempt", n, at: new Date().toISOString() })}\n`,
  );
  task.pid = launch(task, planDir, dir, { promptFile });
  writeFileSync(join(dir, "task.json"), JSON.stringify(task, null, 2));
  return task;
}

export async function createTask(planDir: string, note: TaskNote): Promise<Task> {
  const id = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`;
  const dir = taskDir(planDir, id);
  mkdirSync(dir, { recursive: true });
  // Screenshots and transcripts of a client's site never belong in its repo.
  writeFileSync(join(tasksDir(planDir), ".gitignore"), "*\n");
  if (note.context) {
    writeFileSync(join(dir, "context.json"), JSON.stringify(note.context, null, 2));
    const sources = note.context.cand
      ? locateSource(note.context.cand.html, targetDir(planDir))
      : [];
    writeFileSync(join(dir, "sizes.md"), sizesMarkdown(note, sources));
  }
  const task: Task = {
    ...note,
    id,
    createdAt: new Date().toISOString(),
    sessionId: randomUUID(),
    shots: { prod: null, cand: null },
  };
  const save = () => writeFileSync(join(dir, "task.json"), JSON.stringify(task, null, 2));
  save();
  // Capture, then launch, in the background: the POST answers at once and the
  // UI polls the task — a 30s request is one the browser gives up on.
  void (async () => {
    try {
      Object.assign(task, await capture(task, dir));
    } catch (err) {
      task.captureError = (err as Error).message.split("\n")[0];
    }
    Object.assign(task, prepareWorktree(task, planDir, dir));
    save();
    // No isolated checkout, no run: the fallback is the reviewer's own
    // working tree, which is exactly what went wrong before.
    if (!task.worktree) return;
    task.pid = launch(task, planDir, dir);
    save();
  })();
  return task;
}

export interface TaskProcess {
  pid: number;
  /** Resident memory, MB. */
  rssMb: number;
  command: string;
}

const procCache = new Map<string, { at: number; list: TaskProcess[] }>();

/** Everything running with its working directory inside the task's worktree —
 *  the servers, watchers and browsers its agents started and did not stop. */
export function taskProcesses(worktree: string | undefined): TaskProcess[] {
  if (!worktree || !existsSync(worktree)) return [];
  // lsof reports the real path; /tmp and /var/folders are symlinks on macOS,
  // and a prefix test against the linked path matches nothing.
  const real = realpathSync(worktree);
  // Never an empty or root prefix: that is every process on the machine.
  if (!real || real === "/") return [];
  const hit = procCache.get(worktree);
  if (hit && Date.now() - hit.at < 5_000) return hit.list;
  const pids: number[] = [];
  try {
    const out = execFileSync("lsof", ["-d", "cwd", "-Fpn"], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 32 << 20,
    });
    let pid = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (
        line.startsWith("n") &&
        `${line.slice(1)}/`.startsWith(`${real}/`) &&
        pid !== process.pid
      )
        pids.push(pid);
    }
  } catch {
    /* lsof missing or timed out: report nothing rather than guess */
  }
  const list: TaskProcess[] = [];
  for (const pid of [...new Set(pids)]) {
    try {
      const [rss, ...cmd] = execFileSync("ps", ["-o", "rss=,command=", "-p", String(pid)], {
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/);
      list.push({
        pid,
        rssMb: Math.round(Number(rss) / 1024),
        command: cmd.join(" ").slice(0, 160),
      });
    } catch {
      /* exited between the two calls */
    }
  }
  procCache.set(worktree, { at: Date.now(), list });
  return list;
}

/**
 * Stop a run: its claude (the whole group the wrapper leads) and everything
 * its agents left running in the worktree. Idempotent; also the cleanup for a
 * finished run whose agents forgot a server.
 */
export function stopTask(planDir: string, id: string): { stopped: number } {
  const dir = taskDir(planDir, id);
  const file = join(dir, "task.json");
  if (!existsSync(file)) throw new Error("no such task");
  const task = JSON.parse(readFileSync(file, "utf8")) as Task;
  let stopped = 0;
  if (task.pid && alive(task.pid) && !existsSync(join(dir, "exit"))) {
    try {
      process.kill(-task.pid, "SIGTERM");
      stopped += 1;
    } catch {
      /* already gone */
    }
    writeFileSync(join(dir, "stopped"), new Date().toISOString());
    writeFileSync(join(dir, "exit"), "143\n");
  }
  procCache.delete(task.worktree ?? "");
  for (const p of taskProcesses(task.worktree)) {
    try {
      process.kill(p.pid, "SIGTERM");
      stopped += 1;
    } catch {
      /* already gone */
    }
  }
  procCache.delete(task.worktree ?? "");
  return { stopped };
}

const alive = (pid: number | undefined): boolean => !!pid && pidAlive(pid);

const SECRET =
  /(sk-[\w-]{20,}|gh[pousr]_[\w]{20,}|xox[bap]-[\w-]{10,}|Bearer\s+[\w.-]{16,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/g;
const redact = (s: string) => s.replace(SECRET, "[redacted]");
const clip = (s: string, n = 400) => {
  const r = redact(s);
  return r.length > n ? `${r.slice(0, n)}…` : r;
};

export interface Step {
  /** "orchestrator", or the subagent type that produced it. */
  actor: string;
  /** The dispatch (tool_use id) this step belongs to — two fixer runs are two agents. */
  agent?: string;
  kind: "text" | "tool" | "result";
  text: string;
  isError?: boolean;
}

export interface AgentRun {
  id: string;
  type: string;
  description: string;
  /** What the dispatch actually resolved to — read, not assumed from front-matter. */
  model?: string;
  /** The agent's own final words, as it reported back. */
  summary?: string;
  /** What the orchestrator told it — the brief it actually worked from. */
  prompt?: string;
  /** Which attempt dispatched it (1 = the first run, 2 = the first retry…). */
  attempt?: number;
  startedAt?: string;
  endedAt?: string;
  status: "running" | "done" | "failed";
  result?: unknown;
}

/** The agent's own words from its transcript JSONL — never the prompt it was
 *  given, which quotes the PARITY_RESULT template (`"<type> — <element>…"`)
 *  and, scanned whole, reads as the agent's answer. */
function agentText(jsonl: string): string {
  const out: string[] = [];
  for (const l of jsonl.split("\n")) {
    try {
      const m = JSON.parse(l);
      if (m?.type === "assistant" || m?.message?.role === "assistant")
        out.push(textOf(m.message?.content));
    } catch {
      /* not a JSONL line */
    }
  }
  return out.join("\n");
}

function toolSummary(name: string, input: Record<string, unknown>): string {
  const pick =
    input.command ??
    input.file_path ??
    input.pattern ??
    input.description ??
    input.url ??
    input.skill;
  return `${name}${pick ? ` · ${String(pick)}` : ""}`;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((c) => (c?.type === "text" ? c.text : "")).join("\n");
  return "";
}

/** What "Push & open PR" would do, without doing it — shown for confirmation. */
export function prPlan(planDir: string, id: string, baseOverride?: string) {
  const d = readTask(planDir, id);
  if (!d) throw new Error("no such task");
  const task = d.task;
  const branch = d.delivery?.branch;
  if (!branch || !task.worktree || !existsSync(task.worktree))
    throw new Error("this task has no local branch to push");
  const eff = effectiveSettings(planDir, targetDir(planDir));
  const settings = { prBase: eff.prBase, githubUser: eff.githubUser };
  const detected = eff.detectedAt ? eff : null;
  const base = baseOverride ?? settings.prBase;
  if (!base) throw new Error("no PR base configured — set it in the migration settings");
  const repo = remoteRepo(task.worktree);
  const cut = task.base?.sha ?? null;
  const git = (...a: string[]) => {
    try {
      return execFileSync("git", ["-C", task.worktree as string, ...a], {
        encoding: "utf8",
        timeout: 10_000,
      }).trim();
    } catch {
      return "";
    }
  };
  // The task's own commits: everything since the cut. Those are what the PR
  // carries after a rebase onto the base — never the base's history.
  const commits = git(
    "log",
    "--format=%h %s",
    cut ? `${cut}..${branch}` : "-1",
    ...(cut ? [] : [branch]),
  )
    .split("\n")
    .filter(Boolean);
  return {
    repo,
    base,
    branch,
    account: settings.githubUser ?? null,
    fromDetection: Boolean(detected),
    cutFrom: task.base?.ref ?? null,
    rebase: Boolean(cut && task.base?.ref !== `origin/${base}`),
    commits,
    status: d.status,
    existing: d.delivery?.prUrl ?? null,
  };
}

/**
 * Push the task's branch and open the PR — the one outward step, taken only
 * on a person's click. The commits are rebased onto the base first, so the PR
 * holds the task's work and nothing else; a conflict aborts before anything
 * is pushed. Runs as the migration's configured gh account, without switching
 * the machine's active one.
 */
export function openPr(planDir: string, id: string, baseOverride?: string) {
  const plan = prPlan(planDir, id, baseOverride);
  if (plan.existing) return { url: plan.existing, created: false };
  if (plan.status !== "done")
    throw new Error(`the task is ${plan.status} — only a done task opens a PR`);
  if (!plan.commits.length) throw new Error("the branch has no commits of its own");
  const dir = taskDir(planDir, id);
  const task = JSON.parse(readFileSync(join(dir, "task.json"), "utf8")) as Task;
  const wt = task.worktree as string;
  const env = { ...process.env, ...ghEnv(plan.account ?? undefined) };
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", wt, ...a], { encoding: "utf8", timeout: 120_000, env }).trim();
  git("fetch", "origin", plan.base);
  if (task.base?.sha && plan.rebase) {
    try {
      git("rebase", "--onto", `origin/${plan.base}`, task.base.sha, plan.branch);
    } catch (err) {
      try {
        git("rebase", "--abort");
      } catch {
        /* nothing to abort */
      }
      throw new Error(
        `the task's commits conflict with origin/${plan.base} — resolve by hand; nothing was pushed (${(err as Error).message.split("\n")[0]})`,
      );
    }
  }
  git("push", "-u", "origin", plan.branch);
  const d = readTask(planDir, id);
  const summary = d?.result?.text.match(/"summary":\s*"([^"]+)"/)?.[1] ?? "";
  const title =
    plan.commits.length === 1
      ? plan.commits[0]!.replace(/^\w+ /, "")
      : (plan.commits.at(-1)?.replace(/^\w+ /, "") ?? task.text.slice(0, 70));
  const body = [
    "## What",
    summary || "(see commits)",
    "",
    "## Why",
    `Reviewer note from the parity cockpit (verbatim): ${JSON.stringify(task.text)}`,
    `Page \`${task.page}\` · ${task.device}${task.context?.[task.side]?.viewport ? ` · ${task.context[task.side]?.viewport.width}×${task.context[task.side]?.viewport.height}` : ""}`,
    "",
    "## Verified",
    `QA: ${d?.agents.filter((a) => a.type === "qa").pop()?.result ? "approved" : "see task"} — parity cockpit task \`${id}\`.`,
    "",
    "## Commits",
    ...plan.commits.map((c) => `- ${c}`),
  ].join("\n");
  const bodyFile = join(dir, "pr-body.md");
  writeFileSync(bodyFile, body);
  const out = execFileSync(
    "gh",
    [
      "pr",
      "create",
      "--repo",
      plan.repo ?? "",
      "--base",
      plan.base,
      "--head",
      plan.branch,
      "--title",
      title,
      "--body-file",
      bodyFile,
    ],
    { encoding: "utf8", timeout: 60_000, env, cwd: wt },
  ).trim();
  const url = out.split("\n").find((l) => l.startsWith("https://")) ?? out;
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ checkedAt: Date.now(), url }));
  return { url, created: true };
}

/**
 * The fallback that makes "a done task has a PR" true even when the
 * orchestrator ended without opening one: open it here, once, and record the
 * outcome — a failure is shown on the task, never retried in a loop.
 */
export function autoOpenPrs(planDir: string): void {
  for (const t of listTasks(planDir)) {
    if (t.status !== "done" || t.prUrl) continue;
    const mark = join(taskDir(planDir, t.id), "pr-auto.json");
    if (existsSync(mark)) continue;
    const at = new Date().toISOString();
    try {
      const r = openPr(planDir, t.id);
      writeFileSync(mark, JSON.stringify({ at, ok: true, url: r.url }));
    } catch (err) {
      writeFileSync(
        mark,
        JSON.stringify({ at, ok: false, error: (err as Error).message.split("\n")[0] }),
      );
    }
  }
}

/** The PR a human opened for the run's branch, looked up at most once a
 *  minute (the UI polls every few seconds; `gh` takes a second). */
export interface PrInfo {
  url: string;
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeable?: string;
  checks: {
    total: number;
    passed: number;
    failed: number;
    pending: number;
    failing: string[];
    waiting: string[];
  };
}

/** Fold GitHub's check rollup (check runs and commit statuses) into counts. */
export function foldChecks(
  rollup: Array<{
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string;
    state?: string;
  }>,
): PrInfo["checks"] {
  const out: PrInfo["checks"] = {
    total: 0,
    passed: 0,
    failed: 0,
    pending: 0,
    failing: [],
    waiting: [],
  };
  for (const c of rollup) {
    const name = c.name ?? c.context ?? "check";
    out.total += 1;
    const verdict = (c.conclusion || c.state || "").toUpperCase();
    const done = c.status
      ? c.status.toUpperCase() === "COMPLETED"
      : verdict !== "PENDING" && verdict !== "EXPECTED";
    if (!done) {
      out.pending += 1;
      out.waiting.push(name);
    } else if (["SUCCESS", "SKIPPED", "NEUTRAL"].includes(verdict)) out.passed += 1;
    else {
      out.failed += 1;
      out.failing.push(name);
    }
  }
  return out;
}

/** A reply that is not the JSON list we asked for reads as empty — which the
 *  waiver treats as unreadable, so it blocks — never as an exception that
 *  stops the sweep for every other task. */
function parseListOr(raw: string): never[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as never[]) : [];
  } catch {
    return [];
  }
}

/** The spec files a failed run names (Cypress/Jest/Vitest summaries), or null
 *  when the log names none — "could not read it" must not pass as "same". */
export function failingSpecsFromLog(log: string): string[] | null {
  // Both forms of an ANSI colour code: the escape byte, and the literal
  // "^[[31m" text GitHub's log view writes instead of it.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching the ESC byte is the point
  const clean = log.replace(/\x1b\[[0-9;]*m/g, "").replace(/\^\[\[[0-9;]*m/g, "");
  const specs = new Set<string>();
  for (const m of clean.matchAll(/(?:✖|✗|×|FAIL)\s+([\w./-]+\.(?:cy|test|spec)\.[jt]sx?)/g))
    specs.add(m[1] as string);
  return specs.size ? [...specs].sort() : null;
}

/**
 * Whether a red check is the base branch's, not this PR's: it failed on most
 * of the last PRs merged into the base, and every spec failing here also
 * failed on the latest of those. Anything unreadable blocks — a waiver is a
 * claim with evidence, or it is not given. Returns the evidence line.
 */
export function baselineWaiver(
  repo: string,
  prNumber: number,
  base: string,
  check: string,
  env: NodeJS.ProcessEnv,
): { waived: boolean; why: string } {
  const gh = (...a: string[]) => {
    try {
      return execFileSync("gh", a, {
        encoding: "utf8",
        timeout: 60_000,
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return "";
    }
  };
  const runOf = (n: number) => {
    const rows = parseListOr(
      gh("pr", "checks", String(n), "--repo", repo, "--json", "name,state,link") || "[]",
    ) as Array<{ name: string; state: string; link: string }>;
    const row = rows.find((r) => r.name === check);
    return row ? { state: row.state, run: row.link.match(/runs\/(\d+)/)?.[1] ?? null } : null;
  };
  const merged = (
    parseListOr(
      gh(
        "pr",
        "list",
        "--repo",
        repo,
        "--base",
        base,
        "--state",
        "merged",
        "--limit",
        "8",
        "--json",
        "number,headRefName",
      ) || "[]",
    ) as Array<{ number: number; headRefName: string }>
  )
    .filter((p) => !/^(release|hotfix)\//.test(p.headRefName) && p.headRefName !== "main")
    .slice(0, 5);
  const base5 = merged.map((p) => ({ n: p.number, r: runOf(p.number) }));
  const redOnBase = base5.filter((b) => b.r && b.r.state === "FAILURE");
  if (redOnBase.length < 3)
    return {
      waived: false,
      why: `${check} failed on ${redOnBase.length}/${base5.length} recent PRs into ${base} — not a known-broken check`,
    };
  const specsOf = (run: string | null | undefined) =>
    run ? failingSpecsFromLog(gh("run", "view", run, "--repo", repo, "--log-failed")) : null;
  const ours = specsOf(runOf(prNumber)?.run);
  const theirs = specsOf(redOnBase[0]?.r?.run);
  if (!ours || !theirs)
    return { waived: false, why: `${check}: could not read the failing specs on both sides` };
  const extra = ours.filter((x) => !theirs.includes(x));
  if (extra.length)
    return { waived: false, why: `${check}: new failures not on ${base}: ${extra.join(", ")}` };
  return {
    waived: true,
    why: `${check} also fails on ${redOnBase.length}/${base5.length} recent PRs into ${base} (${redOnBase.map((b) => `#${b.n}`).join(", ")}), with the same failing specs as #${redOnBase[0]?.n}: ${ours.join(", ")}`,
  };
}

/**
 * The other half of "a done task ends merged": when the run is over and its
 * PR is open, merge it once every check passed (at least one), or send the
 * task back to its orchestrator once with the failing checks. Both recorded,
 * so neither repeats.
 */
export function autoMergePrs(planDir: string): void {
  for (const t of listTasks(planDir)) {
    if (t.status !== "done") continue;
    const dir = taskDir(planDir, t.id);
    if (existsSync(join(dir, "pr-merge.json"))) continue;
    const d = readTask(planDir, t.id);
    const branch = d?.delivery?.branch;
    const wt = d?.task.worktree;
    if (!d || !branch || !wt || !existsSync(wt)) continue;
    const pr = prInfo(branch, wt, dir, true, true);
    if (!pr || pr.state !== "OPEN") continue;
    const at = new Date().toISOString();
    const s = effectiveSettings(planDir, targetDir(planDir));
    const env = { ...process.env, ...ghEnv(s.githubUser) };
    // Red checks that are the base branch's, not this PR's (the reviewer's rule).
    const waivers =
      pr.checks.pending === 0 && pr.checks.failed > 0 && s.prBase
        ? pr.checks.failing.map((c) => ({
            check: c,
            ...baselineWaiver(remoteRepo(wt) ?? "", pr.number, s.prBase as string, c, env),
          }))
        : [];
    const allWaived = waivers.length > 0 && waivers.every((w) => w.waived);
    if (pr.checks.total > 0 && pr.checks.pending === 0 && (pr.checks.failed === 0 || allWaived)) {
      try {
        if (allWaived) {
          const body = [
            "Merging with a failing check that is already failing on the base branch — not introduced by this PR:",
            ...waivers.map((w) => `- ${w.why}`),
          ].join("\n");
          execFileSync("gh", ["pr", "comment", String(pr.number), "--body", body], {
            cwd: wt,
            encoding: "utf8",
            timeout: 60_000,
            env,
          });
        }
        execFileSync("gh", ["pr", "merge", String(pr.number), `--${s.mergeMethod ?? "merge"}`], {
          cwd: wt,
          encoding: "utf8",
          timeout: 60_000,
          env,
        });
        writeFileSync(
          join(dir, "pr-merge.json"),
          JSON.stringify({ at, ok: true, number: pr.number, waived: waivers }),
        );
      } catch (err) {
        writeFileSync(
          join(dir, "pr-merge.json"),
          JSON.stringify({ at, ok: false, error: (err as Error).message.split("\n")[0] }),
        );
      }
      rmSync(join(dir, "pr.json"), { force: true });
    } else if (pr.checks.failed > 0 && !existsSync(join(dir, "ci-retry.json"))) {
      writeFileSync(join(dir, "ci-retry.json"), JSON.stringify({ at, failing: pr.checks.failing }));
      retryTask(
        planDir,
        t.id,
        `CI failed on PR #${pr.number}: ${pr.checks.failing.join(", ")}.${
          waivers.length
            ? ` Not waivable: ${waivers
                .filter((w) => !w.waived)
                .map((w) => w.why)
                .join("; ")}.`
            : ""
        } Read the failing job logs, fix on the same branch, push, wait for every check, then merge.`,
      );
    }
  }
}

/** The PR for the run's branch, with its checks — looked up at most once a
 *  minute (the UI polls every few seconds; `gh` takes a second). */
function prInfo(
  branch: string,
  repo: string,
  dir: string,
  ended: boolean,
  fresh = false,
): PrInfo | null {
  if (!ended) return null;
  const cache = join(dir, "pr.json");
  try {
    const c = JSON.parse(readFileSync(cache, "utf8"));
    if (!fresh && Date.now() - c.checkedAt < 60_000)
      return c.info ?? (c.url ? { url: c.url } : null);
  } catch {
    /* no cache yet */
  }
  let info: PrInfo | null = null;
  try {
    const out = execFileSync(
      "gh",
      ["pr", "view", branch, "--json", "url,number,state,mergeable,statusCheckRollup"],
      {
        cwd: repo,
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, ...ghEnv(getSettings(dirname(dirname(dir))).githubUser) },
      },
    );
    const j = JSON.parse(out);
    info = {
      url: j.url,
      number: j.number,
      state: j.state,
      mergeable: j.mergeable,
      checks: foldChecks(j.statusCheckRollup ?? []),
    };
  } catch {
    info = null; // no PR, no gh, or no auth — all read as "no PR yet"
  }
  writeFileSync(cache, JSON.stringify({ checkedAt: Date.now(), url: info?.url ?? null, info }));
  return info;
}

/** Everything the UI shows about a run, folded from the stream-json file. */
export function readTask(planDir: string, id: string) {
  const dir = taskDir(planDir, id);
  const file = join(dir, "task.json");
  if (!existsSync(file)) return null;
  const task = JSON.parse(readFileSync(file, "utf8")) as Task;
  const streamFile = join(dir, "stream.jsonl");
  const exitFile = join(dir, "exit");

  const steps: Step[] = [];
  const agents = new Map<string, AgentRun>();
  let result: { ok: boolean; text: string; costUsd?: number; durationMs?: number } | null = null;
  let model: string | undefined;
  let attempt = 1;
  let lastTs: string | undefined;
  // Unclipped: the verdict line is the LAST line, and a clipped text drops it.
  let rawResult = "";
  const actorOf = (parent: string | null | undefined) =>
    (parent && agents.get(parent)?.type) || "orchestrator";

  const lines = existsSync(streamFile) ? readFileSync(streamFile, "utf8").split("\n") : [];
  for (const line of lines) {
    if (!line.trim()) continue;
    // biome-ignore lint/suspicious/noExplicitAny: stream-json is an external, loosely-typed format
    let m: Record<string, any>;
    try {
      m = JSON.parse(line);
    } catch {
      continue; // the last line may be half-written
    }
    const actor = actorOf(m.parent_tool_use_id);
    // System lines carry no timestamp; the last one seen is when they arrived.
    if (typeof m.timestamp === "string") lastTs = m.timestamp;
    // The latest init wins: a retry resumes on the pinned model, whatever the
    // first attempt ran on.
    if (m.type === "system" && m.subtype === "init") model = m.model ?? model;
    // Our own marker, written by retryTask: `claude` emits several init lines
    // per run, so counting those counts nothing.
    if (m.type === "parity" && m.subtype === "attempt") {
      attempt = Number(m.n) || attempt + 1;
      steps.push({ actor: "orchestrator", kind: "text", text: `── attempt ${attempt} ──` });
    }
    const resolved = m.tool_use_result?.resolvedModel;
    if (resolved) {
      for (const c of m.message?.content ?? []) {
        const a = c?.tool_use_id ? agents.get(c.tool_use_id) : undefined;
        if (a) a.model = resolved;
      }
    }
    if (m.type === "assistant") {
      for (const c of m.message?.content ?? []) {
        if (c.type === "text" && c.text.trim())
          steps.push({
            actor,
            agent: m.parent_tool_use_id ?? undefined,
            kind: "text",
            text: clip(c.text, 1200),
          });
        if (c.type === "tool_use") {
          if (c.name === "Agent" || c.name === "Task") {
            agents.set(c.id, {
              id: c.id,
              type: String(c.input?.subagent_type ?? "agent").replace(/^parity:/, ""),
              description: String(c.input?.description ?? ""),
              startedAt: m.timestamp ?? lastTs,
              prompt: clip(String(c.input?.prompt ?? ""), 8000),
              status: "running",
              attempt,
            });
          }
          steps.push({
            actor,
            agent: m.parent_tool_use_id ?? undefined,
            kind: "tool",
            text: clip(toolSummary(c.name, c.input ?? {}), 240),
          });
        }
      }
    } else if (m.type === "user") {
      for (const c of m.message?.content ?? []) {
        if (c.type !== "tool_result") continue;
        const agent = agents.get(c.tool_use_id);
        // A background dispatch answers at once with "launched"; the real
        // reply comes later as a <task-notification>. Reading the launch
        // receipt as the reply marks every background agent failed.
        if (agent && /Async agent launched|agentId:/i.test(textOf(c.content))) continue;
        if (agent) {
          const out = textOf(c.content);
          const line = out
            .split("\n")
            .reverse()
            .find((l) => l.startsWith("PARITY_RESULT:"));
          if (line) {
            try {
              agent.result = JSON.parse(line.slice("PARITY_RESULT:".length));
            } catch {
              agent.result = { unparseable: clip(line, 200) };
            }
          }
          // No PARITY_RESULT is not a pass — it is the case the orchestrator re-dispatches.
          agent.summary = clip(out, 4000);
          agent.endedAt = m.timestamp ?? lastTs ?? agent.endedAt;
          agent.status = c.is_error || !line ? "failed" : "done";
        }
        if (c.is_error)
          steps.push({
            actor,
            agent: m.parent_tool_use_id ?? undefined,
            kind: "tool",
            text: clip(textOf(c.content), 300),
            isError: true,
          });
      }
    }
    // A background agent reports back as a system event, keyed by the
    // dispatch's tool_use_id. Its PARITY_RESULT is in the summary or, when the
    // summary was cut, in the agent's own output file.
    if (m.type === "system" && m.subtype === "task_notification") {
      const agent = agents.get(m.tool_use_id);
      if (agent) {
        const scan = (t: string) => [...t.matchAll(/PARITY_RESULT:\s*(\{[^\n]*\})/g)].pop()?.[1];
        let res = scan(String(m.summary ?? ""));
        if (!res && typeof m.output_file === "string" && existsSync(m.output_file)) {
          res = scan(agentText(readFileSync(m.output_file, "utf8")));
        }
        if (res) {
          try {
            agent.result = JSON.parse(res);
          } catch {
            agent.result = { unparseable: clip(res, 200) };
          }
        }
        agent.summary = clip(String(m.summary ?? ""), 4000);
        agent.endedAt = m.timestamp ?? lastTs ?? agent.endedAt;
        agent.status = m.status === "completed" && res ? "done" : "failed";
      }
    }
    if (m.type === "result") {
      rawResult = String(m.result ?? "");
      result = {
        ok: !m.is_error && m.subtype === "success",
        text: clip(rawResult, 8000),
        costUsd: m.total_cost_usd,
        durationMs: m.duration_ms,
      };
      steps.push({ actor: "orchestrator", kind: "result", text: result.text, isError: !result.ok });
    }
  }

  const exit = existsSync(exitFile) ? Number(readFileSync(exitFile, "utf8").trim()) : null;
  const stderrRaw = existsSync(join(dir, "stderr.log"))
    ? readFileSync(join(dir, "stderr.log"), "utf8")
    : "";
  // The orchestrator's own verdict. A clean process exit is not one: the first
  // real run exited 0 on an interim "QA dispatched, will report back" turn.
  const finalLine = [...rawResult.matchAll(/PARITY_RESULT:\s*(\{[^\n]*\})/g)].pop()?.[1];
  let verdict: { ok?: boolean; qa?: string; branch?: string | null; summary?: string } | null =
    null;
  try {
    verdict = finalLine ? JSON.parse(finalLine) : null;
  } catch {
    verdict = null;
  }
  // Only this attempt's agents: a retry that finished should not inherit the
  // QA the previous attempt lost.
  const unfinished = [...agents.values()]
    .filter((a) => (a.attempt ?? 1) === attempt && a.status !== "done")
    .map((a) => a.type);
  let reason: string | undefined;
  let status: TaskStatus;
  if (exit !== null) {
    if (existsSync(join(dir, "stopped"))) {
      reason = "stopped from the cockpit";
    } else if (/Background tasks still running .* terminating/.test(stderrRaw)) {
      reason = `claude stopped waiting for background agents (${unfinished.join(", ") || "?"}) and terminated them`;
    } else if (!verdict) reason = "the run ended without a final PARITY_RESULT";
    else if (verdict.ok !== true) reason = verdict.summary ?? "the orchestrator reported ok: false";
    else if (unfinished.length) reason = `agents did not finish: ${unfinished.join(", ")}`;
    status = !reason && exit === 0 ? "done" : "failed";
  } else if (task.worktreeError) {
    status = "failed";
    reason = `could not create the run's worktree: ${task.worktreeError}`;
  } else if (!task.pid) status = "capturing";
  else if (!alive(task.pid))
    status = "failed"; // died without writing `exit`
  else {
    const last = existsSync(streamFile) ? statSync(streamFile).mtimeMs : Date.parse(task.createdAt);
    status = Date.now() - last > STALL_MS ? "stalled" : "running";
  }
  const read = (f: string) =>
    existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null;
  const stderr = clip(stderrRaw, 1500);
  const fixer = [...agents.values()].reverse().find((a) => a.type === "fixer" && a.result);
  const fr = (fixer?.result ?? {}) as {
    branch?: string;
    base?: string;
    files_changed?: string[];
    pr_url?: string | null;
  };
  const branch = verdict?.branch ?? fr.branch ?? null;
  let delivery: {
    branch: string;
    base?: string;
    commits: string[];
    diffStat: string;
    files: string[];
    prUrl: string | null;
    pr: PrInfo | null;
    repo: string;
  } | null = null;
  if (branch) {
    const repo =
      task.worktree && existsSync(task.worktree) ? task.worktree : targetDir(dirname(dirname(dir)));
    const baseSha = task.base?.sha ?? fr.base;
    const git = (...a: string[]) => {
      try {
        return execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", timeout: 3000 }).trim();
      } catch {
        return "";
      }
    };
    const pr = prInfo(branch, repo, dir, exit !== null);
    delivery = {
      branch,
      base: task.base?.ref ?? fr.base,
      repo,
      commits: git(
        "log",
        "--format=%h %s",
        baseSha ? `${baseSha}..${branch}` : "-1",
        ...(baseSha ? [] : [branch]),
      )
        .split("\n")
        .filter(Boolean),
      diffStat: git(
        "diff",
        "--shortstat",
        baseSha ? `${baseSha}...${branch}` : `${branch}~1..${branch}`,
      ),
      files: fr.files_changed ?? [],
      // Local by design: the run may not push. A human opens the PR — and once
      // one exists for this branch, the task shows it.
      prUrl: (verdict as { pr_url?: string } | null)?.pr_url ?? fr.pr_url ?? pr?.url ?? null,
      pr,
    };
  }
  return {
    task,
    status,
    attempt,
    reason,
    delivery,
    model,
    // The automatic PR's failure, when it failed — the one case a person acts on.
    prError: (() => {
      try {
        const m = JSON.parse(readFileSync(join(dir, "pr-auto.json"), "utf8"));
        return m.ok ? null : String(m.error);
      } catch {
        return null;
      }
    })(),
    // Left running by its agents — RAM on the reviewer's machine, per task.
    processes: taskProcesses(task.worktree),
    exit,
    steps,
    agents: [...agents.values()],
    result,
    stderr: stderr || undefined,
    // What the agents were actually given — shown so a thin brief is visible.
    prompt: read("prompt.md"),
    brief: read("brief.md"),
    sizes: read("sizes.md"),
    context: read("context.json") ? JSON.parse(read("context.json") as string) : null,
  };
}

export function listTasks(planDir: string) {
  const dir = tasksDir(planDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(validTaskId)
    .sort()
    .reverse()
    .map((id) => readTask(planDir, id))
    .filter((t) => t !== null)
    .map(({ task, status, agents, result, delivery }) => ({
      ...task,
      status,
      agents: agents.length,
      result,
      prUrl: delivery?.prUrl ?? null,
      prState: delivery?.pr?.state ?? null,
    }));
}

export function taskShot(planDir: string, id: string, side: string): Buffer | null {
  if (!validTaskId(id) || (side !== "prod" && side !== "cand")) return null;
  const file = join(taskDir(planDir, id), `${side}.png`);
  return existsSync(file) ? readFileSync(file) : null;
}

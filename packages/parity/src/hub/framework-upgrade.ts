/**
 * The `framework-upgrade` phase (`skills/migration-orchestrator/phases/framework-upgrade.md`): a deco TanStack site
 * moved from `@decocms/blocks` 7 to 8 by the script `decocms/blocks` ships for it, and its report turned into cards.
 * It replaces the by-hand todo the run router gave a person after `repo-setup` (kind `framework-upgrade`), or after
 * `build-green` for a deco TanStack target (one with a `frameworkMajor` in the registry).
 *
 * What holds:
 *   - The fork is the built branch's, not the registry's: the registry says `tanstack-deco` is on 8, and the
 *     deco-fresh transpiler (`BLOCKS_CLI_VERSION`) emits a `@decocms/blocks` 7 tree all the same. The major the
 *     branch's package.json declares is recorded (`framework.builtMajor`); 8 or more is skipped, with why. A major
 *     that cannot be read is the owner's question, as it was before this step decided it: "upgrade" or "skip".
 *   - On the migration branch (`branch-tree.ts`), as the transpiler: the pinned v8 packages (`DECO_V8_VERSIONS`)
 *     as one commit, then the script's output, unedited, as another. The script's output is never edited here: a
 *     wrong output is a card. Both are pushed together, or wait in a PR into the default branch.
 *   - The script is pinned: `decocms/blocks` at the `blocks-v<installed version>` tag, and `framework.scriptRef`
 *     (`tag@sha`) is written before it runs. A resume clones the recorded tag and refuses a tag that moved.
 *   - Its commands run with no credential (`commandEnv`): they install and run third-party code.
 *   - Once: an upgrade on record, or a branch that already has `@decocms/compat-v7`, is never run over again.
 *   - The report's "Left to do (N)" becomes N cards in the queue, each with its route; a count that does not match
 *     the items read is a failure, never fewer cards. "Nothing left" is said, not read as a pass of the build.
 *   - Each card names a page of the plan (`pageOf`): a card with none is owned by no page's loop, so no loop works
 *     it, and a high one holds readiness red for good.
 *   - What this step does not do is said by name in its end (`deferred`): the build gate is `build-green`'s, the
 *     TanStack version check (`parity deps`) and the switch to hosted content are cards.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type MigrationPlan, key, loadPlan } from "../migrate/plan.ts";
import { majorOf } from "../migrate/sources/deco-tanstack.ts";
import { DECO_V8_VERSIONS, UPGRADE_TO, getTarget } from "../migrate/targets/index.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { branchTarget, onMigrationBranch } from "./branch-tree.ts";
import { contractGate, contractView } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { type Json, addCards, patchState } from "./page-loop-record.ts";
import { said } from "./target-repo.ts";
import { commandEnv, runProcess } from "./worker.ts";

const BLOCKS = "https://github.com/decocms/blocks";
const PHASE = "skills/migration-orchestrator/phases/framework-upgrade.md";
const SCRIPTS = ".agents/skills/deco-v7-to-v8-migration/scripts";
const COMMAND_TIMEOUT_MS = 30 * 60_000;
const FOLDER = "framework-upgrade";
/** The question parked when the built branch's `@decocms/blocks` major cannot be read. */
export const MAJOR_QUESTION = "framework-upgrade: major";
/** Not the target's tree: the script vendors app loaders out of these, but they are never committed. */
const V8_PACKAGES = Object.entries(DECO_V8_VERSIONS)
  .filter(([name]) => name !== "@decocms/apps-vtex")
  .map(([name, range]) => `${name}@${range}`);

type Run = (
  argv: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs?: number },
) => Promise<{ exit: number | null; out: string; err: string }>;

export interface FrameworkUpgradeDeps {
  /** Every `git` and `gh` call, and each command of the upgrade. Tests hand one in. */
  run?: Run;
  /** The organization's credential, for `git` and `gh` alone. */
  env: NodeJS.ProcessEnv;
}

export type FrameworkUpgradeOutcome =
  | {
      status: "skipped";
      reason: string;
      /** The `@decocms/blocks` major the branch declares; absent when the branch was not read. */
      builtMajor?: number | null;
    }
  | {
      status: "upgraded";
      scriptRef: string;
      commit: string;
      cards: string[];
      /** What the phase file asks that this step left to others, by name. */
      deferred: string[];
    }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "failed"; reason: string };

/** One item of the report's "Left to do": `step` is the script's own (`invoke`, `scaffold`, `content`…). */
export interface LeftItem {
  step: string;
  subject: string;
  message: string;
}

/**
 * "Left to do (N)" of the script's report (`report.ts` in `decocms/blocks`: a title with its count, a step per
 * two-space line, an item per four-space line). Null when the count and the items read disagree: a format that
 * changed would otherwise file fewer cards than there is work, and read as less to do.
 */
export function leftToDo(report: string): LeftItem[] | null {
  const lines = report.split("\n");
  const at = lines.findIndex((l) => /^Left to do \(\d+\)\s*$/.test(l));
  if (at < 0) return /^\s*(Nothing to migrate\.|Done \(\d+\))/m.test(report) ? [] : null;
  const count = Number(/\((\d+)\)/.exec(lines[at] as string)?.[1]);
  const items: LeftItem[] = [];
  let step = "";
  for (const l of lines.slice(at + 1)) {
    if (/^\S/.test(l)) break;
    const s = /^ {2}(\S.*)$/.exec(l);
    const i = /^ {4}(.+?): (.*)$/.exec(l);
    if (s) step = (s[1] as string).trim();
    else if (i && step) items.push({ step, subject: i[1] as string, message: i[2] as string });
  }
  return items.length === count ? items : null;
}

/**
 * The route the phase file gives each kind of item, in the page loop's own step names (`router.ts`: `WRITERS`, the
 * judges, the hub's commands): a name it does not know is a step it hands a person, and a writer it does not find
 * falls back to `fixer`. The phase file's `builder` is no writer of the page loop, so packages and scripts are a
 * `fixer`'s change that `build` judges. Every one also carries the gate and a measuring step.
 */
function routeOf(step: string): Array<{ step: string; reason: string }> {
  const why = `framework-upgrade: ${step}`;
  const agents =
    step === "scripts" || step === "apps"
      ? ["fixer", "build"]
      : step === "scaffold"
        ? ["porter", "reviewer"]
        : step === "invoke"
          ? ["porter", "reviewer", "security"]
          : ["fixer"];
  return [
    ...agents.map((s) => ({
      step: s,
      reason: s === "security" ? "invoke becomes a server function" : why,
    })),
    { step: "gate", reason: "policy: anything" },
    { step: "deterministic", reason: "policy: a step that measures the change" },
  ];
}

/**
 * The plan page a report item's card belongs to: the one its subject names (a URL path, a TanStack route file, or
 * a component the page shows), else the plan's first page, as nav-strategy files its site-wide card. A route
 * file with a splat (`$.tsx`, the CMS catch-all) serves every page, so it names none. Null only with no page.
 */
export function pageOf(subject: string, pages: MigrationPlan["pages"]): string | null {
  const first = pages[0];
  if (!first) return null;
  const seg = (p: string) => normPath(p).split("/").filter(Boolean);
  const file = /^(?:\.\/)?src\/routes\/(.+)\.[cm]?[jt]sx?$/.exec(subject)?.[1];
  // `products/$slug.tsx` and flat `products.$slug.tsx`; `index`, `_layout` and `(group)` add no segment.
  const route = file
    ?.split(/[/.]/)
    .filter((s) => s !== "index" && !s.startsWith("_") && !/^\(.*\)$/.test(s));
  const matches = (path: string) => {
    if (subject.startsWith("/")) return normPath(subject) === normPath(path);
    if (!route || route.includes("$")) return false;
    const at = seg(path);
    return at.length === route.length && route.every((s, i) => s.startsWith("$") || s === at[i]);
  };
  const named =
    pages.find((p) => matches(p.path)) ??
    (route
      ? undefined
      : pages.find((p) => (p.components ?? []).some((n) => key(n) === key(subject))));
  return (named ?? first).path;
}

export async function runFrameworkUpgrade(
  o: { dir: string; signal?: AbortSignal },
  deps: FrameworkUpgradeDeps,
): Promise<FrameworkUpgradeOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (out: FrameworkUpgradeOutcome): FrameworkUpgradeOutcome => {
    emitEvent(dir, "framework-upgrade-end", out);
    return out;
  };
  const failed = (reason: string) => end({ status: "failed", reason });
  const gate = contractGate(dir);
  if (gate) return failed(`the framework upgrade did not start: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return failed(`cannot read ${join(dir, "migration.json")}`);
  const targetId: string | undefined = state.target?.platform ?? state.target?.name;
  const target = targetId ? getTarget(targetId) : undefined;
  // The script moves a deco TanStack tree; any other target has no major to move, and nobody is asked.
  if (state.kind !== "framework-upgrade" && target?.frameworkMajor === undefined)
    return end({
      status: "skipped",
      reason: `nothing to upgrade: the run is ${state.kind ?? "no kind"}, and ${targetId ?? "the target"} is not a deco TanStack target`,
    });
  const view = contractView(dir).items;
  const fw = (view.find((i) => i.item === "framework")?.value ?? state.framework) as Json | null;
  // `builtMajor` alone (a branch read before) says nothing of from and to.
  if (
    fw &&
    (fw.from !== undefined || fw.to !== undefined) &&
    (Number(fw.from) !== 7 || Number(fw.to) !== UPGRADE_TO)
  )
    return failed(
      `the script moves @decocms/blocks 7 to 8, and the recorded framework is ${fw.from} → ${fw.to}`,
    );
  const vtexInvoke = view.find((i) => i.item === "upgrade-vtex-invoke")?.value ?? "v8";
  const content = view.find((i) => i.item === "upgrade-content")?.value ?? "hosted";
  const bt = branchTarget(state.target);
  if ("reason" in bt) return failed(bt.reason);
  const done = readEvents(dir)
    .filter((e) => e.type === "framework-upgrade-end" && e.status === "upgraded")
    .at(-1);
  if (done)
    return failed(
      `the upgrade ran already (commit ${String(done.commit)}): a second run would overwrite what came after`,
    );
  const pm: string = state.conventions?.packageManager ?? "bun";
  const add = {
    bun: ["bun", "add"],
    pnpm: ["pnpm", "add"],
    yarn: ["yarn", "add"],
    npm: ["npm", "install"],
  }[pm];
  if (!add)
    return failed(`conventions.packageManager is ${pm}, which this step cannot install with`);
  const recorded: string | undefined = state.framework?.scriptRef;
  const report = join(dir, "framework-upgrade-report.md");

  const out = await onMigrationBranch<FrameworkUpgradeOutcome>(
    {
      dir,
      target: bt,
      env: deps.env,
      run: deps.run,
      signal,
      pr: {
        head: "parity/framework-upgrade",
        phase: "framework-upgrade",
        what: "the v7-to-v8 upgrade",
        title: "chore: run the v7-to-v8 migration",
        body: "The pinned v8 packages, then the output of decocms/blocks' v7-to-v8 script, unedited (parity, framework-upgrade).",
      },
    },
    async (tree): Promise<FrameworkUpgradeOutcome> => {
      const fail = (reason: string): FrameworkUpgradeOutcome => ({ status: "failed", reason });
      // No package.json is a major nobody can read: the question below, not a guess.
      const pkg = readJson<Json>(join(tree.path, "package.json")) ?? {};
      const has = (name: string) =>
        Boolean(pkg.dependencies?.[name] ?? pkg.devDependencies?.[name]);
      const ref = (cut: string) => (recorded ?? cut).split("@")[0] as string;
      // An upgrade a person merged from its PR: the cards come from the saved report, nothing runs again.
      if (has("@decocms/compat-v7")) {
        if (!recorded || !existsSync(report))
          return fail(
            `${bt.branch} already depends on @decocms/compat-v7, and no upgrade of this run is on record`,
          );
        return {
          status: "upgraded",
          scriptRef: recorded,
          commit: tree.base,
          cards: [],
          deferred: [],
        };
      }
      // What the branch declares, not what the registry says the target is on.
      const builtMajor = majorOf(
        pkg.dependencies?.["@decocms/blocks"] ?? pkg.devDependencies?.["@decocms/blocks"],
      );
      patchState(
        dir,
        ["framework"],
        (s) => {
          s.framework = { ...(s.framework ?? {}), builtMajor };
        },
        "framework-upgrade",
      );
      if (builtMajor !== null && builtMajor >= UPGRADE_TO)
        return {
          status: "skipped",
          reason: `nothing to upgrade: ${bt.branch} declares @decocms/blocks ${builtMajor}.x`,
          builtMajor,
        };
      if (builtMajor === null) {
        const q = readQuestions(dir)
          .filter((x) => x.blocks === MAJOR_QUESTION)
          .at(-1);
        const said =
          q?.status === "answered"
            ? String(q.answer ?? "")
                .trim()
                .toLowerCase()
            : "";
        if (said === "skip")
          return {
            status: "skipped",
            reason: `${q?.id} was answered "skip": ${bt.branch} declares no @decocms/blocks major to read`,
            builtMajor,
          };
        if (said !== "upgrade") {
          if (q?.status === "open")
            return { status: "waiting", reason: q.question ?? MAJOR_QUESTION, questionId: q.id };
          const asked = parkQuestion(dir, {
            code: "framework-major",
            kind: "hard-stop",
            phase: "framework-upgrade",
            question: `${bt.branch} declares no @decocms/blocks major this step can read (${pkg.dependencies?.["@decocms/blocks"] ?? pkg.devDependencies?.["@decocms/blocks"] ?? "no such dependency"}), so it cannot tell whether the site is on 7. Answer "upgrade" to run the v7-to-v8 script (${PHASE}), or "skip" to go on to content.`,
            options: ["upgrade", "skip"],
            applied: "blocked",
            blocks: MAJOR_QUESTION,
          });
          if (!asked.ok) return fail(`the question could not be parked: ${asked.error}`);
          return { status: "waiting", reason: asked.value.question, questionId: asked.value.id };
        }
      }
      if (!has("@decocms/blocks"))
        return fail(
          `${bt.branch} does not depend on @decocms/blocks: there is no v7 site to upgrade`,
        );
      const env = commandEnv(join(tree.path, "..", ".home"), join(tree.path, "..", ".cache"));
      const run = deps.run ?? runProcess;
      const sh = async (argv: string[], cwd: string) => {
        const r = await run(argv, { cwd, env, signal, timeoutMs: COMMAND_TIMEOUT_MS });
        return r.exit === 0
          ? null
          : `\`${argv.join(" ")}\` ${r.exit === null ? "did not finish" : `exited ${r.exit}`}: ${(r.err || r.out).trim().slice(-1200)}`;
      };
      const commit = async (msg: string) => {
        const a = await tree.git("add", "-A");
        const st = a.exit === 0 ? await tree.git("diff", "--cached", "--name-only") : a;
        if (st.exit !== 0) return `git add failed: ${said(st)}`;
        const vendored = st.out.split("\n").find((p) => /(^|\/)node_modules\//.test(p));
        if (vendored)
          return `the commit would hold installed dependencies (${vendored}): .gitignore misses node_modules`;
        if (!st.out.trim()) return `nothing changed for "${msg}"`;
        const c = await tree.git(
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--no-verify",
          "-q",
          "-m",
          msg,
        );
        return c.exit === 0 ? null : `git commit failed: ${said(c)}`;
      };

      // ---- the pinned packages, then the script at the tag they name ------------------------------------
      const installed = await sh([...add, ...V8_PACKAGES], tree.path);
      if (installed) return fail(installed);
      const version = readJson<Json>(
        join(tree.path, "node_modules", "@decocms", "blocks", "package.json"),
      )?.version;
      if (!recorded && !/^8\.\d+\.\d+$/.test(String(version)))
        return fail(
          `@decocms/blocks installed as ${version ?? "nothing"}, not a v8 release: no script tag matches it`,
        );
      const deps8 = await commit(`chore: the v8 packages (${V8_PACKAGES.join(", ")})`);
      if (deps8) return fail(deps8);
      const tag = ref(`blocks-v${version}`);
      const clone = join(tree.path, "..", "blocks-ref");
      const cloned = await sh(
        ["git", "clone", "-q", "--depth", "1", "--branch", tag, BLOCKS, clone],
        tree.path,
      );
      if (cloned) return fail(cloned);
      const sha = (await run(["git", "rev-parse", "HEAD"], { cwd: clone, env, signal })).out.trim();
      if (recorded && recorded !== `${tag}@${sha}`)
        return fail(
          `the recorded script ${recorded} is now ${tag}@${sha}: the tag moved, and a person decides which to run`,
        );
      const scriptRef = `${tag}@${sha}`;
      // Before it runs: a resume reuses this one, and never resolves the tag again.
      patchState(
        dir,
        ["framework"],
        (s) => {
          s.framework = { ...(s.framework ?? {}), from: 7, to: UPGRADE_TO, scriptRef };
        },
        "framework-upgrade",
      );
      const ready = await sh(["bun", "install"], clone);
      if (ready) return fail(ready);
      const argv = [
        "bun",
        join(clone, SCRIPTS, "main.ts"),
        "--root",
        tree.path,
        "--vtex-invoke",
        String(vtexInvoke),
      ];
      const r = await run(argv, { cwd: tree.path, env, signal, timeoutMs: COMMAND_TIMEOUT_MS });
      if (r.exit !== 0)
        return fail(
          `\`bun ${SCRIPTS}/main.ts\` ${r.exit === null ? "did not finish" : `exited ${r.exit}`}; nothing was pushed: ${(r.err || r.out).trim().slice(-1500)}`,
        );
      writeFileSync(report, r.out);
      if (!leftToDo(r.out))
        return fail(
          `the script's report has no "Left to do" this step can count (saved to ${report}): nothing was pushed`,
        );
      const ran = await commit(`chore: run the v7-to-v8 migration\n\n${scriptRef}`);
      if (ran) return fail(ran);
      const head = (await tree.git("rev-parse", "HEAD")).out.trim();
      // Third-party output nobody reviewed: never pushed straight to a default branch (`branch-tree.ts`).
      const pub = await tree.publish({ by: "the upgrade script" });
      if (pub.status !== "pushed") return pub;
      return { status: "upgraded", scriptRef, commit: head, cards: [], deferred: [] };
    },
  );
  if (out.status !== "upgraded") return end(out);

  // ---- the report's work as cards -------------------------------------------------------------------
  const items = leftToDo(existsSync(report) ? readFileSync(report, "utf8") : "");
  if (!items) return failed(`${report} cannot be read as the script's report: no card was filed`);
  const deferred = [
    "the v8 build gate (deco schema, content, check; typecheck and build) runs in build-green, which the run goes back to",
    "the TanStack router and start versions against @decocms/tanstack (`parity deps`): a card",
  ];
  const extra: LeftItem[] = [
    {
      step: "scripts",
      subject: "package.json",
      message: "run `parity deps` and apply the versions it prints",
    },
  ];
  if (content === "hosted") {
    extra.push({
      step: "content",
      subject: ".deco/blocks",
      message: "switch to hosted content: needs DECO_SITE and DECO_SITE_TOKEN",
    });
    deferred.push(
      "hosted content: the content stays bundled until a card switches it, with the site token",
    );
    emitEvent(dir, "decision", {
      ...{ surface: "framework-upgrade", by: "framework-upgrade", reversible: true },
      decision: "content: bundled",
      why: "the switch to hosted content needs the site token, which the upgrade step does not hold: a card",
    });
  }
  const folder = join(dir, "qa", FOLDER);
  mkdirSync(folder, { recursive: true });
  const all = [...items, ...extra];
  const pages = (loadPlan(dir)?.pages ?? []).filter((p) => p.status !== "skipped");
  if (!pages.length)
    deferred.push(
      "the cards name no page: the plan has none in scope, so no page's loop takes them until it does",
    );
  const issues = all.map((i, n) => ({
    id: `framework-upgrade:${n + 1}`,
    page: pageOf(i.subject, pages) ?? undefined,
    severity: i.step === "invoke" || i.step === "scaffold" ? "high" : "medium",
    category: "functional",
    check: `framework-upgrade:${i.step}`,
    summary: `${i.message} — ${i.subject}`,
    details: `From the v7-to-v8 script's report (${out.scriptRef}): ${i.step} · ${i.subject}: ${i.message}`,
    evidence: [{ kind: "console", path: report, label: "the script's report" }],
  }));
  writeFileSync(join(folder, "findings.json"), JSON.stringify({ issues }, null, 2));
  writeFileSync(
    join(folder, "routes.json"),
    JSON.stringify(
      Object.fromEntries(
        all.map((i, n) => [`framework-upgrade:${n + 1}`, { kind: i.step, route: routeOf(i.step) }]),
      ),
    ),
  );
  const cards = addCards(dir, join(folder, "findings.json"), "", Number(state.round) || 0, FOLDER);
  return end({ ...out, cards, deferred });
}

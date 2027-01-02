/**
 * Target registry. A target is its playbook plus, optionally, how to write a starter theme.
 *
 * Adding a target used to mean adding a string here — but theme generation was hardcoded to one
 * target in `commands/migrate.ts`, so `--target faststore-next` and `--target tanstack-deco`
 * silently produced no theme at all while `--target faststore` produced one (issue #309). The
 * declaration lives here now, so a target either declares a theme or visibly does not, and no
 * caller can skip one by omission.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { skill } from "../../llm/skill.ts";
import type { ThemeBundle } from "../../types/migrate.ts";
import { setStoreId } from "../vtex/public-commerce.ts";
import { buildFastStoreNextTheme } from "./faststore-next.ts";
import { buildFastStoreTheme } from "./faststore-v4.ts";
import { buildTanstackDecoTheme, setWorkerIdentity } from "./tanstack-deco.ts";

export interface TargetTheme {
  /** Output filename inside the migrate run dir. */
  filename: string;
  build: (theme: ThemeBundle) => string;
}

export interface Target {
  /** Canonical id: what a UI offers and `.parity/intake.json` records. Aliases in `TARGETS` resolve to it. */
  id: string;
  label: string;
  playbook: string;
  /** Absent = this target has no deterministic starter theme. Say why in a comment when so. */
  theme?: TargetTheme;
  /**
   * The target normally keeps the commerce platform's own login (FastStore uses the IO login and
   * checkout). A `site-code` prod login becoming `platform` there is the expected shape of the
   * migration, so `login-flow` reports it as info instead of a defect.
   */
  platformLogin?: boolean;
  /**
   * How `template-bootstrap` scaffolds a repository with no code yet (`phases/repo-setup.md`): the
   * template whose tree is copied (its current default branch, not `--template`, so each migration inherits its
   * latest fixes), and where the starter theme lands in it. It may be a private repository: the GitHub credential
   * the run copies with needs read access to it. Absent = this target has no template to copy.
   */
  bootstrap?: {
    template: string;
    themeAt: string;
    /**
     * Where the copy names the store's VTEX account, set to the one the detection found (`migrate/vtex/public-commerce.ts`).
     * Absent: the target reads its account from somewhere the copy does not write.
     */
    account?: {
      file: string;
      set: (
        text: string,
        account: string,
      ) => { text: string; changed: boolean } | { error: string };
    };
  };
  /** Framework major this target emits (`tanstack-deco`: @decocms/blocks 8). Absent: not versioned. */
  frameworkMajor?: number;
  /** What the hub's `workflows` step does for this target (`hub/workflows.ts`). Absent: it has nothing to do. */
  workflows?: TargetWorkflows;
  /**
   * A mechanical transpiler from a source kind to this target (`phases/transpile.md`), run once in the target
   * checkout by the hub's transpile step. A source with no entry goes straight to porting.
   */
  transpilers?: Record<string, Transpiler>;
  /**
   * The CMS outside the repository that holds the pages' content, which the hub's `content` step fills through
   * `cms-writer`. Absent = the content is in the repository (decofiles), and the step has nothing to write.
   */
  cms?: "vtex-cms";
  /**
   * How a live-only run's content reaches this target, with no source repository to copy it from: `decofiles` = the
   * hub's `content` step writes what the capture saw as `.deco/blocks/*.json` on the migration branch
   * (`hub/content-decofiles.ts`). Absent = such a run has no content writer for this target, and says so.
   */
  liveContent?: "decofiles";
  /**
   * How the hub serves a checkout of this target itself, for a run where nothing deploys one (`hub/preview-run.ts`).
   * Absent = the hub cannot serve it, and says so where a preview was needed.
   */
  preview?: TargetPreview;
  /**
   * The files every port of a section writes (#1078), so that two ports landed in parallel both change them: the hub
   * lands both by code (`hub/porting-git.ts`). Absent = a conflict on any file is a conflict, and the port is redone.
   */
  landing?: TargetLanding;
}

interface TargetLanding {
  /**
   * Line lists a port only adds to (an import and one entry per section): where both sides only added lines, both
   * are kept, the same import or key once. A side that changed or removed a line is still a conflict.
   */
  registries: string[];
  /**
   * Written by a generator from the tree, and committed: never merged, made again on the landed tree before the
   * gates judge it. `run` = its command line, with the target's package manager.
   */
  generated?: { files: string[]; run: (pm: string) => string };
}

/**
 * A production build, never a dev server: what is compared or measured has to render as it will be served, and a
 * dev server renders client-side what production serves from the server, which the checks answer `inconclusive` on.
 */
export interface TargetPreview {
  /** A host deploys each push of this target by itself: the hub reads that deploy and starts nothing. */
  hostDeploys: (state: Record<string, unknown> & { target?: { hosting?: unknown } }) => boolean;
  /**
   * From the checkout's `package.json` scripts: the script that builds it, and the command that serves the build on
   * `port`, bound to loopback. Generic code never picks these by name: a script it does not recognise is a reason.
   */
  serve: (
    scripts: Record<string, string>,
  ) => { build: string; start: (port: number) => string[] } | { reason: string };
}

export interface TargetWorkflows {
  /** Is this checkout already this target's tree? A source tree before its transpiler is not. */
  detect: (dir: string) => boolean;
  /** Files of `.github/workflows/` this target must never have: something else deploys it. */
  forbidden: string[];
  /** The deploy's own identity, set to the site's slug. Absent: the target has none to set. */
  identity?: {
    file: string;
    set: (text: string, site: string) => { text: string; changed: boolean } | { error: string };
  };
  /** Hosted by the `deployer` agent on the deco control plane, when `target.hosting` says so. */
  hostedBy?: "deployer";
}

export interface Transpiler {
  /** What the event and the commit call it. */
  name: string;
  /** Run in order, in the target checkout; the first that fails ends the step. */
  commands: TranspilerCommand[];
}

export interface TranspilerCommand {
  argv: string[];
  /**
   * The one non-zero exit that means "it wrote the tree and left findings for a person", and the file in the tree
   * that it wrote them to. Only that exit, and only with the target's tree and that file there, goes on; the
   * findings are recorded, so the run never reads as a clean transpile. Every other non-zero exit is a failure.
   */
  findings?: { exit: number; report: string };
}

/**
 * The `@decocms/blocks-cli` the hub's transpile step runs, pinned: an unpinned `npx` takes whatever is latest that
 * day, and two runs over the same cut would transpile differently. Its exit codes (`findings` below) are read from
 * this version's `scripts/migrate.ts`: re-read them when moving it.
 */
export const BLOCKS_CLI_VERSION = "7.90.2";

/**
 * The one place the v8 package versions are pinned. `^8.4` is a floor, not a
 * preference: `8.0.0` is an accidental v7 build, and the v7-to-v8 migration
 * script refuses anything older. Read by the orchestrator and the version check.
 */
export const DECO_V8_VERSIONS = {
  "@decocms/blocks": "^8.4",
  "@decocms/tanstack": "^8.4",
  "@decocms/apps-vtex": "^8.4",
  "@decocms/compat-v7": "^8.4",
} as const;

/** The major `DECO_V8_VERSIONS` pins: a built branch that declares an older `@decocms/blocks` goes through framework-upgrade. */
export const UPGRADE_TO = 8;

const FASTSTORE_V4: Target = {
  id: "faststore-v4",
  label: "FastStore v4 (VTEX)",
  get playbook() {
    return skill("migration-prompt", "target-faststore-v4.md");
  },
  // `@faststore/cli` mandates the `--fs-*` SCSS token contract, so the output is SCSS.
  theme: { filename: "custom-theme.scss", build: buildFastStoreTheme },
  // The playbook: "Drop it in `src/themes/`", replacing the template's example brand theme.
  bootstrap: {
    template: "deco-sites/storefront-faststore",
    themeAt: "src/themes/custom-theme.scss",
  },
  platformLogin: true,
  // The VTEX Headless CMS: the sections are in the repository, what they say is in the Content Platform.
  cms: "vtex-cms",
  // FastStore's own hosting builds a preview of every pull request. `@faststore/cli` serves its build from a
  // generated `.faststore/` tree whose port flags this file has not verified, so the hub does not guess one.
  preview: {
    hostDeploys: () => true,
    serve: () => ({ reason: "faststore-v4 previews come from FastStore's own hosting" }),
  },
  // No `landing`: nothing here shows its registries as lists a port only adds lines to. Its playbook's components
  // map is one object literal (`{ MySection }`) and its whitelists sorted JSON arrays, where an addition edits a
  // neighbouring line; and whether what `faststore generate` writes is committed is not on record.
};

/** `next start` on the build `next build` wrote, as the template's own `start` script runs it. */
function nextStart(scripts: Record<string, string>) {
  // Anywhere in the script: the deco Next template generates its content first (`yarn generate && next build`).
  if (!/(^|\s)next build(\s|$)/.test(scripts.build ?? ""))
    return { reason: `its build script does not run \`next build\`: ${scripts.build ?? "none"}` };
  if (!/^next start(\s|$)/.test(scripts.start ?? ""))
    return { reason: `its start script is not \`next start\`: ${scripts.start ?? "none"}` };
  // The binary itself, not the script: a port written into the script would win over one appended to it.
  return {
    build: "build",
    start: (port: number) => [
      ...["node_modules/.bin/next", "start", "--port", String(port)],
      ...["--hostname", "127.0.0.1"],
    ],
  };
}

/** `vite preview` on what `vite build` wrote; `--strictPort`, so a taken port fails instead of moving. */
function vitePreview(scripts: Record<string, string>) {
  if (!/(^|\s)vite build(\s|$)/.test(scripts.build ?? ""))
    return { reason: `its build script does not run \`vite build\`: ${scripts.build ?? "none"}` };
  if (!/^vite preview(\s|$)/.test(scripts.preview ?? ""))
    return { reason: `it has no \`vite preview\` script: ${scripts.preview ?? "none"}` };
  return {
    build: "build",
    start: (port: number) => [
      ...["node_modules/.bin/vite", "preview", "--port", String(port), "--strictPort"],
      ...["--host", "127.0.0.1"],
    ],
  };
}

const FASTSTORE_NEXT: Target = {
  id: "faststore-deco-file",
  label: "FastStore + decofile",
  get playbook() {
    return skill("migration-prompt", "target-faststore-deco-file.md");
  },
  theme: { filename: "theme.css", build: buildFastStoreNextTheme },
  // A Tailwind `@theme` block to merge into the template's own, by a porter: put beside it, imported by nothing,
  // so the template builds as it is until then.
  bootstrap: {
    template: "deco-sites/faststore-next-template",
    themeAt: "src/styles/starter-theme.css",
    // Commerce is the store's public APIs, keyed by its account alone: no secret to ask for.
    account: { file: "discovery.config.js", set: setStoreId },
  },
  platformLogin: true,
  // Its content is decofiles in the repository: a VTEX IO store seen only from outside still gets its pages.
  liveContent: "decofiles",
  // Nothing in the template deploys it: the hub serves `next start` on loopback.
  preview: { hostDeploys: () => false, serve: nextStart },
  // Its playbook's "Where components go": a section is an import and an entry in each of the first two, and
  // `generate` (`deco schema`) writes the third, which `check:deco` holds to the tree.
  landing: {
    registries: [".deco/index.ts", "src/sdk/deco/sections.ts"],
    generated: { files: [".deco/schema.gen.json"], run: (pm) => `${pm} run generate` },
  },
};

/** How each package manager runs a dependency's binary. */
const RUNNER: Record<string, string> = { bun: "bunx", pnpm: "pnpm exec", yarn: "yarn", npm: "npx" };

const TANSTACK_DECO: Target = {
  id: "tanstack-deco",
  label: "deco on TanStack Start",
  get playbook() {
    return skill("migration-prompt", "target-tanstack-deco.md");
  },
  frameworkMajor: 8,
  theme: { filename: "theme.css", build: buildTanstackDecoTheme },
  // As faststore-deco-file: a starting point to reconcile with the template's tokens, not a file to drop in.
  bootstrap: {
    template: "deco-sites/storefront-tanstack",
    themeAt: "src/styles/starter-theme.css",
  },
  // The deco control plane deploys these sites: its webhook builds each push, its builder runs `wrangler deploy`
  // with the site's own resources. A deploy workflow would deploy the same worker a second way.
  workflows: {
    detect: (dir) => existsSync(join(dir, "wrangler.jsonc")),
    forbidden: ["deploy.yml", "preview.yml", "sync-secrets.yml"],
    identity: { file: "wrangler.jsonc", set: setWorkerIdentity },
    hostedBy: "deployer",
  },
  // The control plane deploys every push once the deployer hosted the site; before that, or when the contract
  // kept hosting out, the hub serves the worker build itself (`vite preview` runs it in workerd, as deployed).
  preview: { hostDeploys: (state) => state.target?.hosting === "start", serve: vitePreview },
  // Its playbook's "Add a section" (blocks 8): an entry in `.deco/index.ts` and one in `src/views.ts`, then
  // `deco schema`, through the lockfile's runner as the v8 migration's scripts run it (`deco-v8` script-steps).
  landing: {
    registries: [".deco/index.ts", "src/views.ts"],
    generated: {
      files: [".deco/schema.gen.json"],
      run: (pm) => `${RUNNER[pm] ?? "npx"} deco schema`,
    },
  },
  transpilers: {
    // `generate` is part of it: typecheck against stale `.deco/*.gen.*` reads like a transform bug.
    "deco-fresh": {
      name: "deco-migrate",
      commands: [
        {
          argv: [
            ...["npx", "-y", "-p", `@decocms/blocks-cli@${BLOCKS_CLI_VERSION}`],
            ...["deco-migrate", "--verbose"],
          ],
          // Without `--strict`, exit 2 is either a layout it refuses before writing anything (no target tree:
          // still a failure) or its smoke test failing after the tree and MIGRATION_REPORT.md were written. In the
          // second it skips its own install and generate, which the next two commands do. 1 is a crash.
          findings: { exit: 2, report: "MIGRATION_REPORT.md" },
        },
        // deco-migrate installs only when its smoke test passed: `generate` needs the dependencies either way.
        // The lockfile it writes is part of the tree; `node_modules` never is (the step refuses it).
        { argv: ["bun", "install"] },
        { argv: ["bun", "run", "generate"] },
      ],
    },
  },
};

export const TARGETS: Record<string, Target> = {
  // Bare "faststore" stays an alias for v4 (@faststore/cli) — the older,
  // better-established target. The decofile target needs its own explicit
  // key; it must never inherit the bare alias, or every existing
  // `--target faststore` invocation silently starts resolving a different
  // playbook.
  faststore: FASTSTORE_V4,
  "faststore-v4": FASTSTORE_V4,
  "faststore-deco-file": FASTSTORE_NEXT,
  // Deprecated spelling of the same target, kept resolving on purpose.
  // "next" named what this shares with faststore-v4 (both are FastStore);
  // the current name says what separates them, which is where content is
  // authored. Dropping the old key would not just break a typed command —
  // `.parity/migration.json` stores `platform` verbatim, so an in-flight
  // migration would fail to resume against the target it was started on.
  "faststore-next": FASTSTORE_NEXT,
  tanstack: TANSTACK_DECO,
  "tanstack-deco": TANSTACK_DECO,
};

export function getTarget(name: string): Target | undefined {
  return Object.hasOwn(TARGETS, name) ? TARGETS[name] : undefined;
}

/** The pair's transpiler, or why it has none. Pure: the run router reads it to order the phases. */
export function transpilerFor(
  source: string | undefined,
  target: string | undefined,
): { transpiler: Transpiler } | { reason: string } {
  const t = target ? getTarget(target) : undefined;
  if (!source) return { reason: "no source kind is recorded (source.kind)" };
  if (!t) return { reason: `no registered target is recorded (${target ?? "none"})` };
  const transpiler =
    t.transpilers && Object.hasOwn(t.transpilers, source) ? t.transpilers[source] : undefined;
  return transpiler
    ? { transpiler }
    : {
        reason: `no mechanical transpiler exists from ${source} to ${t.id}: every component is ported`,
      };
}

/** The registered target whose checkout this is, by its own `detect`; null = none says so. */
export function detectTarget(dir: string): Target | null {
  const seen = new Set<Target>(Object.values(TARGETS));
  return [...seen].find((t) => t.workflows?.detect(dir)) ?? null;
}

export function getTargetPlaybook(name: string): string | undefined {
  return getTarget(name)?.playbook;
}

/** The starter theme for a target, or null when it declares none. */
export function getTargetTheme(name: string): TargetTheme | null {
  return getTarget(name)?.theme ?? null;
}

export const TARGET_NAMES = Object.keys(TARGETS);

/** Does this target keep the platform's login? Unknown/absent target: no (never guess it expected). */
export function targetUsesPlatformLogin(target: string | undefined): boolean {
  return !!target && TARGETS[target]?.platformLogin === true;
}

/** One entry per target (aliases collapsed), for a picker. `platformLogin`: it keeps the commerce platform's login/checkout. */
export function listTargets(): Array<{ id: string; label: string; platformLogin: boolean }> {
  const seen = new Map<string, Target>();
  for (const t of Object.values(TARGETS)) seen.set(t.id, t);
  return [...seen.values()].map((t) => ({
    id: t.id,
    label: t.label,
    platformLogin: t.platformLogin === true,
  }));
}

/**
 * The `content` step for a target that keeps its content in the repository as decofiles (`faststore-deco-file`), on
 * a run whose only source is the live site: what the capture saw on a VTEX IO store, written as `.deco/blocks/*.json`
 * on the migration branch (`migrate/vtex/decofile.ts` decides what; this file only puts it there).
 *
 * What holds:
 *   - Only a VTEX IO live site, read through its block tree (`blocks.json`). Any other live kind, or a capture that
 *     read no tree, ends `unsourced` and says why: the pages stay `code`, nothing reads as written.
 *   - The files land in a worktree of `origin/<target.branch>` (`branch-tree.ts`), so every porter after this sees
 *     them. The same capture writes the same bytes: a second run commits nothing and publishes nothing.
 *   - What the run cannot know or could not place goes to `content-open.json`, with the page and the block it was
 *     seen at, and so does every section a written page names that the target's `.deco/index.ts` does not register
 *     yet: the page renders without it until a porter registers it under that key.
 *   - Not for components ported under their own names (no row has `sectionKeys`): `content-compose.ts` writes those.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { normPath } from "../migrate/coverage.ts";
import { type PlanPage, loadPlan } from "../migrate/plan.ts";
import {
  type DecofileSet,
  type OpenItem,
  buildDecofiles,
  decofileText,
  registeredSections,
} from "../migrate/vtex/decofile.ts";
import { vtexAccountOf, vtexPublicCommerce } from "../migrate/vtex/public-commerce.ts";
import type { VtexBlock } from "../migrate/vtex/runtime.ts";
import type { MigratedPage } from "../types/migrate.ts";
import { type BranchTree, branchTarget, onMigrationBranch } from "./branch-tree.ts";
import { readJson } from "./data.ts";
import type { Json } from "./page-loop-record.ts";
import { captureOut } from "./plan-step.ts";
import { type Run, said } from "./target-repo.ts";

export const CONTENT_OPEN = "content-open.json";
const BRANCH = "parity/content";

export type DecofileOutcome =
  | { status: "unsourced"; reason: string }
  | {
      status: "written";
      written: string[];
      failed: [];
      declined: [];
      unsourced: string[];
      commit: string | null;
      open: number;
    }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "failed"; reason: string };

/** Where the plan step's capture of the live site is, and what it says of each page. */
export function liveCapture(dir: string, state: Json) {
  const prod = state.source?.prodUrl;
  const host = typeof prod === "string" && URL.canParse(prod) ? new URL(prod).host : "";
  const runDir = join(captureOut(dir), host);
  const capture = host
    ? readJson<{ pages?: MigratedPage[]; contentMap?: Record<string, string> }>(
        join(runDir, "capture.json"),
      )
    : null;
  return { runDir, capture };
}

/**
 * The decofiles the capture gives for `pages`, before anything is written: what this step writes, and what porting
 * reads to decide the section keys first (`section-keys.ts`). `reason`: there is no block tree to read them from.
 */
export function liveDecofileSet(
  dir: string,
  state: Json,
  pages: Array<{ path: string }>,
): { set: DecofileSet; runDir: string } | { reason: string } {
  const kind = state.source?.liveKind;
  if (kind !== "vtex-io")
    return {
      reason: `the live site is ${kind ?? "of no recorded kind (source.liveKind)"}: only a VTEX IO store's block tree is read into decofiles`,
    };
  const { runDir, capture } = liveCapture(dir, state);
  const blocks = readJson<VtexBlock[]>(join(runDir, "blocks.json"));
  if (!blocks?.length)
    return {
      reason: `the capture read no VTEX IO block tree (${join(runDir, "blocks.json")}): the plan step's capture writes it`,
    };
  const wanted = new Set(pages.map((p) => normPath(p.path)));
  const set = buildDecofiles({
    pages: (capture?.pages ?? []).filter((p) => wanted.has(normPath(p.path))),
    blocks,
    images: capture?.contentMap ?? {},
  });
  return { set, runDir };
}

export interface LiveContentInput {
  dir: string;
  state: Json;
  /** The plan's pages in scope. */
  pages: PlanPage[];
  env: NodeJS.ProcessEnv;
  run?: Run;
  signal: AbortSignal;
}

export async function writeLiveDecofiles(a: LiveContentInput): Promise<DecofileOutcome> {
  const { dir, state } = a;
  const live = liveDecofileSet(dir, state, a.pages);
  if ("reason" in live) return { status: "unsourced", reason: live.reason };
  const { set, runDir } = live;
  const missing = a.pages
    .map((p) => p.path)
    .filter((p) => !set.pages.some((w) => normPath(w.path) === normPath(p)));
  if (!set.pages.length)
    return {
      status: "unsourced",
      reason: `no page in scope was seen with a block tree (${missing.join(", ") || "none in scope"})`,
    };
  return publishContent(
    a,
    `content: the live site's pages as decofiles (${set.pages.length} page(s))`,
    async (tree) => {
      const open: OpenItem[] = [...set.open];
      for (const [file, json] of Object.entries(set.files)) {
        mkdirSync(dirname(join(tree.path, file)), { recursive: true });
        writeFileSync(join(tree.path, file), decofileText(json));
      }
      for (const img of set.assets) {
        const from = join(runDir, img.from);
        if (!existsSync(from)) {
          open.push({
            page: null,
            at: img.from,
            what: `the capture's ${img.from} is gone: ${img.to} was not written`,
          });
          continue;
        }
        mkdirSync(dirname(join(tree.path, img.to)), { recursive: true });
        copyFileSync(from, join(tree.path, img.to));
      }
      // A page that names a section nobody registered renders without it: said, page by page, until a porter does.
      const index = join(tree.path, ".deco", "index.ts");
      const known = existsSync(index) ? registeredSections(readFileSync(index, "utf8")) : null;
      const named = [
        ...set.pages.map((p) => ({
          page: p.path as string | null,
          file: p.file,
          keys: p.sections,
        })),
        ...Object.entries(set.files)
          .filter(([f]) => !set.pages.some((p) => p.file === f))
          .map(([f, j]) => ({
            page: null,
            file: f,
            keys: [(j as { __resolveType: string }).__resolveType],
          })),
      ];
      for (const n of named)
        for (const k of [...new Set(n.keys)])
          if (!known?.has(k))
            open.push({
              page: n.page,
              at: n.file,
              what: known
                ? `section ${k} is not registered in .deco/index.ts: port it under that key, or the page renders without it`
                : `no .deco/index.ts in the target: whether ${k} is registered cannot be told`,
            });
      // A component porting decided no section of the content maps (`section-keys.ts`): ported under its own name,
      // so no page here names it.
      for (const c of loadPlan(dir)?.components ?? [])
        if (c.sectionKeys && !c.sectionKeys.length && c.status !== "skipped")
          open.push({
            page: null,
            at: `component ${c.name}`,
            what: `${c.name} maps to no section of the content: it keeps its own name, and no decofile names it`,
          });
      return { written: set.pages.map((p) => p.path), missing, open };
    },
  );
}

/**
 * What both writers of a live-only run share (this one, and `content-compose.ts`): `write` puts its files in a
 * worktree of the migration branch, then the open items are recorded and what changed is committed and published.
 */
export async function publishContent(
  a: LiveContentInput,
  message: string,
  write: (
    tree: BranchTree,
  ) => Promise<{ written: string[]; missing: string[]; open: OpenItem[]; none?: string }>,
): Promise<DecofileOutcome> {
  const { dir, state } = a;
  const t = branchTarget(state.target);
  if ("reason" in t) return { status: "failed", reason: t.reason };
  return onMigrationBranch<DecofileOutcome>(
    {
      dir,
      target: t,
      env: a.env,
      ...(a.run ? { run: a.run } : {}),
      signal: a.signal,
      pr: {
        head: BRANCH,
        phase: "content",
        what: "the decofiles of the live site",
        title: message,
        body: "Written by parity's content step from the capture of the live site.",
      },
    },
    async (tree) => {
      const { written, missing, open, none } = await write(tree);
      // Commerce has no content to write here, but what it cannot reach without a credential is open all the same.
      const account = vtexAccountOf(dir, state);
      if (account)
        for (const what of vtexPublicCommerce(account.account).open)
          open.push({ page: null, at: "commerce", what });
      else
        open.push({
          page: null,
          at: "commerce",
          what: "no VTEX account was detected or recorded: product, listing, search and cart have no store to read from",
        });
      // Porting by slices runs this once per slice, each time for that slice's pages only (#1078): what an earlier run
      // recorded about a page it wrote stays, or every page but the last slice's would lose its gaps from the record.
      // Its lines about registration go: read against an index porting has moved since, they would outlive the port.
      const these = new Set(a.pages.map((p) => normPath(p.path)));
      const earlier = (
        readJson<{ items?: OpenItem[] }>(join(dir, CONTENT_OPEN))?.items ?? []
      ).filter(
        (i) =>
          typeof i.page === "string" &&
          !these.has(normPath(i.page)) &&
          !/^(section \S+ is not registered|no \.deco\/index\.ts in the target)/.test(i.what),
      );
      open.unshift(...earlier);
      writeFileSync(join(dir, CONTENT_OPEN), `${JSON.stringify({ items: open }, null, 2)}\n`);
      if (none) return { status: "unsourced", reason: none };

      const staged = await tree.git("add", "-A");
      if (staged.exit !== 0)
        return { status: "failed", reason: `the decofiles could not be staged: ${said(staged)}` };
      const changed = await tree.git("status", "--porcelain");
      let commit: string | null = null;
      if (changed.out.trim()) {
        const made = await tree.git(
          ...["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", message],
        );
        if (made.exit !== 0)
          return {
            status: "failed",
            reason: `the decofiles could not be committed: ${said(made)}`,
          };
        const pub = await tree.publish();
        if (pub.status !== "pushed") return pub;
        commit = pub.head;
      }
      return {
        status: "written",
        written,
        failed: [],
        declined: [],
        unsourced: missing,
        commit,
        open: open.length,
      };
    },
  );
}

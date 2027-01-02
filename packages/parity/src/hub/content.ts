/**
 * The `content` phase (`skills/migration-orchestrator/phases/content.md`): the pages' content, which a deco source
 * keeps in its decofiles, written into the target's CMS through `cms-writer`, one entry per dispatch. It replaces the
 * by-hand todo the run router gave a person after `build-green`.
 *
 * What holds:
 *   - Skipped, with why, when `cms-content` is off (the intake's `scope.cmsContent: false`, or the capability turned
 *     off), or when the target keeps its content in the repository (no `cms` on its entry in `migrate/targets/`).
 *   - No readable source (no source repo, or no decofile page for a path): said, the page left `code`. A step that
 *     wrote nothing because it found nothing ends `unsourced`, never `written`.
 *   - Order: the CMS snapshot (`cms export --branch main`) before the first write, recorded as `cms.snapshot` and
 *     never taken again; one working branch, recorded as `cms.branchId`, never `main`; then one `cms-writer` per page;
 *     then the read back (`cms status` lists the entry as new or changed, and the entry pulled from the branch answers
 *     the page's path and holds the source's sections, as far as their names can be compared: `compareEntry`); then the
 *     page's status. Publishing to production is not in this file.
 *   - "Never `main`" is a rule of the tools, not of the credential. The organization's CMS token opens the whole
 *     account, and it is in the agent's environment. What holds it: the CLI refuses `main` without `--allow-main`, the
 *     agent is told never to pass it, and the dispatch policy holds a command that would for the owner
 *     (`dispatch-policy.ts`, `cms-publish`). The policy reads the text of shell commands: a script the agent writes to
 *     a file and runs is not read.
 *   - A page with no entry in the CMS: the agent creates nothing, and one question lists all of them. A create reaches
 *     `main` whatever the branch (the CLI copies an entry), so it needs that yes, and the policy lets through only the
 *     create of the page that has it.
 *   - Nothing is written before the contract authorises it (`cms-write` in `autonomy.authorized`) or the owner
 *     answered `write` to the one question that asks. A missing credential or a login only a person can do parks one
 *     question for the whole step, never one per page.
 *   - A field split, renamed or dropped: `decisions: delegated` writes the conservative mapping and logs each as a
 *     delegated `decision`; `owner` parks that page's mapping, also when the agent wrote it anyway, and the other
 *     pages go on.
 *   - A page confirmed by the read back is never dispatched again. Every other try after a first one is told how that
 *     one ended and the entry it left, and diffs before it pushes. A page that failed twice is left `code` with why.
 *   - A written page keeps its status: `done` without a measurement is a person's decision to the run router
 *     (`run-router.ts`, "A person's `done`"), and the page loop that measures it is what closes it.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { budgetVerdict } from "../commands/budget.ts";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { type UsageLine, summarizeUsage } from "../llm/usage.ts";
import { normPath } from "../migrate/coverage.ts";
import { findPage, loadPlan, savePlan } from "../migrate/plan.ts";
import type { SourceProject } from "../migrate/sources/project.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { type Question, parkQuestion, readQuestions } from "../questions.ts";
import { capabilitiesOff } from "../scope/capabilities.ts";
import { inScope, resolveRoutesScope } from "../scope/routes.ts";
import type { OrgTools } from "../server/hub-accounts.ts";
import { writeComposedPages } from "./content-compose.ts";
import { writeLiveDecofiles } from "./content-decofiles.ts";
import { contractGate, contractView } from "./contract.ts";
import { type ConventionsDeps, type ConventionsOptions, worktreeOf } from "./conventions.ts";
import { readEvents, readJson, readJsonl } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { readResult } from "./discovery.ts";
import { type DispatchResult, dispatch } from "./dispatch.ts";
import { gitChildEnv } from "./org-git.ts";
import { type Json, patchState } from "./page-loop-record.ts";
import { AGENT_LIMITS } from "./page-loop-steps.ts";
import type { QuestionCode } from "./question-words.ts";
import { awaitsSlice, slicesOf } from "./slices.ts";
import { said, tools } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

export type Cms = (
  args: string[],
  signal: AbortSignal,
) => Promise<{ exit: number | null; out: string; err: string }>;

export interface ContentDeps extends ConventionsDeps {
  /** `parity cms <args>` on the organization's CMS credential: `cmsProcess` in the hub, a script in tests. */
  cms: Cms;
}

export type ContentOutcome =
  | { status: "skipped" | "unsourced"; reason: string }
  | {
      status: "written";
      written: string[];
      failed: string[];
      declined: string[];
      unsourced: string[];
      /** Decofiles of a live site (`content-decofiles.ts`): the commit, null when the tree had them already. */
      commit?: string | null;
      /** How many items `content-open.json` lists: what the run cannot know or could not place. */
      open?: number;
    }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "limited"; reason: string; resetAt?: string }
  | { status: "failed"; reason: string };

/** The name the contract authorises the writes by, as `create-repo:<repo>` authorises a repository. */
export const CMS_WRITE = "cms-write";
const ASK_WRITE = "content: cms-write";
const ASK_LOGIN = "content: cms login";
const ASK_TOKENS = "content: tokens";
const ASK_CREATE = "content: create the missing entries";
/** Characters of pages that question lists: a question holds 12,000, and a yes covers only what was shown. */
const LISTED = 1000;
const mappingOf = (page: string) => `content: mapping ${page}`;
/** Two failures of a page and it is left `code` with the last reason: the same rule as a step's. */
const MAX_TRIES = 2;

const Mapping = z.array(
  z.object({ from: z.string().min(1), to: z.string().nullable(), why: z.string().min(1) }),
);
const Answer = z.object({
  ok: z.boolean(),
  entry: z.string().nullable(),
  contentType: z.string().nullable().optional(),
  commit: z.string().nullable(),
  signal: z.string(),
  blocked: z.string().nullable(),
  rendered: z.boolean().nullable().optional(),
  login: z.boolean().optional(),
  mapping: Mapping.optional(),
});

/** A section's name, without its path or its field: `site/sections/Hero.tsx` and `Hero.subtitle` are both `Hero`. */
const sectionName = (s: string) => s.split(/[.[]/)[0]?.split("/").at(-1) ?? s;
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

/**
 * Whether a pulled entry is this page's and holds its content: `wrong` when it shows that it is not, `unchecked` for
 * what it cannot show. A section counts as missing only when the target declares one of that name for the content type
 * (`declared`, null = not readable) and no mapping moved it: the porter may have renamed it, and a header or a lazy
 * wrapper of the source is no section of the page's entry. Sections are counted per name, not looked up once: a store
 * page often has the same one several times (four shelves), and an entry with one of them lost three.
 */
function compareEntry(
  data: Json,
  page: { path: string; contentType: string; sections: string[]; truncated?: boolean },
  declared: string[] | null,
  mapping: z.infer<typeof Mapping>,
  /** The owner said "write" to this page's mapping, having read how many of each moved section the source has. */
  approved: boolean,
): { wrong?: string; unchecked: string[] } {
  const unchecked: string[] = [];
  const same = (s: string) => normPath(s).toLowerCase() === normPath(page.path).toLowerCase();
  // A leaf is a plain value, or a locale switch with a value per locale: any locale's counts.
  const slugs = [data.slug, data.seo?.slug]
    .flatMap((v) => strings(v && typeof v === "object" ? [v.defaultCase, v.cases] : v))
    .filter(Boolean);
  if (!slugs.length) {
    // A home or a search page has one entry and no slug. A landing page is found by nothing else.
    if (page.contentType === "landingPage") return { wrong: "has no slug", unchecked };
    unchecked.push("slug");
  } else if (!slugs.some(same))
    return { wrong: `answers ${slugs[0]}, not ${page.path}`, unchecked };

  // A flat list or a keyed collection; an array has a `values` of its own.
  const list: Json[] = Array.isArray(data.sections)
    ? data.sections
    : Object.values(data.sections?.values ?? {});
  const count = (keys: string[]) => {
    const n = new Map<string, number>();
    for (const k of keys) if (k) n.set(k, (n.get(k) ?? 0) + 1);
    return n;
  };
  const has = count(list.map((s) => plain(String(s?.$componentKey ?? ""))));
  // With the declaration unreadable, nothing tells a section the target keeps outside the page (a header in the global
  // entry) from one that was lost, so an empty entry fails rather than passes.
  if (page.sections.length && !has.size && declared === null)
    return { wrong: "has no section", unchecked };
  const known = new Set(declared?.map(plain));
  const wants = count(page.sections.map((s) => plain(sectionName(s))));
  /** Names the entry has none of, and names it has fewer of than the source. */
  const lacks: string[] = [];
  const short: string[] = [];
  for (const name of new Set(page.sections.map(sectionName))) {
    const key = plain(name);
    const want = wants.get(key) ?? 0;
    const got = has.get(key) ?? 0;
    if (got >= want) continue;
    const moved = mapping.some(
      (m) =>
        plain(sectionName(m.from)) === key &&
        (m.to ? plain(sectionName(m.to)) !== key : !/[.[]/.test(m.from.replace(/\.[jt]sx?$/, ""))),
    );
    if (known.has(key) && !moved)
      (got ? short : lacks).push(got ? `${got} of ${want} ${name}` : name);
    else unchecked.push(`section ${name}${got ? ` (${got} of ${want})` : ""}`);
  }
  // A section moved whole into another one: the new name has to be there as many times as the source had of the old
  // one, plus of its own, or the content went nowhere. Several source sections joined into one can be right (two
  // banners made one hero), so only a move of one section into one the target declares fails on the count; a join
  // says its numbers in `unchecked`, and so does a move the owner approved: two equal banners made one hero look the
  // same as a lost banner, and that answer is the only thing that tells them apart.
  const into = new Map<string, { to: string; from: Set<string> }>();
  for (const m of mapping) {
    if (!m.to || /[.[]/.test(m.from.replace(/\.[jt]sx?$/, ""))) continue;
    const to = sectionName(m.to);
    const from = sectionName(m.from);
    if (plain(to) === plain(from)) continue;
    const g = into.get(plain(to)) ?? { to, from: new Set<string>() };
    g.from.add(from);
    into.set(plain(to), g);
  }
  for (const [key, { to, from }] of into) {
    const froms = [...from];
    const named = froms.join(" + ");
    // What the entry still keeps under an old name holds that content too.
    const got = [key, ...froms.map(plain)].reduce((n, k) => n + (has.get(k) ?? 0), 0);
    const want = [key, ...froms.map(plain)].reduce((n, k) => n + (wants.get(k) ?? 0), 0);
    if (!has.has(key)) {
      if (known.has(key) && !lacks.some((l) => plain(l) === key))
        lacks.push(`${to} (${named} moved there)`);
    } else if (got < want) {
      if (known.has(key) && froms.length === 1 && !approved)
        short.push(`${got} of ${want} ${to} (${named} moved there)`);
      else unchecked.push(`section ${named} → ${to} (${got} of ${want})`);
    }
  }
  // The source's composition stops at its first sections (`MAX_SECTIONS_PER_PAGE`): past it, nothing was compared.
  if (page.truncated) unchecked.push(`sections after the first ${page.sections.length}`);
  if (!lacks.length && !short.length) return { unchecked };
  // An empty entry, where the target declares a section the source has: nothing of the page was written.
  if (!has.size) return { wrong: "has no section", unchecked };
  const wrong = [
    lacks.length ? `lacks ${lacks.join(", ")}` : "",
    short.length ? `has ${short.join(", ")}` : "",
  ];
  return { wrong: wrong.filter(Boolean).join("; "), unchecked };
}

/** The sections the target's code declares for a content type: the file `parity cms doctor` reads, the same way. */
function declaredSections(tree: string, contentType: string): string[] | null {
  const pages = join(tree, "cms", "faststore", "pages");
  const wanted = `cms_content_type__${contentType}.jsonc`.toLowerCase();
  const file = existsSync(pages) && readdirSync(pages).find((f) => f.toLowerCase() === wanted);
  if (!file) return null;
  // Scanned, not parsed: it is JSONC. Before `sections` there is only what the type extends.
  const text = readFileSync(join(pages, file), "utf8");
  const at = text.indexOf('"sections"');
  if (at < 0) return null;
  return [...text.slice(at).matchAll(/"#\/components\/([\w-]+)"/g)].map((m) => m[1] as string);
}

/**
 * `parity <verb>` as a child of this process, with the credential the organization gave `agent` and nothing of the
 * machine's: `parity cms` on cms-writer's, `parity catalog` on catalog-migrator's (`catalog.ts`).
 */
export const toolProcess =
  (verb: string, agent: string) =>
  (dir: string, orgTools?: (agent: string) => OrgTools, timeoutMs?: number): Cms =>
  async (args, signal) => {
    const own = orgTools?.(agent);
    if (own && "error" in own) return { exit: null, out: "", err: own.error };
    let env: NodeJS.ProcessEnv;
    try {
      env = gitChildEnv({ ...process.env });
    } catch (e) {
      return { exit: null, out: "", err: (e as Error).message };
    }
    // An `undefined` there means "take the machine's out" (`toolsEnv`), not "leave it".
    for (const [k, v] of Object.entries(own?.env ?? {}))
      if (v === undefined) delete env[k];
      else env[k] = v;
    return runProcess(
      [process.execPath, ...process.execArgv, resolve(process.argv[1] ?? ""), verb, ...args],
      { cwd: dirname(resolve(dir)), env, signal, ...(timeoutMs ? { timeoutMs } : {}) },
    );
  };
/** `parity cms` as a child of this process, with the organization's CMS credential and nothing of the machine's. */
export const cmsProcess = toolProcess("cms", "cms-writer");

export async function runContent(
  o: ConventionsOptions,
  deps: ContentDeps,
): Promise<ContentOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (out: ContentOutcome): ContentOutcome => {
    emitEvent(dir, "content-end", out);
    return out;
  };
  const failed = (reason: string) => end({ status: "failed", reason });
  const gate = contractGate(dir);
  if (gate) return failed(`the content phase did not start: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return failed(`cannot read ${join(dir, "migration.json")}`);
  const plan = loadPlan(dir);
  if (!plan) return failed(`no migration-plan.json in ${dir}`);

  // ---- does this migration have content to write -------------------------------------------------
  let off: string | undefined;
  try {
    off = capabilitiesOff(dir)["cms-content"]?.reason;
  } catch (e) {
    return failed((e as Error).message);
  }
  if (contractView(dir).items.find((i) => i.item === "cms-content")?.value === false)
    off ??= "intake: scope.cmsContent is false";
  if (off) return end({ status: "skipped", reason: `cms-content is off (${off})` });
  const platform = state.target?.platform ?? state.target?.name ?? plan.target.name;
  const target = platform ? getTarget(platform) : undefined;
  if (!target) return failed(`no registered target is recorded (${platform ?? "none"})`);
  const live = /^(live-only|design)$/.test(state.source?.confirmed ?? "");
  // A live-only run has no decofile to copy: the target's own writer puts what the capture saw in the repository.
  const fromLive =
    !target.cms && target.liveContent === "decofiles" && state.source?.confirmed === "live-only";
  if (!target.cms && !fromLive)
    return end({
      status: "skipped",
      reason: `${target.id} keeps its content in the repository: there is no separate CMS to fill`,
    });

  const routes = resolveRoutesScope(dir);
  const scope = routes.state === "valid" ? routes.scope : null;
  // A page of a later slice has no section in the target yet: its content is written after that slice is ported.
  const slices = slicesOf(readEvents(dir));
  const ported = plan.pages.filter(
    (p) =>
      p.status !== "skipped" &&
      !awaitsSlice(plan, slices, p) &&
      (!scope || inScope(normPath(p.path), scope)),
  );
  const pages = ported.filter((p) => p.status !== "done");
  const sourceDir = live
    ? undefined
    : [state.source?.repo, plan.source.dir].find(
        (d): d is string => typeof d === "string" && existsSync(d),
      );
  const project = readJson<SourceProject>(
    join(dir, plan.source.project?.file ?? "source-project.json"),
  );
  const decofileOf = (path: string) => {
    const c = project?.pages?.find((x) => normPath(x.path) === normPath(path));
    return c && sourceDir && existsSync(join(sourceDir, c.file))
      ? { file: join(sourceDir, c.file), sections: c.sections, truncated: c.sectionsTruncated }
      : null;
  };
  /** Left without content: `code` ("awaiting content"), unless it is further along already. */
  const leaveCode = (paths: string[]) => {
    if (!paths.length) return;
    withWriteLock(dir, () => {
      const p = loadPlan(dir);
      if (!p) return;
      for (const path of paths) {
        const row = findPage(p, path);
        if (row && (row.status ?? "pending") === "pending") row.status = "code";
      }
      savePlan(dir, p);
    });
  };
  if (fromLive) {
    // With no section key decided before porting, the components are in the target under names of their own, and the
    // capture's generic sections are not them. A closed page goes too: one of its sections may have been ported since.
    const own = plan.components.length > 0 && !plan.components.some((c) => c.sectionKeys);
    const out = await (own ? writeComposedPages : writeLiveDecofiles)({
      dir,
      state,
      pages: own ? ported : pages,
      env: deps.env,
      ...(deps.run ? { run: deps.run } : {}),
      signal,
    });
    if (out.status === "written") leaveCode(out.unsourced);
    if (out.status === "unsourced") leaveCode(pages.map((p) => p.path));
    return end(out);
  }
  const sourced = pages.filter((p) => decofileOf(p.path));
  const unsourced = pages.filter((p) => !decofileOf(p.path)).map((p) => p.path);
  if (!sourced.length) {
    leaveCode(unsourced);
    const why = !sourceDir
      ? live
        ? `the source is ${state.source?.confirmed}: there is no source repository to read content from`
        : "no source repository is on disk (source.repo, the plan's source.dir)"
      : !project?.pages?.length
        ? "source-project.json lists no CMS page of the source"
        : `no page in scope has a decofile in the source (${unsourced.join(", ") || "none in scope"})`;
    return end({
      status: "unsourced",
      reason: `no content to migrate: ${why}; the pages stay code`,
    });
  }

  // ---- may it write, and can it ----------------------------------------------------------------------
  const questions = readQuestions(dir);
  const last = (blocks: string) => questions.filter((q) => q.blocks === blocks).at(-1);
  const waiting = (q: Pick<Question, "id">, reason: string) =>
    end({ status: "waiting", reason, questionId: q.id });
  const ask = (
    code: QuestionCode,
    blocks: string,
    question: string,
    options: string[],
    why: string,
  ) => {
    const open = last(blocks);
    if (open?.status === "open") return waiting(open, why);
    const q = parkQuestion(dir, {
      code,
      kind: "hard-stop",
      phase: "content",
      question,
      options,
      applied: "blocked",
      blocks,
    });
    if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
    return waiting(q.value, why);
  };
  const authorized: unknown[] = Array.isArray(state.autonomy?.authorized)
    ? state.autonomy.authorized
    : [];
  if (!authorized.includes(CMS_WRITE)) {
    const q = last(ASK_WRITE);
    if (q?.status !== "answered")
      return ask(
        "content-write",
        ASK_WRITE,
        `The content phase would write the content of ${sourced.length} page(s) into the target's CMS, each as a commit on one working branch (never main; publishing stays a person's act in the Admin). The contract does not authorise it (${CMS_WRITE} in autonomy.authorized). Answer "write" to let it, or "skip" to leave the content out.`,
        ["write", "skip"],
        "the contract does not authorise writing to the CMS",
      );
    if (!/^\s*write\b/i.test(q.answer ?? "")) {
      leaveCode(pages.map((p) => p.path));
      return end({
        status: "skipped",
        reason: `${q.id} was answered "${q.answer}": nothing is written to the CMS, and the pages stay code`,
      });
    }
  }
  const loginQuestion = (said: string) =>
    ask(
      "content-login",
      ASK_LOGIN,
      `The CMS refuses the run: ${said.slice(0, 400)}. With an organization, an admin adds or renews its vtex-cms credential under Configurações › Credenciais; without one, a person runs \`parity cms login <account>\` on the hub's machine (it opens a browser). Then answer "retry".`,
      ["retry"],
      "a person must log in to the CMS, or add its credential",
    );
  const credential = o.tools?.("cms-writer");
  if (credential && "error" in credential) return loginQuestion(credential.error);
  const who = await deps.cms(["whoami", "--json"], signal);
  if (who.exit !== 0) return loginQuestion(said(who));

  // ---- the snapshot, then the branch: once each, both recorded ---------------------------------------------
  const cmsState = (): Json => readJson<Json>(join(dir, "migration.json"))?.cms ?? {};
  const record = (patch: Json) =>
    patchState(
      dir,
      ["cms"],
      (s) => {
        s.cms = { ...s.cms, ...patch };
      },
      "content",
    );
  if (!cmsState().snapshot) {
    const out = await deps.cms(["export", "--branch", "main", "--json"], signal);
    let snap: { dir?: unknown; failed?: unknown[] } | null = null;
    try {
      snap = JSON.parse(out.out);
    } catch {}
    // An export with entries it could not read is not a record of what the client had: nothing is written over it.
    if (out.exit !== 0 || typeof snap?.dir !== "string" || snap.failed?.length)
      return failed(`the CMS snapshot was not taken, so nothing was written: ${said(out)}`);
    record({ snapshot: resolve(dirname(dir), snap.dir) });
  }
  let branchId: unknown = cmsState().branchId;
  if (typeof branchId !== "string" || !branchId) {
    const name = `parity migration ${state.target?.repo ?? ""}`.trim().slice(0, 60);
    // Created by a run that died before it recorded the id: the name finds it, and a second is never made.
    const ls = await deps.cms(["branch", "ls", "--json"], signal);
    let found: Array<{ id?: unknown; name?: unknown }> = [];
    try {
      found = JSON.parse(ls.out);
    } catch {}
    if (ls.exit !== 0 || !Array.isArray(found))
      return failed(`the CMS branches cannot be listed: ${said(ls)}`);
    branchId = found.find((b) => b.name === name)?.id;
    if (typeof branchId !== "string") {
      const made = await deps.cms(["branch", "create", name, "--yes", "--json"], signal);
      try {
        branchId = JSON.parse(made.out)?.id;
      } catch {}
      if (made.exit !== 0 || typeof branchId !== "string")
        return failed(`the CMS branch was not created: ${said(made)}`);
    }
    if (branchId === "main")
      return failed("the CMS branch the run found is main, which it never writes");
    record({ branchId });
  }
  const branch = branchId as string;

  // ---- one page at a time ------------------------------------------------------------------------------------
  const records = () => readEvents(dir).filter((e) => e.type === "content-page");
  const t: Json = state.target ?? {};
  if (!t.dir || !t.branch)
    return failed("target.dir and target.branch are not recorded: repo-setup records them");
  const { git } = tools(t.dir, { env: deps.env, run: deps.run }, signal, { untrusted: true });
  const work = mkdtempSync(join(tmpdir(), "parity-content-"));
  const tree = join(work, "tree");
  // The router asks after two failed steps in a row, and the person's "retry" there gives each page its tries back.
  const retry = last("run: content");
  const retriedAt =
    retry?.status === "answered" && /^\s*retry\b/i.test(retry.answer ?? "")
      ? Date.parse(String(retry.ts ?? "")) || 0
      : 0;
  const written: string[] = [];
  const fails: string[] = [];
  const declined: string[] = [];
  const held: Question[] = [];
  /** Pages the target's CMS has no entry for, and nobody was asked about yet. */
  const missing: string[] = [];
  const decline = (path: string, q: Question, what: string) => {
    // An entry an earlier try left (created on `main`, or written on the branch) is not undone by the answer: the
    // question said so, and the record keeps which one it is.
    const left = records()
      .filter((e) => e.page === path && e.entry)
      .at(-1);
    emitEvent(dir, "content-page", {
      ...{ page: path, status: "declined", question: q.id },
      reason: `${q.id} was answered "${q.answer}": ${what}${left ? `; the entry ${left.entry} is left as it is` : ""}`,
      ...(left ? { entry: left.entry, commit: left.commit ?? null } : {}),
    });
    leaveCode([path]);
    declined.push(path);
  };
  try {
    const added = await worktreeOf(git, t.branch, tree);
    if (added.exit !== 0)
      return failed(`no worktree of ${t.branch} for cms-writer's doctor: ${said(added)}`);
    for (const page of sourced) {
      if (signal.aborted) return failed("stopped before every page was written");
      const path = page.path;
      const mine = records().filter((e) => e.page === path);
      const lastRecord = mine.at(-1);
      if (lastRecord?.status === "written" || lastRecord?.status === "declined") {
        (lastRecord.status === "written" ? written : declined).push(path);
        continue;
      }
      // Held on an approval its own call asked for: dispatched again only once it is answered.
      const asked = questions.find((q) => q.id === lastRecord?.question);
      if (lastRecord?.status === "held" && asked?.status === "open") {
        held.push(asked);
        continue;
      }
      const tries = mine.filter((e) => e.status === "failed" && Date.parse(e.ts) >= retriedAt);
      if (tries.length >= MAX_TRIES) {
        fails.push(`${path}: ${tries.at(-1)?.reason ?? ""}`);
        continue;
      }
      const mq = last(mappingOf(path));
      if (mq?.status === "open") {
        held.push(mq);
        continue;
      }
      const approved = mq?.status === "answered" && /^\s*write\b/i.test(mq.answer ?? "");
      if (mq?.status === "answered" && !approved) {
        decline(path, mq, "the mapping is not written");
        continue;
      }
      const cq = questions
        .filter((q) => q.blocks === ASK_CREATE && q.routes?.includes(path))
        .at(-1);
      if (cq?.status === "open") {
        held.push(cq);
        continue;
      }
      const create = cq?.status === "answered" && /^\s*create\b/i.test(cq.answer ?? "");
      if (cq && !create) {
        decline(path, cq, "no entry is created for the page");
        continue;
      }
      // Its run ended before it asked, or the question had no room for it.
      if (!cq && lastRecord?.noEntry) {
        missing.push(path);
        continue;
      }
      // Tokens, as porting reads them: the timeline's reading or the ledger, whichever is higher.
      const limit = Number(readJson<Json>(join(dir, "migration.json"))?.budget?.tokens) || null;
      const ledger = summarizeUsage(readJsonl<Partial<UsageLine>>(join(dir, "llm-usage.jsonl")));
      const counted =
        Number(
          readEvents(dir)
            .filter((e) => e.type === "budget-usage")
            .at(-1)?.used,
        ) || 0;
      const used = Math.max(counted, (ledger.tokens ?? 0) + (ledger.agents.tokens ?? 0));
      if (budgetVerdict(limit, used) === "spent")
        return ask(
          "content-tokens",
          ASK_TOKENS,
          `The migration's token budget is spent (${used} of ${limit}) with the content of ${sourced.length - written.length} page(s) left. Raise budget.tokens, then answer "retry".`,
          ["retry"],
          "the token budget is spent",
        );

      const source = decofileOf(path) as NonNullable<ReturnType<typeof decofileOf>>;
      // Any earlier dispatch may have pushed, one that ended `failed` or `held` too (its turns ran out, the read back
      // did not answer), and only one that was killed leaves no record.
      const resumed = readEvents(dir).some((e) => e.type === "content-dispatch" && e.page === path);
      const pushed = mine.filter((e) => e.entry).at(-1);
      emitEvent(dir, "content-dispatch", { page: path, branch });
      let res: DispatchResult;
      try {
        res = await (deps.dispatch ?? dispatch)(
          {
            dir,
            agent: "cms-writer",
            prompt: [
              skillPart("dispatch", "content", {
                page: path,
                decofile: source.file,
                sections: source.sections
                  .map((s) => `${s.type} (${s.propKeys.join(", ")})`)
                  .join("; "),
                branch,
                decisions: state.autonomy?.decisions === "delegated" ? "delegated" : "owner",
              }),
              ...(resumed
                ? [
                    skillPart("dispatch", "content-resume", {
                      entry: String(pushed?.entry ?? "none recorded"),
                      commit: String(pushed?.commit ?? "none recorded"),
                      ended: lastRecord
                        ? `${lastRecord.status}: ${lastRecord.reason}`
                        : "no record",
                    }),
                  ]
                : []),
              ...(approved && mq
                ? [skillPart("dispatch", "content-approved", { id: mq.id, asked: mq.question })]
                : []),
              ...(create
                ? [skillPart("dispatch", "content-create", { id: cq.id, page: path, branch })]
                : []),
            ].join("\n\n"),
            cwd: tree,
            ...(AGENT_LIMITS["cms-writer"] as { maxTurns: number; maxBudgetUsd: number }),
            task: { phase: "content", page: path, attempt: tries.length + 1 },
            ...(create ? { cmsCreate: path } : {}),
            credential: o.credential,
            tools: o.tools,
            approvals: o.approvals,
            signal,
          },
          { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
        );
      } catch (e) {
        return failed(`cms-writer could not be dispatched: ${(e as Error).message}`);
      }
      const pageEnd = (status: string, reason: string, more: Json = {}) => {
        emitEvent(dir, "content-page", {
          ...{ page: path, status, reason, dispatchId: res.dispatchId },
          ...more,
        });
        if (status === "failed") {
          fails.push(`${path}: ${reason}`);
          leaveCode([path]);
        }
      };
      if (res.status === "aborted") return failed(`stopped while ${path} was written`);
      if (res.status === "limited" && res.limit === "usage")
        return end({
          status: "limited",
          reason: `cms-writer hit the usage limit on ${path}: ${res.reason ?? ""}`,
          ...(res.resetAt ? { resetAt: res.resetAt } : {}),
        });
      // An approval the agent's call asked for (a write the policy holds): the page waits on it, the others go on.
      if (res.status === "parked" && res.questionId) {
        const q = readQuestions(dir).find((x) => x.id === res.questionId);
        if (q) held.push(q);
        pageEnd("held", res.reason ?? "cms-writer waits for the owner", {
          question: res.questionId,
        });
        leaveCode([path]);
        continue;
      }
      if (res.status !== "done") {
        pageEnd("failed", `cms-writer ${res.status}: ${res.reason ?? "no reason given"}`);
        continue;
      }
      const read = readResult("cms-writer", res.text, Answer);
      if ("reason" in read) {
        pageEnd("failed", read.reason);
        continue;
      }
      const a = read.data;
      if (a.login) {
        pageEnd("held", `the CMS wants a person to log in: ${a.blocked ?? a.signal}`);
        leaveCode([path]);
        return loginQuestion(a.blocked ?? a.signal);
      }
      // Creating reaches `main` at once, so it is the owner's, asked for all such pages together after the last one.
      if (!a.ok && !a.entry && !create && /^\W*no entry\b/i.test(a.blocked ?? "")) {
        missing.push(path);
        pageEnd("held", "the target's CMS has no entry for this page", { noEntry: true });
        leaveCode([path]);
        continue;
      }
      const mapping = a.mapping ?? [];
      // Whatever `ok` says: an agent that wrote a mapping nobody approved took the owner's decision, and a `written`
      // page is never looked at again.
      if (mapping.length && state.autonomy?.decisions !== "delegated" && !approved) {
        const onBranch = a.commit
          ? ` cms-writer wrote it without waiting: it is already on the branch ${branch} (entry ${a.entry ?? "not said"}, commit ${a.commit}), and "leave" does not take it back, so restore that entry before the branch is published.`
          : "";
        // A create reaches `main` at once: the entry stays there, empty, whatever the owner answers here.
        const created =
          create && a.entry
            ? ` The entry ${a.entry} was created for this page as approved in ${cq.id}: it exists on main now, empty and with no route, and "leave" does not remove it; \`parity cms rm --entry ${a.entry} --yes\` does.`
            : "";
        // A section moved whole: how many the source has, because a yes also accepts fewer of it under the new name.
        const inSource = (m: (typeof mapping)[number]) => {
          if (!m.to || /[.[]/.test(m.from.replace(/\.[jt]sx?$/, ""))) return "";
          const key = plain(sectionName(m.from));
          const n = source.sections.filter((s) => plain(sectionName(s.type)) === key).length;
          return n > 1 ? `, ${n} in the source` : "";
        };
        const q = parkQuestion(dir, {
          code: "content-mapping",
          page: path,
          kind: "judgement",
          phase: "content",
          // What an answer leaves behind comes before the list: the chat shows 400 characters of a question and the
          // notification 280, and a list of a few mappings would push it out of both.
          question: `${mapping.length} field mapping(s) of ${path} wait for the owner: the target names these fields differently, and decisions are the owner's.${created}${onBranch} Answer "write" to write all ${mapping.length}, or "leave" to leave this page's content out (the page stays code). The mapping: ${mapping.map((m) => `${m.from} → ${m.to ?? "(no field)"} (${m.why}${inSource(m)})`).join("; ")}.`,
          options: ["write", "leave"],
          applied: "blocked",
          blocks: mappingOf(path),
        });
        if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
        held.push(q.value);
        pageEnd("held", "the field mapping waits for the owner", {
          ...{ question: q.value.id, entry: a.entry, commit: a.commit },
        });
        leaveCode([path]);
        continue;
      }
      if (!a.ok || !a.entry) {
        pageEnd("failed", a.blocked ?? a.signal);
        continue;
      }
      // One entry per page: a second page on the same entry overwrote the first one's content.
      const other = records().find(
        (e) => e.status === "written" && e.page !== path && e.entry === a.entry,
      );
      if (other) {
        pageEnd("failed", `cms-writer wrote ${a.entry}, which already holds ${other.page}`, {
          entry: a.entry,
          commit: a.commit,
        });
        continue;
      }
      // ---- the read back: the entry is on the branch, it is this page's, and it holds the page's sections ----
      // `null` is all `push` can say on a branch: it checks the data plane, which serves only what is published. So
      // it fails nothing here, and the page is recorded with its rendering unchecked.
      if (a.rendered === false) {
        pageEnd("failed", `written as ${a.commit}, and push says it renders nothing: ${a.signal}`, {
          entry: a.entry,
          commit: a.commit,
        });
        continue;
      }
      const status = await deps.cms(["status", "--branch", branch, "--json"], signal);
      let listed: Array<{ id?: unknown; tag?: unknown; contentTypeId?: unknown }> = [];
      try {
        listed = JSON.parse(status.out)?.entries ?? [];
      } catch {}
      const on = Array.isArray(listed)
        ? listed.find((e) => e.id === a.entry && (e.tag === "new" || e.tag === "changed"))
        : undefined;
      if (status.exit !== 0 || !on) {
        pageEnd(
          "failed",
          status.exit !== 0
            ? `the branch could not be read back: ${said(status)}`
            : `cms-writer says ${a.entry} was written, and the branch does not list it as new or changed`,
          { entry: a.entry, commit: a.commit },
        );
        continue;
      }
      const contentType = String(on.contentTypeId ?? a.contentType ?? "");
      const file = join(work, "entry.json");
      rmSync(file, { force: true });
      const pulled = await deps.cms(
        [
          ...["pull", "--content-type", contentType, "--entry", a.entry],
          ...["--branch", branch, "--out", file, "--json"],
        ],
        signal,
      );
      const data = pulled.exit === 0 ? readJson<Json>(file)?.data : undefined;
      const seen = data
        ? compareEntry(
            data,
            {
              ...{ path, contentType, sections: source.sections.map((s) => s.type) },
              truncated: source.truncated,
            },
            declaredSections(tree, contentType),
            mapping,
            approved,
          )
        : null;
      if (!seen || seen.wrong) {
        pageEnd(
          "failed",
          seen
            ? `the entry ${a.entry} on the branch is not this page's content: it ${seen.wrong}`
            : `the entry ${a.entry} could not be pulled back from the branch: ${said(pulled)}`,
          { entry: a.entry, commit: a.commit },
        );
        continue;
      }
      if (state.autonomy?.decisions === "delegated" && !approved)
        for (const m of mapping)
          emitEvent(dir, "decision", {
            ...{ surface: "content", page: path, delegated: true, by: "content" },
            decision: `${m.from} → ${m.to ?? "kept as is"}`,
            why: m.why,
          });
      pageEnd("written", a.signal, {
        entry: a.entry,
        contentType: contentType || null,
        commit: a.commit,
        unchecked: [...seen.unchecked, ...(a.rendered === true ? [] : ["rendering"])],
      });
      written.push(path);
    }
  } finally {
    await git("worktree", "remove", "--force", tree);
    rmSync(work, { recursive: true, force: true });
  }

  leaveCode(unsourced);
  const askedCreate = last(ASK_CREATE);
  if (missing.length && askedCreate?.status === "open") held.push(askedCreate);
  else if (missing.length) {
    let room = LISTED;
    const listed = missing.filter((p, i) => {
      room -= p.length + 2;
      return i === 0 || room >= 0;
    });
    const more = missing.length - listed.length;
    const q = parkQuestion(dir, {
      ...{ code: "content-create", kind: "hard-stop", phase: "content", applied: "blocked" },
      blocks: ASK_CREATE,
      ...{ options: ["create", "leave"], routes: listed },
      question: `The target's CMS has no entry for these ${listed.length} page(s): ${listed.join(", ")}. The platform creates one only as a copy that exists on main at once, empty and with no route there; its route and content stay on the branch ${branch} until a person publishes it. Undoing it means deleting the entry. Answer "create" to create an entry for each and write its content, or "leave" to leave these pages in code.${more ? ` ${more} more page(s) are not listed here and are asked next.` : ""}`,
    });
    if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
    held.push(q.value);
  }
  const open = held.find((q) => readQuestions(dir).find((x) => x.id === q.id)?.status === "open");
  if (open)
    return waiting(
      open,
      `the owner has to answer ${[...new Set(held.map((q) => q.blocks ?? q.id))].join(", ")}; the other pages went on`,
    );
  if (!written.length && fails.length)
    return failed(`no page's content was written: ${fails.join("; ").slice(0, 600)}`);
  if (!written.length)
    return end({
      status: "skipped",
      reason: `the owner left out the content of every page (${declined.join(", ")}): nothing was written, and the pages stay code`,
    });
  return end({ status: "written", written, failed: fails, declined, unsourced });
}

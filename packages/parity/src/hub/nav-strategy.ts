/**
 * The `nav-strategy` phase in the hub (#967 c, #999 a): per route of the plan, a client-side transition (`spa`)
 * or a full reload (`reload`). With `navigation: "as-source"` in the contract, the default, code measures it on
 * production (`nav-source.ts`), and `spa-strategist` only finds the links that go the other way. With `decide` it
 * chooses the modes too. Code checks its answer and records the decision. It replaces the dispatch
 * `skills/migration-orchestrator/phases/porting.md` ("nav-strategy") had
 * an LLM make in a chat.
 *
 * What holds:
 *   - A source with no live site (a new site from a design) has no navigation to keep: `decide` applies, and the
 *     end says so.
 *   - Every route in scope is decided and none outside it. A partial or empty answer is a failure with its
 *     reason and records nothing.
 *   - A decision's home is the page's row in `migration-plan.json` (`navigation`): `porter` and `fixer` read that
 *     file already, and a re-capture keeps it. A row that has one keeps it.
 *   - What has to change (plain `<a>` to a `spa` route, a catch-all that answers 200) becomes cards on the pages it
 *     touches, through the triager's own path. The decision is recorded after they are filed: a run killed in
 *     between asks again and files no card twice, while the other order would lose the cards.
 *   - A card points into `qa/nav-strategy/findings.json`, which every visit writes: the findings of the cards still
 *     open are carried over, and a file one of them holds stays there, with the routes this visit adds.
 *   - "Nothing to change" is said only with a reason, unless the target has no `<a>` at all.
 *   - The agent reads a worktree of the migration branch as origin has it, removed at the end; it writes nothing.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { normPath } from "../migrate/coverage.ts";
import { type PlanPage, loadPlan, savePlan } from "../migrate/plan.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { filterInScope, resolveRoutesScope } from "../scope/routes.ts";
import type { Issue } from "../types/schema.ts";
import { contractGate, runSettings } from "./contract.ts";
import { type ConventionsDeps, type ConventionsOptions, worktreeOf } from "./conventions.ts";
import { readEvents, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { readResult } from "./discovery.ts";
import { type DispatchResult, dispatch } from "./dispatch.ts";
import { fileFindings } from "./go-live-sources.ts";
import { sourceModes } from "./nav-source.ts";
import type { Json } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";
import type { PageLoopDeps } from "./page-loop.ts";
import { ensureBranchPreview } from "./preview-run.ts";
import { queueOf } from "./queue-overlay.ts";
import { awaitsSlice, slicesOf } from "./slices.ts";
import { said, tools } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

/** PROVISIONAL, as `AGENT_LIMITS`: a read of the routes and of the components that hold links. */
const LIMITS = { maxTurns: 40, maxBudgetUsd: 2 };
/** An opening `<a>` tag, for `git grep -E`: `<article>` and `<aside>` are not one. */
const ANCHOR = "<a([[:space:]>]|$)";
/** A client-side link component: `<Link>`, `<NavLink>`, `<ProductLink>`. */
const CLIENT_LINK = "<([A-Z][A-Za-z]*)?Link([[:space:]>]|$)";
/** Under `qa/`: where the findings are kept. */
const FOLDER = "nav-strategy";
/** What the agent's question blocks: how its answer is found again. */
const QUESTION = "nav-strategy: decision";
/** Questions the agent may leave to the owner in a migration: each one costs a dispatch. */
const MAX_QUESTIONS = 5;

const text = z.string().trim().min(1);
/** A file, the routes its links go to, and one page that shows it. */
const Links = z.array(z.object({ file: text, to: z.array(text).min(1), page: text })).default([]);
const Answer = z.object({
  /** The agent's own field for what only the owner decides (`agents/spa-strategist.md`). */
  blocked: z.string().trim().nullish(),
  routes: z
    .array(z.object({ path: text, mode: z.enum(["spa", "reload"]), reason: text }))
    .default([]),
  /** The files with a plain `<a>` to a `spa` route. */
  links: Links,
  /** `as-source` only: the files with a client-side link to a `reload` route. */
  reloads: Links,
  /** Why no link has to change; required when none is listed and the target has some. */
  nothingToChange: z.string().trim().nullish(),
  /** A catch-all route that answers 200 for a path that does not exist. */
  soft404: z.object({ file: text, why: text }).nullish(),
});
type Answer = z.infer<typeof Answer>;

export type NavStrategyOutcome =
  | {
      status: "decided";
      /** Who the modes are from: production as measured, or the agent. */
      by?: "source" | "agent";
      spa: number;
      reload: number;
      cards: string[];
      /** Files with an `<a>` the agent did not name: left as they are, and said. */
      unlisted: string[];
      /** The routes the links were looked at for; absent when this visit did not look. */
      checked?: string[];
      reason?: string;
      dispatchId?: string;
    }
  | { status: "skipped"; reason: string }
  | { status: "waiting"; reason: string; questionId: string; dispatchId?: string }
  | { status: "failed"; reason: string; dispatchId?: string };

export interface NavStrategyDeps extends ConventionsDeps {
  /** `parity <args>`: `parityProcess(dir)` in the hub, a script in tests. */
  parity: PageLoopDeps["parity"];
  /** Serves the migration branch when no candidate is recorded. Default: `ensureBranchPreview`. */
  serve?: typeof ensureBranchPreview;
}

export async function runNavStrategy(
  o: ConventionsOptions,
  deps: NavStrategyDeps,
): Promise<NavStrategyOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  let dispatchId: string | undefined;
  const end = (out: NavStrategyOutcome): NavStrategyOutcome => {
    const full = dispatchId ? { ...out, dispatchId } : out;
    emitEvent(dir, "nav-strategy-end", full);
    return full;
  };
  const failed = (reason: string) => end({ status: "failed", reason });

  const gate = contractGate(dir);
  if (gate) return failed(`nav-strategy did not start: ${gate}`);
  let state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return failed(`cannot read ${join(dir, "migration.json")}`);
  const scope = resolveRoutesScope(dir);
  if (scope.state === "invalid") return failed(`routes.json is invalid: ${scope.reason}`);
  const plan = loadPlan(dir);
  const pages = filterInScope(
    (plan?.pages ?? []).filter((p) => p.status !== "skipped"),
    scope.state === "valid" ? scope.scope : null,
    (p) => p.path,
  ).kept;
  if (!pages.length) return failed("the plan has no page in scope, so there is no route to decide");
  // One page that stands for a template (`/blog/:slug`) is many routes.
  if (pages.length === 1 && !pages[0]?.template)
    return end({ status: "skipped", reason: `the site has a single route, ${pages[0]?.path}` });
  const keep = runSettings(state).navigation === "as-source";
  const prodUrl: string | undefined = state.source?.prodUrl;
  // The plan step may have recorded every mode; whether the links were looked at is in this step's own end.
  // Per route, since a plan that grew has routes whose links nobody looked at. An end from before `checked` was
  // kept names none: with the source's navigation kept and a production URL, it costs one more look, which writes
  // it; otherwise it counts as looked, and a route added since is looked at only when its mode is not recorded.
  const covered = readEvents(dir)
    .filter((e) => e.type === "nav-strategy-end" && Array.isArray(e.checked))
    .at(-1)?.checked as string[] | undefined;
  const looked = covered
    ? pages.every((p) => covered.includes(normPath(p.path)))
    : !keep || !prodUrl;
  if (looked && pages.every((p) => p.navigation))
    return end({
      ...{ status: "decided", ...count(pages), cards: [], unlisted: [] },
      reason: "every route in scope was already decided",
    });
  const t: Json = state.target ?? {};
  if (!t.repo || !t.dir || !t.branch)
    return failed(
      "target.repo, target.dir and target.branch are not all recorded: repo-setup records them",
    );
  // Before the dispatch, not after it: without it the cards cannot be filed, and the answer would be lost.
  // This is the first step that needs the candidate: with nothing deploying the target, the hub serves the branch here
  // as it does for the pages (`served` in run-loop.ts).
  let cand = candidateOf(state);
  if (!cand) {
    const got = await (deps.serve ?? ensureBranchPreview)(dir, { repoDir: t.dir, signal });
    if (!("url" in got))
      return failed(
        `no candidate URL is recorded (parity.preview), and a card names its site. The hub could not serve the migration branch itself: ${"failed" in got ? got.failed : got.refused}`,
      );
    emitEvent(dir, "candidate-recorded", { url: got.url, sha: got.sha, by: "hub-preview" });
    state = readJson<Json>(join(dir, "migration.json")) ?? state;
    cand = got.url;
  }

  let settled: Answer["routes"] | null = null;
  if (keep && prodUrl) {
    const m = await sourceModes({ dir, pages, prodUrl, signal }, deps);
    if ("failed" in m) return failed(m.failed);
    if ("waiting" in m) return end({ status: "waiting", reason: m.reason, questionId: m.waiting });
    settled = m.modes;
  }

  const asked = readQuestions(dir).filter((q) => q.blocks === QUESTION);
  const open = asked.find((q) => q.status === "open");
  if (!settled && open)
    return end({ status: "waiting", reason: `${open.id} is open`, questionId: open.id });

  const run = deps.run ?? ((argv, x) => runProcess(argv, x));
  const { git } = tools(t.dir, { env: deps.env, run }, signal, { untrusted: true });
  const work = mkdtempSync(join(tmpdir(), "parity-nav-"));
  const tree = join(work, "tree");
  try {
    const added = await worktreeOf(git, t.branch, tree);
    if (added.exit !== 0)
      return failed(`no worktree of ${t.branch} for spa-strategist to read: ${said(added)}`);
    const inTree = tools(tree, { env: deps.env, run }, signal, { untrusted: true }).git;
    const grep = (what: string) => inTree("grep", "-lzE", what, "--", "*.tsx", "*.jsx");
    const plain = await grep(ANCHOR);
    const client = settled ? await grep(CLIENT_LINK) : { exit: 0, out: "", err: "" };
    // `git grep` exits 1 when nothing matches, which is an answer; anything else is not.
    for (const g of [plain, client])
      if (g.exit !== 0 && g.exit !== 1)
        return failed(`the target's links cannot be listed: ${said(g)}`);
    const anchors = plain.out.split("\0").filter(Boolean);
    const clientLinks = client.out.split("\0").filter(Boolean);

    emitEvent(dir, "nav-strategy-start", { agent: "spa-strategist", routes: pages.length });
    const platform = t.platform ?? state.platform ?? "unknown";
    const routesOf = (more: (p: PlanPage) => object) =>
      pages
        .map((p) =>
          JSON.stringify({ path: p.path, kind: p.kind, template: p.template, ...more(p) }),
        )
        .join("\n");
    let res: DispatchResult;
    try {
      res = await (deps.dispatch ?? dispatch)(
        {
          dir,
          agent: "spa-strategist",
          prompt: settled
            ? skillPart("dispatch", "nav-as-source", {
                platform,
                routes: routesOf((p) => ({ mode: modeOf(settled, p) })),
                anchors: anchors.join("\n") || "none",
                clientLinks: clientLinks.join("\n") || "none",
              })
            : skillPart("dispatch", "nav-strategy", {
                platform,
                siteProfile: state.siteProfile ?? "unknown",
                prodUrl: prodUrl ?? "none",
                routes: routesOf((p) => ({ decided: p.navigation?.mode })),
                anchors: anchors.join("\n") || "none",
                owner: asked.length
                  ? JSON.stringify(asked.map((q) => ({ asked: q.question, answer: q.answer })))
                  : "none",
              }),
          cwd: tree,
          ...LIMITS,
          task: { phase: "nav-strategy" },
          credential: o.credential,
          tools: o.tools,
          approvals: o.approvals,
          signal,
        },
        { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
      );
    } catch (e) {
      return failed(`spa-strategist could not be dispatched: ${(e as Error).message}`);
    }
    dispatchId = res.dispatchId;
    if (res.status !== "done")
      return failed(`spa-strategist ${res.status}: ${res.reason ?? "no reason given"}`);
    const read = readResult<Answer>(
      "spa-strategist",
      res.text,
      Answer as unknown as z.ZodType<Answer>,
    );
    if ("reason" in read) return failed(read.reason);
    // Measured modes are not the agent's to change: what it says about them is not read.
    const a = settled ? { ...read.data, routes: settled, blocked: null } : read.data;

    if (a.blocked) {
      const question = a.blocked.slice(0, 2000);
      // Each once: an answer that did not settle it would be asked for ever, at the price of a dispatch each time.
      // One asked again in other words is not told from a new one, so the number is bounded too.
      const same = asked.find((q) => words(q.question) === words(question));
      if (same)
        return failed(`${same.id} was answered "${same.answer}", and it still asks: ${question}`);
      if (asked.length >= MAX_QUESTIONS)
        return failed(
          `spa-strategist asked ${asked.length} questions, all answered, and has one more: ${question}. Record "navigation" ({mode, reason}) on the routes' rows of migration-plan.json to settle them`,
        );
      const q = parkQuestion(dir, {
        code: "nav-agent-question",
        ...{ kind: "judgement", phase: "nav-strategy", options: [], applied: "blocked" },
        question,
        blocks: QUESTION,
      });
      if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
      const reason = "spa-strategist left a choice to the owner";
      return end({ status: "waiting", reason, questionId: q.value.id });
    }

    const checked = check(a, pages, { anchors, clientLinks });
    if ("reason" in checked) return failed(`spa-strategist's answer is refused: ${checked.reason}`);
    if (a.soft404 && (await inTree("cat-file", "-e", `HEAD:${a.soft404.file}`)).exit !== 0)
      return failed(`spa-strategist's answer is refused: no file ${a.soft404.file} in the target`);

    const found = checked.links.length || checked.reloads.length || a.soft404;
    const held = found ? openFindings(dir) : [];
    const all = {
      ...checked,
      links: withHeld("links", checked.links, held),
      reloads: withHeld("reloads", checked.reloads, held),
    };
    const issues = found ? issuesOf(a, all, pages[0] as PlanPage, cand) : [];
    issues.push(...held.filter((h) => !issues.some((i) => i.id === h.id)));
    const filed = issues.length
      ? await fileFindings(
          {
            ...{ dir, issues, cand, state, round: Number(state.round) || 0 },
            ...{ source: "nav-strategy", folder: FOLDER },
          },
          deps,
          signal,
        )
      : { cards: [] };
    if ("reason" in filed) return failed(filed.reason);

    const rows = withWriteLock(dir, () => {
      const plan = loadPlan(dir);
      if (!plan) return null;
      const decided = plan.pages.filter((p) => {
        const d = checked.modes.get(normPath(p.path));
        if (d) p.navigation ??= d;
        return !!d;
      });
      savePlan(dir, plan);
      return decided;
    });
    if (!rows) return failed("the plan could not be read again to record the decision");
    const named = new Set(checked.links.map((l) => l.file));
    return end({
      ...{ status: "decided", by: settled ? "source" : "agent" },
      ...{ ...count(rows), cards: filed.cards },
      unlisted: anchors.filter((f) => !named.has(f)),
      // The links of a page a later slice ports are looked at once they exist.
      checked: pages
        .filter((p) => !plan || !awaitsSlice(plan, slicesOf(readEvents(dir)), p))
        .map((p) => normPath(p.path)),
      ...(checked.links.length || checked.reloads.length
        ? {}
        : { reason: a.nothingToChange || "no link of the target has to change" }),
      ...(keep && !settled ? { reason: "no live site to measure: the agent decided" } : {}),
    });
  } finally {
    await git("worktree", "remove", "--force", tree);
    rmSync(work, { recursive: true, force: true });
  }
}

const count = (pages: PlanPage[]) => ({
  spa: pages.filter((p) => p.navigation?.mode === "spa").length,
  reload: pages.filter((p) => p.navigation?.mode === "reload").length,
});

/** A question by its words: the case, the spacing and the punctuation around them do not make another one. */
const words = (q = "") =>
  q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

/** The findings of this phase's cards that are not done, as an earlier visit wrote them. */
function openFindings(dir: string): Issue[] {
  const open = new Set(
    (queueOf(dir, readJson<Json>(join(dir, "migration.json"))) as Json[])
      .filter((c) => c.from === "nav-strategy" && c.status !== "done")
      .map((c) => String(c.id).replace(/@r\d+$/, "")),
  );
  const had = readJson<{ issues?: Issue[] }>(join(dir, "qa", FOLDER, "findings.json"))?.issues;
  return (had ?? []).filter((i) => open.has(i.id));
}

/**
 * This visit's links on top of the open cards': a file one of them holds stays on that card's page with the new
 * routes added, since a second card for it would put two fixers on one file. The files and routes are read back
 * from the finding's own list (`cards` in `issuesOf` writes it).
 */
function withHeld(id: "links" | "reloads", links: Links, held: Issue[]): Links {
  const out: Links = held
    .filter((i) => i.id.startsWith(`nav:${id}:`))
    .flatMap((i) =>
      [...(i.details ?? "").matchAll(/^- (.+?): (.+)$/gm)].map((m) => ({
        ...{ file: m[1] as string, to: (m[2] as string).split(", "), page: i.page as string },
      })),
    );
  for (const l of links) {
    const had = out.find((x) => x.file === l.file);
    if (had) had.to = [...new Set([...had.to, ...l.to])];
    else out.push(l);
  }
  return out;
}

const modeOf = (settled: Answer["routes"] | null, p: PlanPage) =>
  settled?.find((r) => normPath(r.path) === normPath(p.path))?.mode;

type Links = Answer["links"];
type Checked = {
  modes: Map<string, NonNullable<PlanPage["navigation"]>>;
  links: Links;
  reloads: Links;
};

/** The answer against the routes it was asked about and the files that do hold a link. Pure. */
function check(
  a: Answer,
  pages: PlanPage[],
  files: { anchors: string[]; clientLinks: string[] },
): Checked | { reason: string } {
  const asked = new Map(pages.map((p) => [normPath(p.path), p]));
  const modes = new Map<string, NonNullable<PlanPage["navigation"]>>();
  for (const { path, mode, reason } of a.routes) {
    const row = asked.get(normPath(path));
    if (!row) return { reason: `${path} is not a route it was asked about` };
    if (modes.has(normPath(path))) return { reason: `${path} is decided twice` };
    // What is recorded wins over the answer, here too: the links are judged by the decision that holds.
    modes.set(normPath(path), row.navigation ?? { mode, reason });
  }
  const left = pages.filter((p) => !modes.has(normPath(p.path))).map((p) => p.path);
  if (left.length) return { reason: `no decision for ${left.join(", ")}` };

  const has = (mode: string) => [...modes.values()].some((m) => m.mode === mode);
  const out: Checked = { modes, links: [], reloads: [] };
  for (const [name, mode, holders, what] of [
    ["links", "spa", files.anchors, "<a>"],
    ["reloads", "reload", files.clientLinks, "client-side link"],
  ] as const) {
    const links = new Map<string, Links[number]>();
    for (const l of a[name]) {
      if (!holders.includes(l.file)) return { reason: `${l.file} holds no ${what} in the target` };
      const page = asked.get(normPath(l.page))?.path;
      if (!page) return { reason: `${l.file} is on ${l.page}, which is not a route in scope` };
      const not = l.to.find((r) => modes.get(normPath(r))?.mode !== mode);
      if (not) return { reason: `${l.file} links to ${not}, which is not a ${mode} route` };
      // One file is one card's: two pages' fixers on the same file would collide.
      const had = links.get(l.file);
      links.set(l.file, { ...l, page, ...had, to: [...new Set([...(had?.to ?? []), ...l.to])] });
    }
    if (has(mode) && holders.length && !links.size && !a.nothingToChange)
      return {
        reason: `it lists no link to change and does not say why, and ${holders.length} file(s) hold a ${what}`,
      };
    out[name] = [...links.values()];
  }
  return out;
}

/** One card per page and direction, and one for the soft 404, on the first page. */
function issuesOf(a: Answer, checked: Checked, first: PlanPage, cand: string): Issue[] {
  const quote = (f: string) => `'${f.replace(/'/g, "'\\''")}'`;
  const about = { severity: "medium", category: "functional" } as const;
  const cards = (
    links: Links,
    o: {
      id: string;
      details: (files: string) => string;
      find: string;
      says: (n: number, page: string) => string;
    },
  ): Issue[] =>
    [...new Set(links.map((l) => l.page))].map((page) => {
      const mine = links.filter((l) => l.page === page);
      return {
        ...{ id: `nav:${o.id}:${normPath(page)}`, ...about, page, check: "navigation" },
        summary: o.says(mine.length, page),
        details: o.details(mine.map((l) => `- ${l.file}: ${l.to.join(", ")}`).join("\n")),
        verify: `git grep -nE '${o.find}' -- ${mine.map((l) => quote(l.file)).join(" ")}  # expected: no link to a route listed above`,
      };
    });
  const issues = [
    ...cards(checked.links, {
      ...{ id: "links", find: ANCHOR },
      details: (files) => skillPart("dispatch", "nav-links", { files }),
      says: (n, page) =>
        `${n} file(s) shown on ${page} link to SPA routes with a plain <a>: every click reloads the page`,
    }),
    ...cards(checked.reloads, {
      ...{ id: "reloads", find: CLIENT_LINK },
      details: (files) => skillPart("dispatch", "nav-reloads", { files }),
      says: (n, page) =>
        `${n} file(s) shown on ${page} link client-side to routes that reload on production`,
    }),
  ];
  if (a.soft404)
    issues.push({
      ...{ id: "nav:soft-404", ...about, page: first.path, check: "soft-404" },
      summary: `${a.soft404.file} answers 200 for a page that does not exist`,
      details: `${a.soft404.why}\nFile: ${a.soft404.file}`,
      verify: `curl -s -o /dev/null -w '%{http_code}\\n' ${new URL("/parity-no-such-page", cand).href}  # expected: 404`,
    });
  return issues;
}

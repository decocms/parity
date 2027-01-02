/** How a page loop carries out one step: the agent's ceiling and prompt, or the command and what its exit code means. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { WHEN } from "../checks/datalayer-on-action.ts";
import { describeEvent } from "../checks/datalayer-on-load.ts";
import { groupFindings } from "../diff/hotspot-findings.ts";
import { notHeldToProd } from "../diff/pr-delta.ts";
import type { MigrationEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../llm/untrusted.ts";
import { normPath } from "../migrate/coverage.ts";
import { type GroupGap, gapsText } from "../migrate/milestones.ts";
import { pageScoresOfRecord, productsOn } from "../migrate/page-score.ts";
import type { MigrationPlan } from "../migrate/plan.ts";
import { key } from "../migrate/plan.ts";
import { readProdVaries, variesLine, variesOfPage } from "../migrate/prod-varies.ts";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import { discoverRuns } from "../storage/fs.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import type { Json, StepOutcome } from "./page-loop-record.ts";
import { OVERLAY_FILE, queueOf } from "./queue-overlay.ts";
import { parseQueueItem } from "./queue.ts";
import { findingOf } from "./router-input.ts";
import type { Decision, RouterCard } from "./router.ts";
import { idOf } from "./router.ts";
import { captureOf, selfCheckBrief } from "./self-check.ts";
import { sourceRules } from "./source-rules.ts";
import { slugOf } from "./worker.ts";

/**
 * PROVISIONAL: guesses on the low side, not measurements. #911 measures what each agent really needs. An
 * agent that hits one ends `limited`, with its work pushed, and its next attempt resumes the session.
 */
export const AGENT_LIMITS: Record<string, { maxTurns: number; maxBudgetUsd: number }> = {
  triager: { maxTurns: 60, maxBudgetUsd: 3 },
  "card-reviewer": { maxTurns: 30, maxBudgetUsd: 1 },
  fixer: { maxTurns: 100, maxBudgetUsd: 5 },
  fallbacker: { maxTurns: 80, maxBudgetUsd: 4 },
  "perf-optimizer": { maxTurns: 80, maxBudgetUsd: 4 },
  "cms-writer": { maxTurns: 60, maxBudgetUsd: 3 },
  porter: { maxTurns: 120, maxBudgetUsd: 6 },
  builder: { maxTurns: 80, maxBudgetUsd: 4 },
  reviewer: { maxTurns: 30, maxBudgetUsd: 1 },
  qa: { maxTurns: 50, maxBudgetUsd: 2 },
  security: { maxTurns: 40, maxBudgetUsd: 2 },
};

export interface StepContext {
  dir: string;
  state: Json;
  plan: MigrationPlan;
  page: string;
  /** The cards the decision is about, and their rows as the queue has them. */
  cards: RouterCard[];
  rows: Json[];
  events: MigrationEvent[];
  branch: string | null;
  pr?: number;
  /** The PR's current head. */
  sha?: string;
  /** The deploy of the PR's current head; null = none is known. */
  preview?: string | null;
  /** The hub serves `preview` itself, under this key (`preview-run.ts`): what `parity preview up` refreshes. */
  previewKey?: string;
  /** Why there is no preview, when the hub said why. */
  previewWhy?: string;
  /** What `parity summary` printed for the run a triage is about. */
  measured?: string;
  /** The brief's `repo_digest` line (`repo-digest.ts`), for the agents in `DIGEST_TOLD`. */
  repo?: string;
}

/** Far above a real summary (under 1 KB for one page), far below what crowds a brief. */
const MAX_MEASURED = 8_000;
/** Cards named to a triage with where each one stands. */
const MAX_CARDS_TOLD = 60;

/** The findings, their review and their routes: one directory per page and round, because the review's file name is fixed. */
export const issuesFile = (dir: string, page: string, round: number) =>
  join(dir, "qa", `r${round}-${slugOf(page)}`, "triage.json");

/** The branch the loop makes for cards that have no PR. The same cards always get the same one: it is how a later loop finds their work. */
export const branchFor = (cards: RouterCard[]) =>
  `parity/${slugOf(cards.map((c) => `${idOf(c)}${c.mergedAtMs ? `@${c.mergedAtMs}` : ""}`).join("+"))}`;

export const prodOf = (x: Pick<StepContext, "state" | "plan">): string | undefined => x.state.source?.prodUrl ?? x.plan.url;
/** The candidate a page is measured on, as `previews.ts` reads it. */
export const candidateOf = (state: Json): string | undefined =>
  state.parity?.mainReference?.preview ?? state.parity?.preview ?? state.golden?.candUrl;
const candOf = (x: StepContext) => candidateOf(x.state);
const at = (base: string, page: string) => new URL(page, base).href;

/**
 * The command that reads the measurement a triage is about; null when its report is gone. The loop runs it and
 * puts the answer in the brief: a triager has no Bash, and one that was only given the command judged by
 * screenshots and filed nothing.
 */
export function summaryArgs(dir: string, refs: string[]): string[] | null {
  const runId = refs.find((r) => r.startsWith("run:"))?.slice(4);
  const report = discoverRuns(dir, defaultOutput(dir)).find((r) => r.id === runId)?.reportPath;
  const [, output, id] = /^(.*)\/runs\/(.+)\/report\.json$/.exec(report ?? "") ?? [];
  return id ? ["summary", id, "--output", output as string, "--json"] : null;
}

// ---- agents ---------------------------------------------------------------------------------------

/** A card names a component as the plan does, or by the name it has on the live page. */
export const rowOf = (plan: MigrationPlan, name: string | undefined) => {
  const k = name && key(name);
  if (!k) return undefined;
  // The plan's own name first: one row's live name can be another row's name.
  return (
    plan.components.find((c) => key(c.name) === k) ??
    plan.components.find((c) => c.liveName && key(c.liveName) === k)
  );
};

/** Where a card's finding says its defect is: the owner's `Selector:` line, or the command that verifies it. */
function selectorOf(x: StepContext, c: RouterCard): string | undefined {
  const row = x.rows.find((r) => String(r.id ?? r.title) === idOf(c));
  const f = findingOf(x.dir, row?.findings) as Json | undefined;
  const line = /^Selector: (.+)$/m.exec(String(f?.details ?? ""))?.[1];
  const flag = /--selector[= ](?:'([^']+)'|"([^"]+)"|([^\s'"]+))/.exec(String(f?.verify ?? ""));
  return line?.trim() || flag?.[1] || flag?.[2] || flag?.[3];
}

/** The rows the cards are about; a card that names no component may touch any section of its page. */
function rowsOf(page: string, x: StepContext) {
  const named = x.cards.map((c) => c.component);
  const names = named.every(Boolean)
    ? named
    : x.plan.pages.find((p) => normPath(p.path) === normPath(page))?.components;
  const keys = new Set(names?.map((n) => key(n as string)));
  return x.plan.components.filter(
    (c) => keys.has(key(c.name)) || (c.liveName && keys.has(key(c.liveName))),
  );
}

/** What sent it back: a gate's blockers, a command's output, how the last attempt ended. */
function cameBack(d: Extract<Decision, { do: "dispatch" }>, x: StepContext): string[] {
  return d.refs.flatMap((ref) => {
    const id = /^dispatch:(.*)$/.exec(ref)?.[1];
    if (!id) return [];
    const of = x.events.filter((e) => e.id === id);
    const said = of.find((e) => e.type === "review-verdict");
    const end = of.find((e) => e.type === "agent-stop" || e.type === "step-stop");
    const reasons =
      Array.isArray(said?.reasons) && said.reasons.length
        ? said.reasons
        : [end?.reason ?? end?.signal, end?.logUrl && `its log: ${end.logUrl}`];
    return reasons.filter(Boolean).map((r) => `- ${String(end?.step ?? end?.agent ?? id)}: ${r}`);
  });
}
/**
 * Where each card stands, this page's first. `migration.json` says `todo` of a card that merged long ago: the merge is
 * in `queue-sync.json`, and a triager that read only the first left new findings to cards nobody would work on again.
 */
function cardsNow(x: StepContext, page: string): string[] {
  const cards = queueOf(x.dir, x.state).flatMap((raw) => {
    const c = parseQueueItem(raw);
    const mergedAt = (raw as Json | null)?.mergedAt;
    const here = c?.page !== undefined && normPath(c.page) === normPath(page);
    return c
      ? [{ here, id: idOf(c), page: c.page, component: c.component, status: c.status, mergedAt }]
      : [];
  });
  if (!cards.length) return [];
  const order = [...cards.filter((c) => c.here), ...cards.filter((c) => !c.here)];
  const left = order.length - MAX_CARDS_TOLD;
  return [
    "",
    skillPart("dispatch", "cards-now"),
    ...order.slice(0, MAX_CARDS_TOLD).map(({ here: _, ...c }) => `- ${JSON.stringify(c)}`),
    ...(left > 0
      ? [`- and ${left} more, not listed: their status is in ${join(x.dir, OVERLAY_FILE)}`]
      : []),
  ];
}

/** The problem an agent is given, as text: what `shared-findings.ts` looks for a known signature in. */
export const signalsOf = (d: Extract<Decision, { do: "dispatch" }>, x: StepContext): string[] => [
  ...cameBack(d, x),
  // The finding in full: the check's id is in its details, not on the card.
  ...x.rows.map((r) => [r.id, r.title, JSON.stringify(findingOf(x.dir, r.findings))].join("\n")),
  ...(x.measured ? [JSON.stringify(d.facts.issues ?? [])] : []),
];

export function promptFor(d: Extract<Decision, { do: "dispatch" }>, x: StepContext): string {
  const { state, dir } = x;
  const component = x.cards.find((c) => c.component)?.component;
  const row = rowOf(x.plan, component);
  const triage = d.agent === "triager" || d.agent === "card-reviewer";
  const issues = issuesFile(dir, d.page, d.round);
  const before = cameBack(d, x);
  const varies = VARIES_TOLD.has(d.agent)
    ? productionVaries(goldenDir(dir, [d.page]), d.page)
    : null;
  // How many of the page's findings its measurement set aside as production's own variation (`router-input.ts`).
  const setAside = triage && typeof d.facts.setAsideCount === "number" ? d.facts.setAsideCount : 0;
  const waiting = triage && typeof d.facts.waitingCount === "number" ? d.facts.waitingCount : 0;
  const goLive = triage && typeof d.facts.goLiveCount === "number" ? d.facts.goLiveCount : 0;
  const facts: Record<string, unknown> = {
    target_dir: "the current directory",
    plan_path: join(dir, "migration-plan.json"),
    plan_dir: dir,
    source_dir: state.source?.repo ?? null,
    source_file: row?.file,
    prod_url: prodOf(x),
    // With no PR (QA of a page after porting's merge) the page is the candidate's own.
    cand_url: triage || (d.agent === "qa" && !x.pr) ? candOf(x) : x.preview,
    preview_key: triage ? undefined : x.previewKey,
    selector: row?.selector,
    page: d.page,
    pages: d.page,
    routes_file: existsSync(join(dir, "routes.json")) ? join(dir, "routes.json") : undefined,
    // Only a recording that is there: an agent told to pass `--golden` gets a gate that cannot judge (exit 2).
    golden_dir: goldenDir(dir, [d.page]),
    production_varies: varies?.fact,
    ...(triage
      ? {
          stage: state.stage ?? "pages",
          source_root: state.source?.repo ?? null,
          // `target.platform` is what the hub's contract and the CLI's discovery record; `name` the older key. The
          // triager picks its checks by it: with none, a FastStore target is graded as a deco one.
          platform: state.target?.platform ?? state.platform ?? state.target?.name,
          issues_path: issues,
          target_repo: state.target?.repo,
        }
      : {}),
    // Named, so that a container worker gives it back (`container-brief.ts`): `qa file` reads it beside the issues.
    ...(d.agent === "card-reviewer"
      ? { review_path: join(dirname(issues), "card-review.json") }
      : {}),
    ...(x.pr ? { pr_number: x.pr, repo: state.target?.repo } : {}),
    ...(d.agent === "qa"
      ? {
          scope: component ? "component" : "page",
          name: component ?? d.page,
          // The site without this PR: without it, what the page already had is blamed on the PR.
          base_url: x.pr ? candOf(x) : undefined,
        }
      : {}),
    ...(d.agent === "fallbacker" ? { section: component } : {}),
    ...(d.agent === "cms-writer" ? { cms_branch: state.cms?.branchId } : {}),
    base_branch: state.target?.branch,
    branch: x.branch,
  };
  return [
    `target: ${component ? `component=${JSON.stringify(component)} ` : ""}page=${d.page}`,
    ...(d.cards.length ? [`card: ${d.cards.join("+")}`] : []),
    "",
    "## Task brief",
    `Why now: ${d.reason}. Attempt ${d.attempt}.`,
    ...productsLine(dir, d.page),
    ...Object.entries(facts).flatMap(([k, v]) =>
      v === undefined || v === null ? [] : [`${k}: ${v}`],
    ),
    ...(x.repo ? [x.repo] : []),
    ...(x.measured
      ? [
          "",
          "## The measurement",
          skillPart("dispatch", "measured-page", {
            page: d.page,
            score: String(d.facts.score),
            below: gapsText((d.facts.below as GroupGap[] | undefined) ?? []) || "none",
          }),
          ...(d.agent === "triager" ? [skillPart("dispatch", "measured-triage")] : []),
          ...(setAside
            ? [skillPart("dispatch", "measured-set-aside", { count: String(setAside) })]
            : []),
          ...(waiting
            ? [skillPart("dispatch", "measured-waiting", { count: String(waiting) })]
            : []),
          ...(goLive ? [skillPart("dispatch", "measured-go-live", { count: String(goLive) })] : []),
          UNTRUSTED_DATA_RULE,
          // The page's own issues first: `run` is about every page of the run, and is what a cut may take. The ids
          // set aside name the page's path, which the page chose: inside the frame.
          wrapUntrusted(
            "measurement",
            `issues_of_this_page: ${JSON.stringify(d.facts.issues ?? [])}\n${
              setAside ? `set_aside_production_varies: ${JSON.stringify(d.facts.setAside)}\n` : ""
            }${waiting ? `waiting_for_other_pages: ${JSON.stringify(d.facts.waiting)}\n` : ""}${
              goLive ? `judged_at_go_live: ${JSON.stringify(d.facts.goLive)}\n` : ""
            }run: ${x.measured}`.slice(0, MAX_MEASURED),
          ),
        ]
      : []),
    ...(triage ? cardsNow(x, d.page) : []),
    ...(x.rows.length
      ? [
          "",
          "Findings (each one in full in the file after `findings`, under its id):",
          ...x.rows.map(
            (r) => `- ${JSON.stringify({ ...r, findings: r.findings && join(dir, r.findings) })}`,
          ),
        ]
      : []),
    ...(!triage && x.rows.some((r) => r.from === "owner")
      ? ["", skillPart("dispatch", "owner-request")]
      : []),
    ...(!triage && x.rows.some((r) => r.from === "go-live-list")
      ? ["", skillPart("dispatch", "go-live-task")]
      : []),
    ...(d.agent === "qa" && d.facts.noChange ? ["", skillPart("dispatch", "not-there")] : []),
    ...(before.length ? ["", "What came back from the last attempt:", ...before] : []),
    "",
    `Conventions (target repo): ${JSON.stringify(state.conventions?.rules ?? [])}`,
    `Gates (target repo): ${JSON.stringify(state.conventions?.gates ?? [])}`,
    // Its own gate compares what it serves with a baseline of the deployed site: a difference in how
    // the two are served must not stop a good fix before the hub's gate sees it.
    ...(d.agent === "fixer"
      ? ["", skillPart("dispatch", "fixing", { base: state.target?.branch ?? "the base branch" })]
      : []),
    ...(varies?.part ?? []),
    ...(d.agent === "fixer" ? sourceRules(state, x.plan, rowsOf(d.page, x)) : []),
    ...(d.agent === "fixer" ? ["", fixerSelfCheck(d, x, row)] : []),
    ...(x.pr && !triage ? [`The branch already has PR ${x.pr}: do not open another one.`] : []),
  ].join("\n");
}

/**
 * The agents that port, judge or card a page against production (the porter's brief is `porting.ts`'s). The triager
 * too: what it does not card is what nobody fixes, and what it cards for a rotating banner is a fixer sent to chase it.
 */
const VARIES_TOLD = new Set(["fixer", "qa", "triager"]);
/** The agents that open the target's code: they get its digest (`repo-digest.ts`) instead of rereading its files. */
export const DIGEST_TOLD = new Set(["fixer", "qa", "reviewer"]);

/**
 * Production's own variation on `page` (#908): the fact for the brief, and the part that says what to do with it
 * when a region varies or the page is unsteady. A page nobody measured gets the fact "not checked" and no part: it
 * must not read as one that does not vary.
 */
export function productionVaries(
  golden: string | undefined,
  page: string,
): { fact: string; part: string[] } {
  if (!golden)
    return { fact: "not checked: there is no recording of production for this page", part: [] };
  const v = readProdVaries(golden);
  const states = new Set(variesOfPage(v, page).map((p) => p.state));
  return {
    fact: variesLine(v, page),
    part: [
      ...(states.has("varies") ? ["", skillPart("dispatch", "production-varies")] : []),
      ...(states.has("unsteady") ? ["", skillPart("dispatch", "production-unsteady")] : []),
    ],
  };
}

/**
 * What production pushes to `dataLayer` when these pages load and when a visitor acts on them, for who ports them: one page per kind, from what the
 * recording says of itself (`PageVaries.events` and `actions`; the recording itself is too big to open for a brief). Nothing when it
 * holds none. The names are the page's own text, so they go inside the untrusted frame.
 */
export function pageEvents(dir: string, pages: Array<{ path: string; kind: string }>): string[] {
  const kinds = [...new Map([...pages].reverse().map((p) => [p.kind, p])).values()].reverse();
  const lines = kinds.slice(0, MAX_KINDS_TOLD).flatMap(({ path, kind }) => {
    const on = variesOfPage(readProdVaries(goldenDir(dir, [path])), path);
    // The viewports push the same as a rule; an event only one of them has is told too.
    const events = new Map(on.flatMap((v) => (v.events ?? []).map((e) => [e.event, e])));
    const acts = new Map(
      on.flatMap((v) =>
        (v.actions ?? []).flatMap((a) =>
          a.events.map((e) => [`${a.action} ${e.event}`, `- ${WHEN[a.action]}: ${describeEvent(e)}`]),
        ),
      ),
    );
    const told = [...[...events.values()].map((e) => `- ${describeEvent(e)}`), ...acts.values()];
    return told.length ? [`${kind} (${path}):`, ...told] : [];
  });
  return lines.length
    ? [
        "",
        skillPart("dispatch", "page-events"),
        UNTRUSTED_DATA_RULE,
        wrapUntrusted("dataLayer", lines.join("\n").slice(0, MAX_EVENTS_TOLD)),
      ]
    : [];
}
const MAX_KINDS_TOLD = 4;
const MAX_EVENTS_TOLD = 6000;

/**
 * One line when the page's latest measurement shows a different product on each side (#1067): the agent ports and
 * fixes the page's structure, and would otherwise copy one product's name, price or images onto the other. Which
 * products is left out: a page wrote those names, and this line is outside the frame that marks a page's text as data.
 */
export function productsLine(dir: string, page: string): string[] {
  const output = defaultOutput(dir);
  const read = pageScoresOfRecord(dir, output, [page]).get(page);
  const report = read && discoverRuns(dir, output).find((r) => r.id === read.runId)?.reportPath;
  const p = report ? productsOn(readJson(report) ?? {}, page) : undefined;
  return p
    ? [
        `products: prod and cand show different products on this page; judge and port its structure, not its texts, images or prices${p.comparable ? "" : " (nothing comparable was measured)"}`,
      ]
    : [];
}

/** The pages a fix is measured on: each one its component is on, else the page it was sent back for. */
export function measuredPages(
  x: Pick<StepContext, "plan">,
  page: string,
  row: MigrationPlan["components"][number] | undefined,
): Array<{ path: string; kind?: string }> {
  const names = row ? [row.name, ...(row.liveName ? [row.liveName] : [])].map(key) : [];
  const on = x.plan.pages.filter((p) => p.components?.some((c) => names.includes(key(c))));
  const pages = (
    on.length ? on : x.plan.pages.filter((p) => normPath(p.path) === normPath(page))
  ).map((p) => ({ path: p.path, kind: p.kind }));
  return pages.length ? pages : [{ path: page }];
}

/**
 * The fixer's own check, on the preview the hub reserved for its branch. It starts from what sent it back (the
 * findings above, under "What came back"), not from a new search.
 */
function fixerSelfCheck(
  d: Extract<Decision, { do: "dispatch" }>,
  x: StepContext,
  row: MigrationPlan["components"][number] | undefined,
): string {
  const pages = measuredPages(x, d.page, row);
  return [
    "Start from the findings that sent this back, listed above; do not search anew for what they already name.",
    selfCheckBrief({
      ...{ agent: "fixer", on: selfCheckOn(x.state), planDir: x.dir },
      ...(x.preview && x.previewKey ? { preview: { url: x.preview, key: x.previewKey } } : {}),
      ...{
        goldenDir: goldenDir(x.dir, [(pages[0]?.path ?? d.page) as string]),
        prodUrl: prodOf(x),
      },
      ...{ component: row?.name ?? d.page, selector: row?.selector, opens: row?.opens?.length },
      pages,
      interactions: row ? captureOf(x.dir, row)?.interactions : undefined,
    }),
  ].join("\n");
}

// ---- commands -------------------------------------------------------------------------------------

/** `parity gate`'s file and the keys in it (`BASELINE_FILE`, `gateKey`), without loading the browser it comes with. */
export const hasBaseline = (dir: string, page: string): boolean =>
  Object.keys(readJson<{ entries?: object }>(join(dir, "gate-baseline.json"))?.entries ?? {}).some(
    (k) => k.startsWith(`${page}::`),
  );
/** What the gate of `page` compares with: the candidate as it is now, before the fixes that are about to change it. */
export const baselineArgs = (dir: string, page: string, cand: string): string[] => [
  ...["gate", "--cand", cand, "--dir", dir, "--pages", page],
  ...[...golden(dir, page), "--update-baseline", "--json"],
];

export type StepPlan =
  /** The hub cannot do it safely, or cannot know what to run: a person is asked. Never a pass. */
  | { person: string }
  /**
   * `parity <args>`, in the hub: it reads and writes `.parity/`. `heldToProd`: a heatmap that is clean only because the
   * base has the same differences has not answered (`baseOnly`), and QA does.
   */
  | { parity: string[][]; json: boolean; heldToProd?: boolean }
  /** The target's own command, in a checkout of the PR. */
  | { argv: string[]; setup: string[] }
  /** Nothing to compare: said as such. */
  | { inconclusive: string };

const BY_HAND: Record<string, string> = {
  // A merge with a PR is the hub's own (`page-loop.ts`, `auto-merge.ts`); one without is nothing it can merge.
  merge: "there is no PR of these cards to merge",
  "login-test": "the hub does not sign in with a test account yet",
  "security-test": "the hub does not run the break-it probes yet",
  benchmark: "the hub does not run the benchmark yet",
};

export function planStep(d: Extract<Decision, { do: "run" }>, x: StepContext): StepPlan {
  const { state, dir } = x;
  const [prod, cand] = [prodOf(x), candOf(x)];
  const noPreview = x.previewWhy ?? `no deploy of the current head of PR ${x.pr} is known`;
  switch (d.step) {
    case "build": {
      const pm = state.conventions?.packageManager;
      if (!/^(bun|npm|pnpm|yarn)$/.test(pm ?? ""))
        return {
          person: "conventions.packageManager is not recorded, so the build command is not known",
        };
      return { setup: [pm, "install"], argv: [pm, "run", "build"] };
    }
    case "gate":
      if (!x.preview) return { person: noPreview };
      return {
        json: true,
        parity: [
          [
            "gate",
            "--cand",
            x.preview,
            "--dir",
            dir,
            "--pages",
            d.page,
            "--only",
            d.page,
            // Production's height and controls: without them, a fix that brings a page back to them reads as a regression.
            ...golden(dir, d.page),
            "--json",
          ],
        ],
      };
    case "deterministic": {
      if (!x.preview || !prod)
        return { person: x.preview ? "no production URL is recorded" : noPreview };
      // A card's component is what its triager wrote in `check`: an element, or the name of a check, is no row of the
      // plan. The finding itself then often says where to look.
      const selectors = x.cards.map(
        (c) => rowOf(x.plan, c.component)?.selector ?? selectorOf(x, c),
      );
      const placed = selectors.length > 0 && selectors.every(Boolean);
      // The whole page also differs by what other cards are about: only against the base does it say something.
      if (!placed && !cand)
        return {
          inconclusive:
            "a card has no component selector in the plan or in its finding, and there is no base to compare its whole page with",
        };
      // No card is refused for a footer colour or a 1px edge the base branch has too. Only `heatmap --base` can tell:
      // it fails on what the PR added, and answers "inconclusive" when the base cannot be read.
      // A card about how the section looks, or one that does not say, is also held to production: on the base its own
      // finding is there too, and subtracting it would pass a fix that changed nothing. So what is left of the base's
      // differences is no pass for it, and no refusal: QA says whether the card's own finding is gone.
      // A content finding (a head tag, a label, an accessible name) is one of the first: QA, which no merge of the hub
      // goes without, is what says the content is there. A content card about a visual finding is not.
      const byDelta = x.cards.every(
        (c) =>
          /^(logic|perf|sensitive)$/.test(c.kind ?? "") ||
          (c.kind === "content" && /^triage:content:/.test(c.id ?? "")),
      );
      return {
        json: true,
        heldToProd: !!cand && (!placed || !byDelta),
        parity: (placed ? [...new Set(selectors as string[])] : [null]).map((s) => [
          "heatmap",
          ...["--prod", at(prod, d.page), "--cand", at(x.preview as string, d.page)],
          // Prod cut from the recording: only the candidate is loaded, and production is not hit in a fix loop.
          // Where the recording cannot place the component, heatmap reads prod live and says so.
          ...golden(dir, d.page),
          ...(cand ? ["--base", at(cand, d.page)] : []),
          ...(s ? ["--selector", s] : []),
          ...["--out-dir", join(dir, "qa", "heatmap"), "--json"],
        ]),
      };
    }
    case "checkout-test": {
      if (!x.preview || !cand)
        return { person: x.preview ? "no candidate to compare with is recorded" : noPreview };
      const on = x.plan.pages.find((p) => normPath(p.path) === normPath(d.page));
      // The card's own product page; anywhere else its shelf, and the plan's product page when it has none.
      const product = on?.kind === "pdp" ? on : x.plan.pages.find((p) => p.kind === "pdp");
      return {
        json: true,
        parity: [
          [
            // The base candidate, never production: a fix loop would hit the store's own cart on every try.
            ...["buy", "--cand", x.preview, "--base", cand],
            ...(on?.kind === "pdp" ? [] : ["--page", d.page]),
            ...(product ? ["--product", product.path] : []),
            "--json",
          ],
        ],
      };
    }
    case "route-check":
      return {
        json: true,
        parity: [["route", "check", "--dir", dir, "--pr", String(x.pr), ...repo(state), "--json"]],
      };
    case "measure":
      if (!prod || !cand)
        return { person: `no ${prod ? "candidate" : "production"} URL is recorded` };
      // The loop's reading (`phases/parity.md`): no flow is walked, so it is never the sign-off run.
      // And no model: `run` would ask one for the selectors the flows click on, which nothing reads here, on
      // whatever login it finds and under no agent's ceiling.
      return {
        json: false,
        parity: [
          [
            ...["run", "--cand", cand, "--pages", d.page, "--flows", "none", "--vitals-pages", "0"],
            ...["--llm", "none"],
            // The one recording of production, when there is one: production is not hit in a fix loop.
            ...(golden(dir, d.page).length ? golden(dir, d.page) : ["--prod", prod]),
          ],
        ],
      };
    case "file-findings":
      if (!cand) return { person: "no candidate URL is recorded" };
      return {
        json: true,
        parity: [
          [
            ...[
              "qa",
              "file",
              "--issues",
              issuesFile(dir, d.page, d.round),
              "--url",
              cand,
              ...repo(state),
            ],
            ...[
              "--min-severity",
              "low",
              "--yes",
              "--dir",
              dir,
              "--round",
              String(d.round),
              "--source",
              "triage",
              "--json",
            ],
          ],
        ],
      };
    default:
      return { person: BY_HAND[d.step] ?? `the hub has no command for the step "${d.step}"` };
  }
}
/**
 * The one prod recording, when it holds one: the one place that decides, for the hub's steps and for every
 * prompt that names `golden_dir`. A folder without its context is what `--golden` refuses (`bad_golden`), and so is
 * one without a page of `pages`: a page added since it was taken is measured on live production.
 */
export const goldenDir = (dir: string, pages: string[] = []): string | undefined => {
  if (!existsSync(join(dir, "golden", CONTEXT_FILE))) return undefined;
  const held = readJson<Json>(join(dir, "migration.json"))?.golden?.pages;
  const has = Array.isArray(held) && new Set(held.map(normPath));
  return has && pages.some((p) => !has.has(normPath(p))) ? undefined : join(dir, "golden");
};
/**
 * Production's recording is being made now and none is held: porting runs beside it (`BESIDE_GOLDEN` in
 * `run-router.ts`), and what would judge against it says "not yet" rather than measure live production in its place.
 * By the log: a start with no end after it. One a killed hub left reads so until the next loop starts it again, which
 * that loop does before anything else.
 */
export function goldenPending(dir: string): boolean {
  if (existsSync(join(dir, "golden", CONTEXT_FILE))) return false;
  let started = false;
  for (const e of readEvents(dir))
    if (e.type === "golden-start" || (e.type === "run-step-start" && e.step === "golden"))
      started = true;
    else if (e.type === "golden-end") started = false;
  return started;
}
// `page` may be a comma list (`--pages`): a measurement asked by hand for a milestone (`measure-now.ts`) is one run.
const golden = (dir: string, page: string) => {
  const at = goldenDir(dir, page.split(","));
  return at ? ["--golden", at] : [];
};
const repo = (state: Json) =>
  typeof state.target?.repo === "string" ? ["--repo", state.target.repo] : [];

/**
 * What an exit code says: 0 yes, 1 no, 2 "could not judge" in every parity command. A crash also exits 1, so
 * a yes or a no without the JSON it prints is a command that did not run.
 */
export function verdictOfExit(
  r: { exit: number | null; out: string; err?: string },
  json: boolean,
): { outcome: StepOutcome; reason?: string } {
  const tail = `${r.out}\n${r.err ?? ""}`.trim().slice(-500);
  if (r.exit === null) return { outcome: "failed", reason: tail || "it did not finish" };
  if (r.exit === 2) return { outcome: "inconclusive", reason: tail };
  if (r.exit !== 0 && r.exit !== 1) return { outcome: "failed", reason: `exit ${r.exit}: ${tail}` };
  if (json) {
    try {
      JSON.parse(r.out.slice(r.out.indexOf("{"), r.out.lastIndexOf("}") + 1));
    } catch {
      return { outcome: "failed", reason: `exit ${r.exit} with no result: ${tail}` };
    }
  }
  return r.exit === 0 ? { outcome: "ok" } : { outcome: "changes", reason: tail };
}

/** What `buy --json` saw, in words: a pass says the checkout was not walked, and a person is asked with the rest. */
export function buyBrief(out: string): string | undefined {
  try {
    const r = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    return typeof r.reason === "string" ? r.reason : undefined;
  } catch {
    return undefined;
  }
}

// ---- the author's own check (#1078 gap 6) ---------------------------------------------------------

/**
 * The A/B switch: `selfCheck: false` in migration.json ports and fixes without the self check, so the same components
 * can be measured both ways. Read by the hub only; no form offers it. Anything else, absent included, is on.
 */
export const selfCheckOn = (state: Json | null | undefined): boolean => state?.selfCheck !== false;

/** What the hub stores of an author's self check: bounded, and never more than the author measured. */
export interface SelfCheck {
  on: boolean;
  measured: boolean;
  /** Why nothing was measured: no preview, no recording, the switch, or no report. */
  why?: string;
  corrections?: number;
  verdict?: "identical" | "differs" | "inconclusive";
  /** The differences it handed over, each with why it is not this component's to fix. */
  remaining?: string[];
  /** Pages it loaded, and whether each loaded without a crash or a blank page. */
  pages?: Array<{ path: string; loads: boolean }>;
}

/**
 * The `selfCheck` of a `PARITY_RESULT`, read as data. It approves nothing: QA's own verdict is the only approval,
 * and a missing or malformed report is "not measured", never a pass.
 */
export function selfCheckOf(said: Json, on: boolean): SelfCheck {
  if (!on)
    return {
      on,
      measured: false,
      why: "the run measures without the self check (selfCheck: false)",
    };
  const r = said?.selfCheck;
  if (!r || typeof r !== "object")
    return { on, measured: false, why: "the author reported no self check" };
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : undefined);
  const measured = r.measured === true;
  const n = Number(r.corrections);
  const verdict = /^(identical|differs|inconclusive)$/.test(r.verdict) ? r.verdict : undefined;
  return {
    on,
    measured,
    ...(measured ? {} : { why: str(r.why, 300) ?? "not measured" }),
    ...(Number.isInteger(n) && n >= 0 ? { corrections: Math.min(n, 9) } : {}),
    ...(measured && verdict ? { verdict } : {}),
    ...(Array.isArray(r.remaining)
      ? {
          remaining: r.remaining
            .slice(0, 10)
            .map((x: unknown) => str(x, 240) ?? JSON.stringify(x).slice(0, 240)),
        }
      : {}),
    ...(Array.isArray(r.pages)
      ? {
          pages: r.pages
            .slice(0, 20)
            .filter((p: Json) => typeof p?.path === "string")
            .map((p: Json) => ({ path: String(p.path).slice(0, 200), loads: p.loads === true })),
        }
      : {}),
  };
}

/**
 * What a `heatmap --json` said, as a fixer reads it: per viewport the verdict and the first findings (element,
 * property, prod's value → the candidate's), and where the component sits. The JSON's tail, which is what an exit
 * code's reason would otherwise carry, is a path and a pixel count: nothing to start a fix from.
 */
export function heatmapBrief(out: string, selector?: string): string | undefined {
  let r: Json;
  try {
    r = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    return undefined;
  }
  if (!Array.isArray(r?.viewports)) return undefined;
  const lines = [
    `heatmap${selector ? ` ${selector}` : ""}: ${r.verdict}${r.reason ? `: ${r.reason}` : ""}`,
  ];
  for (const v of r.viewports as Json[]) {
    if (v.verdict === "identical") continue;
    lines.push(`- ${v.label}: ${v.verdict}${v.reason ? `: ${v.reason}` : ""}`);
    // One line per cause: five regions of one border colour would fill the four slots and hide the next defect.
    for (const f of groupFindings(Array.isArray(v.findings) ? v.findings : []).slice(0, 4))
      lines.push(`  - [${f.type}] ${f.summary}`);
    for (const p of v.placement?.judged ?? []) lines.push(`  - [placement] ${p}`);
    for (const p of v.placement?.named ?? []) lines.push(`  - [not this component's] ${p}`);
  }
  // A step's reason is kept to 600 characters (`stopStep`): the verdict and the first findings come first.
  return lines.join("\n").slice(0, 600);
}

/** What a clean `heatmap --base --json` left that is not a match with production; undefined = nothing, it matches. */
export function baseOnly(out: string, selector?: string): string | undefined {
  try {
    const r = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    return r.viewports?.some(notHeldToProd) ? heatmapBrief(out, selector) : undefined;
  } catch {
    return undefined;
  }
}

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { readEvents } from "../halts.ts";
import { linkPrCards, parseQueue, prNumbers, type RouteStep } from "../hub/queue.ts";
import { queueOf } from "../hub/queue-overlay.ts";

/**
 * `parity route check` — the policy floor of `phases/triage-fix.md` made enforceable. The floor is
 * read off what the CHANGE touches (never off the triager's `kind` label), then compared with the
 * card's planned route and with what `state.gates[<pr>]` says actually ran. It only ever reports
 * missing steps: the orchestrator adds them, nothing here shortens a route.
 */

export interface Floor {
  /** Each requirement is an any-of group; `why` is the policy row that put it there. */
  needs: Array<{ any: string[]; why: string }>;
  logic: boolean;
  lines: number | null;
}

const MEASURES = ["deterministic", "qa", "benchmark", "login-test", "checkout-test"];
const CODE = /\.(tsx?|jsx?|mjs|cjs|vue|svelte)$/;
const STYLE = /\.(css|scss|sass|less)$/;
const SENSITIVE_PATH =
  /(^|\/)(auth|login|session|account|cart|checkout|payment|proxy|middleware|invoke|wrangler|worker-entry|\.env)|\/api\/|server|cache/i;
const SENSITIVE_BODY =
  /createServerFn|set-cookie|\bcookies?\b|process\.env|import\.meta\.env|cache-control|authorization|\btoken\b|password/i;
const LOGIN_BODY = /\b(login|session|VtexIdclientAutCookie)\b/i;
const CHECKOUT = /checkout|payment|orderform/i;
// A changed line that only moves styling: className/style attributes, utility strings, blanks, comments.
const VISUAL_LINE =
  /^\s*$|^\s*(\/\/|\/\*|\*)|\b(className|class|style)\s*=|^\s*["'`][^"'`]*["'`],?\s*$|^\s*[)}\]>/]+;?\s*$/;

/** Accepts a unified diff (files + lines) or a plain file list (paths only). */
export function parseDiff(text: string): { files: string[]; added: string[]; removed: string[] } {
  const files = new Set<string>();
  const added: string[] = [];
  const removed: string[] = [];
  const isDiff = /^diff --git /m.test(text);
  for (const l of text.split("\n")) {
    if (!isDiff) {
      if (l.trim()) files.add(l.trim());
    } else if (l.startsWith("diff --git ")) files.add(l.split(" b/").pop() ?? "");
    else if (l.startsWith("+") && !l.startsWith("+++")) added.push(l.slice(1));
    else if (l.startsWith("-") && !l.startsWith("---")) removed.push(l.slice(1));
  }
  return { files: [...files].filter(Boolean), added, removed };
}

export function computeFloor(
  d: ReturnType<typeof parseDiff>,
  route: RouteStep[],
  maxPrLines = 40,
): Floor {
  const needs: Floor["needs"] = [
    { any: ["gate"], why: "policy: anything" },
    { any: MEASURES, why: "policy: a step that measures the change" },
  ];
  const has = (s: string) => route.some((r) => r.step === s);
  const hasDiffText = d.added.length + d.removed.length > 0;
  const changed = [...d.added, ...d.removed];
  const code = d.files.filter((f) => CODE.test(f));
  // A code file with no diff text to read is logic: "cannot tell" is never "visual only".
  const logic = code.length > 0 && (!hasDiffText || changed.some((l) => !VISUAL_LINE.test(l)));
  const lines = hasDiffText ? changed.length : null;
  const sensitive =
    d.files.some((f) => !STYLE.test(f) && SENSITIVE_PATH.test(f)) ||
    d.added.some((l) => SENSITIVE_BODY.test(l));
  const login =
    d.files.some((f) => /login|session|auth/i.test(f)) || d.added.some((l) => LOGIN_BODY.test(l));
  const checkout = d.files.some((f) => CHECKOUT.test(f)) || d.added.some((l) => CHECKOUT.test(l));

  if (logic)
    needs.push(
      { any: ["build"], why: "policy: logic" },
      { any: ["reviewer"], why: "policy: logic" },
    );
  if (sensitive)
    needs.push(
      { any: ["reviewer"], why: "policy: sensitive surface" },
      { any: ["security"], why: "policy: sensitive surface" },
      { any: ["qa", "deterministic"], why: "policy: sensitive surface" },
    );
  if (sensitive && login)
    needs.push(
      { any: ["security-test"], why: "policy: login/session" },
      { any: ["login-test"], why: "policy: login/session" },
    );
  if (sensitive && checkout)
    needs.push({ any: ["checkout-test"], why: "policy: checkout/payment" });
  if (lines !== null && lines > maxPrLines)
    needs.push({ any: ["reviewer"], why: `policy: ${lines} changed lines > budget ${maxPrLines}` });
  if (d.files.some((f) => /(^|\/)package\.json$/.test(f)))
    needs.push({ any: ["reviewer"], why: "policy: package.json changed (new dependency?)" });
  if (has("perf-optimizer"))
    needs.push(
      { any: ["benchmark"], why: "policy: perf" },
      { any: ["reviewer"], why: "policy: perf" },
    );
  if (has("cms-writer"))
    needs.push({ any: ["deterministic", "qa"], why: "policy: CMS data needs a render check" });
  return { needs, logic, lines };
}

const PASSED = /^(passed|pass|ok|identical|approved|not-regressed)$/i;
// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** Has the step actually resolved? The fields are the ones `triage-fix.md` tells the orchestrator to record. */
export function recorded(step: string, g: Json): boolean {
  const q = g.qa && typeof g.qa === "object" ? g.qa : null;
  if (step === "reviewer") return g.review === "approved";
  if (step === "security") return g.security === "approved";
  if (step === "qa")
    return g.qa === "identical" || (!!q && q.mode !== "deterministic" && q.verdict === "identical");
  if (step === "deterministic")
    return !!q && q.mode === "deterministic" && q.verdict === "identical";
  return PASSED.test(String(g.steps?.[step] ?? ""));
}

export function findGate(state: Json | null, pr: string): Json | null {
  for (const [k, v] of Object.entries(state ?? {})) {
    if (!/^gates/.test(k) || !v || typeof v !== "object") continue;
    if (v[pr] && typeof v[pr] === "object") return v[pr];
    if (String(v.pr) === pr) return v;
    for (const g of Object.values(v) as Json[])
      if (g && typeof g === "object" && String(g.pr) === pr) return g;
  }
  return null;
}

const readJson = (p: string): Json | null => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

export interface RouteCheckOptions {
  dir: string;
  /** Optional with --pr: the card is the queue row that carries that PR (the merge guard has only the PR). */
  card?: string;
  pr?: string;
  /** `owner/name` the PR lives in; default `state.target.repo`. Without it `gh` resolves the cwd's repo: a different PR. */
  repo?: string;
  diffFiles?: string;
  json?: boolean;
  /** The PR's title and branch, when the caller has them; otherwise read with `gh` (only needed for a PR no queue row carries). */
  prInfo?: { title?: string; headRefName?: string };
  /** ISO time of the PR's head commit, when the caller has it; otherwise read with `gh`. Agent evidence older than this is about other code. */
  headCommittedAt?: string;
}

/** Which gate step an agent's ok stop is evidence for. A stop is not an approval: only the step it ran. */
const AGENT_STEP: Record<string, string> = { builder: "build", fixer: "fix", porter: "fix" };

function prInfoOf(pr: string, repo?: string): { title?: string; headRefName?: string } {
  try {
    return JSON.parse(
      execFileSync("gh", ["pr", "view", pr, ...repoArgs(repo), "--json", "title,headRefName"], { encoding: "utf8", timeout: GH_TIMEOUT }),
    );
  } catch {
    return {};
  }
}

// Each gh call is bounded: the merge guard runs this under a hook timeout, and a hung gh must not eat it whole.
const GH_TIMEOUT = 30000;
const repoArgs = (repo?: string) => (repo ? ["--repo", repo] : []);

function headOf(pr: string, repo?: string): string | undefined {
  try {
    const out = execFileSync("gh", ["pr", "view", pr, ...repoArgs(repo), "--json", "headRefOid"], {
      encoding: "utf8",
      timeout: GH_TIMEOUT,
    });
    const sha = (JSON.parse(out) as { headRefOid?: unknown }).headRefOid;
    return typeof sha === "string" && sha ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** When the PR's current head commit was made: an agent that finished before it judged other code. */
function headTimeOf(pr: string, repo?: string): number {
  try {
    const out = execFileSync("gh", ["pr", "view", pr, ...repoArgs(repo), "--json", "commits"], { encoding: "utf8", timeout: GH_TIMEOUT });
    const c = (JSON.parse(out) as { commits?: Array<{ committedDate?: string }> }).commits ?? [];
    return Date.parse(String(c.at(-1)?.committedDate));
  } catch {
    return Number.NaN;
  }
}

// Steps that JUDGE the code: a run that began before the head commit reviewed a different diff.
const JUDGES = new Set(["reviewer", "security", "qa"]);

export function routeCheckCommand(opts: RouteCheckOptions): number {
  const dir = resolve(opts.dir);
  const state = readJson(join(dir, "migration.json"));
  // No subject, no event: a bare `route check` would otherwise log a verdict about nothing.
  if (!opts.card && !opts.pr) {
    console.error(chalk.red("usage: parity route check needs --card or --pr"));
    return 64;
  }
  const repo = opts.repo ?? (typeof state?.target?.repo === "string" ? state.target.repo : undefined);
  const rows = parseQueue(queueOf(dir, state));
  // Several cards can carry one PR (a bundle): the merge is judged against all of them, never the first.
  const matches = opts.card
    ? rows.filter((c) => c.id === opts.card || c.title === opts.card).slice(0, 1)
    : rows.filter((c) => opts.pr && prNumbers(c.pr, repo).includes(Number(opts.pr)));
  // The log is read only when needed: a card with a route is judged from the queue and state.gates alone.
  let log: Json[] | undefined;
  const events = (): Json[] => {
    if (!log) log = readEvents(dir) as Json[];
    return log;
  };
  // A card that was dispatched but never queued (framework-upgrade cards seen live) exists only as `card`
  // on its agent events and as an id in its PR's title/branch. Same strict token matcher as the queue link.
  const cards = new Set(matches.map((m) => m.id ?? m.title));
  if (!opts.card && !matches.length && opts.pr) {
    const seen = new Set<string>(rows.flatMap((c) => (c.id ? [c.id] : [])));
    for (const e of events()) if (e.type === "agent-start" && typeof e.card === "string" && e.card) seen.add(e.card);
    const info = opts.prInfo ?? prInfoOf(opts.pr, repo);
    for (const l of linkPrCards([...seen].map((id) => ({ id })), { number: Number(opts.pr), ...info })) {
      cards.add(l.card);
      const row = rows.find((c) => c.id === l.card);
      if (row) matches.push(row);
    }
  }
  const q = matches[0];
  const card = opts.card ?? q?.id ?? (cards.size ? [...cards][0] as string : `pr-${opts.pr}`);
  if (opts.card) cards.add(card);
  const union: RouteStep[] = [];
  for (const m of matches)
    for (const s of m.route ?? []) if (!union.some((u) => u.step === s.step)) union.push(s);
  let route: RouteStep[] | undefined = union;
  // Agents that finished ok for this card: weaker evidence than `state.gates` (a stop is not an approval),
  // used only when the card has no route to compare against.
  const ran = new Set<string>();
  if (!union.length) {
    const headMs = opts.pr ? (opts.headCommittedAt ? Date.parse(opts.headCommittedAt) : headTimeOf(opts.pr, repo)) : Number.NaN;
    const startedAt = new Map<string, number>();
    for (const e of events()) {
      // The route is re-emitted when a step is added: the latest `card-route` wins.
      if (e.type === "card-route" && e.card === card && Array.isArray(e.route))
        route = (e.route as unknown[])
          .map((s) => (typeof s === "string" ? { step: s } : s) as RouteStep)
          .filter((s) => s?.step);
      if (e.type === "agent-start" && e.id) startedAt.set(String(e.id), Date.parse(e.ts));
      // Only an explicit ok counts (no PARITY_RESULT leaves it undefined; the hook folds `approved` into ok),
      // and with a PR only a stop that is about its CURRENT head: same card is also an earlier or closed PR.
      if (e.type !== "agent-stop" || e.ok !== true || !cards.has(e.card)) continue;
      const a = String(e.agent).replace(/^parity:/, "");
      const step = AGENT_STEP[a] ?? a;
      if (opts.pr) {
        if (e.pr != null && String(e.pr) !== opts.pr) continue;
        if (e.pr == null) {
          const began = startedAt.get(String(e.id)) ?? Date.parse(e.ts);
          if (!(Date.parse(e.ts) >= headMs) || (JUDGES.has(step) && !(began >= headMs))) continue;
        }
      }
      ran.add(step);
    }
    if (route?.length === 0) route = undefined;
  }
  let text = "";
  if (opts.diffFiles) text = readFileSync(opts.diffFiles === "-" ? 0 : opts.diffFiles, "utf8");
  else if (opts.pr) {
    try {
      text = execFileSync("gh", ["pr", "diff", opts.pr, ...repoArgs(repo)], { encoding: "utf8", maxBuffer: 64 << 20, timeout: GH_TIMEOUT });
    } catch (e) {
      console.error(
        chalk.red(`gh pr diff ${opts.pr} failed: ${(e as Error).message.split("\n")[0]}`),
      );
    }
  }
  const diff = parseDiff(text);

  const finish = (
    verdict: "ok" | "missing" | "inconclusive",
    missing: Array<{ step: string; why: string; state: string }>,
    note?: string,
  ) => {
    // The head this verdict is about: the merge guard (hooks/merge-guard.mjs) only trusts an ok for the head still on the PR.
    emitEvent(dir, "route-check", {
      card,
      pr: opts.pr ?? null,
      headSha: opts.pr ? headOf(opts.pr, repo) : undefined,
      missing: missing.map((m) => m.step),
      verdict,
    });
    if (opts.json)
      console.log(
        JSON.stringify({ card, pr: opts.pr ?? null, verdict, missing, note }, null, 2),
      );
    else if (verdict === "ok") console.log(`${chalk.green("✓")} route ok for ${card}`);
    else if (verdict === "inconclusive")
      console.log(`${chalk.yellow("?")} cannot judge ${card}: ${note}`);
    else for (const m of missing) console.log(`${chalk.red("✗")} ${m.step}: ${m.state} (${m.why})`);
    return verdict === "ok" ? 0 : verdict === "missing" ? 1 : 2;
  };

  // Nothing to judge is never "ok": an empty diff would read as a pass.
  if (!diff.files.length)
    return finish("inconclusive", [], "no diff to read (pass --pr or --diff-files)");
  const gate = opts.pr ? findGate(state, opts.pr) : null;
  // No recorded route (framework-upgrade cards, older runs): judge the diff against the policy floor alone,
  // from what ran. With no gate record and no agent finished for the card there is nothing to compare.
  const floorOnly = !route?.length;
  // `route` is what the triager planned. What the PR owes is that plus every step added since, and whoever runs
  // the steps records it here (the page loop's router, or the orchestrator): asking the plan alone would call a
  // step that was added and passed "not on route", for ever.
  if (!floorOnly && Array.isArray(gate?.route))
    route = [...(route ?? []), ...(gate.route as unknown[]).map((s) => (typeof s === "string" ? { step: s } : s) as RouteStep).filter((s) => s?.step)];
  if (floorOnly && !gate && !ran.size)
    return finish("inconclusive", [], "the card has no route and nothing is recorded for it (no state.gates, no agent-stop)");

  const budget = Number(state?.budget?.maxPrLines);
  // With no route, what ran stands in for it: perf-optimizer / cms-writer carry extra requirements.
  const floor = computeFloor(diff, route ?? [...ran].map((step) => ({ step }) as RouteStep), Number.isFinite(budget) && budget > 0 ? budget : 40);
  const missing: Array<{ step: string; why: string; state: string }> = [];
  for (const n of floor.needs) {
    if (floorOnly) {
      if (!n.any.some((s) => ran.has(s) || (opts.pr && recorded(s, gate ?? {}))))
        missing.push({ step: n.any[0] as string, why: n.why, state: "not-recorded" });
      continue;
    }
    const onRoute = n.any.filter((s) => route?.some((r) => r.step === s));
    if (!onRoute.length)
      missing.push({ step: n.any[0] as string, why: n.why, state: "not-on-route" });
    else if (opts.pr && !onRoute.some((s) => recorded(s, gate ?? {})))
      missing.push({ step: onRoute[0] as string, why: n.why, state: "not-recorded" });
  }
  return finish(missing.length ? "missing" : "ok", missing);
}

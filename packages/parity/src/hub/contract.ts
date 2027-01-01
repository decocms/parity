/**
 * The run contract in the hub (#966 a): what the migration will run, shown in one place, and the one
 * confirmation of the owner that records it. It replaces the contract message `phases/discovery.md`
 * ("Run contract — the one confirmation") had an LLM send in a chat.
 *
 * It writes the fields the plugin already reads (`autonomy.mode`, `autonomy.confirmedAt`, ...;
 * `skills/migration-orchestrator/SKILL.md`, "Run contract"), so the run router's `confirmed` and the
 * plugin's autonomy loop agree about the same migration.
 *
 * What holds:
 *   - What is confirmed is what was shown: the confirmation names the view's `revision`, and a contract
 *     that changed since (an intake edited, a budget raised) is refused, never confirmed unseen.
 *   - A value already recorded in state is the contract's, and confirming never overwrites it: the owner
 *     may have raised a budget or answered a source question before the contract was confirmed.
 *   - An item no default may stand for (the source gate: `live-only` is the owner's own words) keeps the
 *     contract unconfirmable until it is answered. A contract with a hole is not "everything defaulted".
 *   - `decisions` is `owner` unless the owner wrote `delegated`: a grant is never the default.
 *
 * Who may call `confirmContract` is the caller's to check (the hub's admin gate, an organization's owner
 * with sign-in). An agent never reaches it: the dispatch policy refuses the readable ways to it
 * (`dispatch-policy.ts`, "owner-only").
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { DEFAULT_TARGET_SCORE } from "../migrate/milestones.ts";
import { emitEvent } from "../events.ts";
import { intakeGaps } from "../intake/gaps.ts";
import { type Intake, parseIntake } from "../intake/schema.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { RUNS } from "./go-live-perf.ts";
import {
  OPTIMIZE_BRANCH,
  OPTIMIZE_PAGES,
  OPTIMIZE_VIEWPORTS,
  optimizeBudget,
} from "./optimize.ts";
import { MIGRATION_BRANCH, repoSlug } from "./target-repo.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** `SKILL.md`, "Run contract": the hard stops an autonomous run parks unless one is authorised by name. */
export const DEFAULT_HARD_STOPS = [
  "create-repo",
  "deploy",
  "publish-cms-production",
  "domain",
  "delete",
  "missing-credential",
];

/** The two items where a recorded null is an answer ("no limit"), not a missing one. */
const NO_LIMIT = new Set(["max-pr-files", "max-pr-lines"]);

export interface ContractItem {
  /** The contract item, as `parity intake gaps` names it where it has a name there. */
  item: string;
  group: "source" | "scope" | "budget" | "autonomy";
  /**
   * null with `from: "unset"` = not set, and nothing documents a default: the run's own default applies.
   * null from anywhere else = "no limit" (the two PR limits, `NO_LIMIT`).
   */
  value: unknown;
  from: "state" | "qa" | "intake" | "default" | "unset";
}

export interface ContractView {
  state: "confirmed" | "unconfirmed";
  /** What a confirmation would record, or what was recorded. */
  mode: "autonomous" | "supervised";
  confirmedAt: string | null;
  confirmedBy: { who: string; at: string } | null;
  intake: { state: "valid" | "absent" | "invalid"; errors?: string[] };
  items: ContractItem[];
  /** What still needs the owner before this can be confirmed. Empty = confirmable. */
  open: string[];
  /** Names what is shown: a confirmation sends it back and is refused when the contract moved since. */
  revision: string;
}

function readIntake(dir: string): { intake: Intake | null; view: ContractView["intake"] } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"));
  } catch (e) {
    const absent = (e as NodeJS.ErrnoException).code === "ENOENT";
    return {
      intake: null,
      view: absent ? { state: "absent" } : { state: "invalid", errors: [(e as Error).message] },
    };
  }
  const { intake, errors } = parseIntake(raw);
  return intake
    ? { intake, view: { state: "valid" } }
    : { intake: null, view: { state: "invalid", errors } };
}

export function contractView(dir: string): ContractView {
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const { intake, view: intakeView } = readIntake(dir);
  const a: Json = state.autonomy ?? {};
  const i = intake ?? ({ site: {} } as Intake);
  const items: ContractItem[] = [];
  const add = (
    group: ContractItem["group"],
    item: string,
    fromState: unknown,
    fromIntake: unknown,
    byDefault?: unknown,
  ) =>
    items.push({
      group,
      item,
      ...(fromState !== undefined && (fromState !== null || NO_LIMIT.has(item))
        ? { value: fromState, from: "state" as const }
        : fromIntake !== undefined
          ? { value: fromIntake, from: "intake" as const }
          : byDefault !== undefined
            ? { value: byDefault, from: "default" as const }
            : { value: null, from: "unset" as const }),
    });

  const src = i.source;
  const sourceOfIntake = src?.design
    ? "design"
    : src?.codeAccess === "none"
      ? "live-only"
      : (src?.dir ?? src?.repo);
  add("source", "kind", state.kind, i.kind);
  add("source", "prod-url", state.source?.prodUrl, i.site.prodUrl);
  add("source", "source", state.source?.confirmed ?? state.source?.repo, sourceOfIntake);
  if (src?.design) add("source", "design-mode", undefined, src.design.mode);
  add("source", "target", state.target?.platform, i.target?.id);
  add("source", "target-repo", state.target?.repo, i.target?.repo);
  // An optimize run works on a branch of its own, never on `parity/migration` (`target-repo.ts` cuts it).
  add(
    "source",
    "target-branch",
    state.target?.branch,
    i.target?.branch,
    (state.kind ?? i.kind) === "optimize" ? OPTIMIZE_BRANCH : undefined,
  );
  add("source", "target-commerce", state.target?.commerce, i.target?.commerce);
  if (!intakeGaps(i).notApplicable.includes("hosting"))
    add("source", "hosting", state.target?.hosting, i.target?.hosting, "start");
  if ((state.kind ?? i.kind) === "framework-upgrade") {
    add("source", "framework", state.framework, src?.framework);
    add("source", "upgrade-vtex-invoke", undefined, i.upgrade?.vtexInvoke, "v8");
    add("source", "upgrade-content", undefined, i.upgrade?.content, "hosted");
  }
  const optimize = (state.kind ?? i.kind) === "optimize";
  // What the baseline measures and where the work lands, said before anyone confirms an optimize run (`optimize.ts`).
  if (optimize)
    add("scope", "optimize-pages", undefined, undefined, {
      ...{ perTemplate: 1, floor: OPTIMIZE_PAGES.floor, ceiling: OPTIMIZE_PAGES.ceiling },
      ...{ viewports: [...OPTIMIZE_VIEWPORTS], runs: Number(RUNS), branch: OPTIMIZE_BRANCH },
    });

  add("scope", "stage", state.stage, i.scope?.stage, "pages");
  add("scope", "pages", undefined, i.scope?.pages);
  const ms = loadMilestones(dir);
  items.push({
    group: "scope",
    item: "milestones",
    value: ms.milestones.map((m) => ({ id: m.id, name: m.name, pages: m.pages })),
    from: ms.source,
  });
  // Its own file, written by `parity routes` only: shown, never copied into the contract.
  const routes = resolveRoutesScope(dir);
  items.push({
    group: "scope",
    item: "routes",
    value:
      routes.state === "valid"
        ? { allow: routes.scope.allow, deny: routes.scope.deny }
        : routes.state === "invalid"
          ? { invalid: routes.reason }
          : "whole site",
    from: routes.state === "none" ? "default" : "state",
  });
  add("scope", "pr-mode", state.budget?.stackPrs, i.scope?.prMode && i.scope.prMode === "stack");
  add("scope", "fix-mode", state.qa?.fixMode, i.scope?.fixMode);
  // Two settings younger than the contract (#999). A confirmed contract that does not hold one is the default,
  // whatever the form says since: the run reads the state only (`runSettings`).
  const form = a.confirmedAt ? undefined : i.scope;
  add("scope", "navigation", a.contract?.navigation, form?.navigation, "as-source");
  add("scope", "rendering", a.contract?.rendering, form?.rendering, "as-source");
  // No default: absent is the run as it was before the setting existed, with no rule about the HTML either way.
  add("scope", "markup", a.contract?.markup, form?.markup);
  add("scope", "cms-content", undefined, i.scope?.cmsContent);
  add("scope", "catalog", undefined, i.scope?.catalog);
  add("scope", "board", state.board?.destination, i.board?.destination, "terminal");
  add("scope", "board-org", state.board?.org, i.board?.org);
  add("scope", "login-test", state.accounts?.loginTest, i.accounts?.loginTest);

  const b: Json = state.budget ?? {};
  add("budget", "fix-rounds", b.fixRounds, i.budget?.fixRounds);
  add("budget", "max-parallel", b.maxParallel, i.budget?.maxParallel);
  add("budget", "tokens", b.tokens, undefined);
  // The run's total dollar ceiling (`run-ceiling.ts`). No default: unset is no ceiling, as before it existed.
  add("budget", "max-usd", b.maxUsd, i.budget?.maxUsd);
  add("budget", "max-pr-files", b.maxPrFiles, i.budget?.maxPrFiles, 25);
  add("budget", "max-pr-lines", b.maxPrLines, i.budget?.maxPrLines, 800);
  // Where an optimize run's rounds stop (`OPTIMIZE_BUDGET`), said before anyone confirms one.
  if (optimize)
    add("budget", "optimize-budget", b.optimize ? optimizeBudget(state) : undefined, undefined, {
      ...optimizeBudget(state),
    });

  const ia = i.autonomy;
  add("autonomy", "mode", a.mode, ia?.mode, "autonomous");
  add("autonomy", "decisions", a.decisions, ia?.decisions, "owner");
  add("autonomy", "on-doubt", a.onDoubt, ia?.onDoubt, "conservative");
  add("autonomy", "hard-stops", a.hardStops, ia?.hardStops, DEFAULT_HARD_STOPS);
  add("autonomy", "authorized", a.authorized, ia?.authorized, []);
  // No form asks for it: what the run goes by is shown before anyone confirms it.
  if (!optimize) add("autonomy", "target-score", state.parity?.target, undefined, DEFAULT_TARGET_SCORE);
  add("autonomy", "done-when", a.contract?.doneWhen, ia?.doneWhen);
  add("autonomy", "measured-at", a.contract?.measuredAt, ia?.measuredAt);
  add("autonomy", "out-of-bounds", a.contract?.outOfBounds, ia?.outOfBounds, []);
  add("autonomy", "hunt-minutes", a.contract?.huntMinutes, ia?.huntMinutes, 30);
  add("autonomy", "context-restart", a.contextRestart, ia?.contextRestart);
  // Who merges (#1078, gap 7), and where, named here so the merge never reads it off a PR. Younger than the
  // contract: one confirmed without it has none, and a person merges (`auto-merge.ts`).
  add("autonomy", "merge", a.contract?.merge, a.confirmedAt ? undefined : mergeOfForm(i, state), {
    by: "person",
  });

  const confirmedAt = typeof a.confirmedAt === "string" && a.confirmedAt ? a.confirmedAt : null;
  // Only the exact word lets a run go on without a person, as in `contractGate`.
  const mode: ContractView["mode"] =
    items.find((x) => x.item === "mode")?.value === "autonomous" ? "autonomous" : "supervised";
  const open: string[] = [];
  if (!intake) open.push(intakeView.state === "absent" ? "intake" : "intake (invalid)");
  else {
    // As a confirmed intake: a documented default stands for what is missing, except where none may.
    const left = intakeGaps({
      ...intake,
      autonomy: { ...intake.autonomy, confirmedBy: { who: "-", at: new Date(0).toISOString() } },
    }).ask;
    for (const g of left)
      if (
        !(g === "source" && state.source?.confirmed) &&
        !(g === "target-commerce" && state.target?.commerce)
      )
        open.push(g);
  }
  if (routes.state === "invalid") open.push("routes (invalid)");

  // The whole intake too: the run reads it after the confirmation, also the fields no item shows (`notes`).
  const revision = createHash("sha256")
    .update(JSON.stringify([items, open, mode, intake]))
    .digest("hex")
    .slice(0, 16);
  return {
    state: confirmedAt ? "confirmed" : "unconfirmed",
    mode,
    confirmedAt,
    confirmedBy: a.confirmedBy ?? null,
    intake: intakeView,
    items,
    open,
    revision,
  };
}

/**
 * Where the form lets the hub merge: the target repository (the form's, or the one the contract authorises creating)
 * and the migration branch repo-setup will land on. A repository the person ticked as the migration's own says so;
 * one the hub creates says so by its `target-repo-created` event.
 */
function mergeOfForm(i: Intake, state: Json) {
  if (i.autonomy?.merge !== "hub") return i.autonomy?.merge ? { by: "person" } : undefined;
  const named = (i.autonomy?.authorized ?? []).filter((x) => x.startsWith("create-repo:"));
  const repo =
    repoSlug(state.target?.repo) ??
    repoSlug(i.target?.repo) ??
    (named.length === 1 ? repoSlug((named[0] as string).slice(12)) : null);
  return {
    by: "hub",
    repo,
    base: state.target?.branch ?? i.target?.branch ?? MIGRATION_BRANCH,
    ...(i.target?.repo && i.target.migrationOnly ? { migrationOnly: true } : {}),
  };
}

/**
 * Whether the run keeps the source's navigation and rendering (#999). Absent, or a word nobody defined, = it does.
 * `markup` is younger and opt-in: only the exact word asks for the source's HTML structure; anything else is no rule.
 */
export const runSettings = (state: Json | null | undefined) => {
  const c = state?.autonomy?.contract;
  return {
    navigation: c?.navigation === "decide" ? ("decide" as const) : ("as-source" as const),
    rendering: c?.rendering === "free" ? ("free" as const) : ("as-source" as const),
    markup: c?.markup === "as-source" ? ("as-source" as const) : null,
  };
};

/** For a measurement (`parity run`): a directory with no migration asked for nothing. */
export const keepsRendering = (dir: string) => {
  const state = readJson<Json>(join(dir, "migration.json"));
  return !!state && runSettings(state).rendering === "as-source";
};

/**
 * A contract confirmed as supervised (the plugin's "approve step by step") cannot be confirmed again in the hub,
 * which refuses a confirmed one: what the owner does instead, said wherever the run refuses to go on.
 */
export const SUPERVISED = `every step waits for a person, and the hub runs only an autonomous contract. To hand the run to the hub, the owner sets the mode: \`parity state merge autonomy --json '{"mode":"autonomous"}' --dir <the migration's .parity>\`; or the plugin keeps conducting it`;

/**
 * Why a run may not start by itself, or null. The gate the run loop's start asks (#965 e): only a
 * confirmed contract lets the hub go on without a person, and a supervised one never does.
 */
export function contractGate(dir: string): string | null {
  const a = readJson<Json>(join(dir, "migration.json"))?.autonomy;
  if (!a?.confirmedAt) return "the run contract is not confirmed: the owner confirms it in the hub";
  if (a.mode !== "autonomous") return `the run contract is supervised: ${SUPERVISED}`;
  return null;
}

export type ConfirmResult =
  | { ok: true; view: ContractView }
  | { ok: false; status: 400 | 409; error: string };

/** The one write of a confirmation. `by` is who confirmed it, as the hub knows them. */
export function confirmContract(
  dir: string,
  o: { revision: unknown; by: string; now?: () => Date },
): ConfirmResult {
  if (typeof o.revision !== "string" || !o.revision)
    return { ok: false, status: 400, error: "revision is required: confirm what the screen shows" };
  let written: string[] = [];
  let refused = null as ConfirmResult | null;
  withWriteLock(dir, () => {
    // Read again under the lock: the view the person saw is checked against the files as they are now.
    const v = contractView(dir);
    if (v.state === "confirmed") {
      refused = {
        ok: false,
        status: 409,
        error: `the contract is already confirmed (${v.confirmedAt}${v.confirmedBy ? `, by ${v.confirmedBy.who}` : ""})`,
      };
      return;
    }
    if (v.revision !== o.revision) {
      refused = {
        ok: false,
        status: 409,
        error: "the contract changed since it was shown: read it again before confirming",
      };
      return;
    }
    if (v.open.length) {
      refused = {
        ok: false,
        status: 409,
        error: `the contract still needs an answer for: ${v.open.join(", ")}`,
      };
      return;
    }
    const at = (o.now?.() ?? new Date()).toISOString();
    const file = join(dir, "migration.json");
    const state = existsSync(file) ? readJson<Json>(file) : {};
    // An unreadable state is not an empty one: writing `{}` over it would lose the migration's record.
    if (!state) {
      refused = {
        ok: false,
        status: 409,
        error: `${file} cannot be read: fix it before confirming`,
      };
      return;
    }
    const value = (item: string) => v.items.find((x) => x.item === item);
    /** Only what the state does not hold yet: a recorded value is the contract's already. */
    const fresh = (item: string) => {
      const x = value(item);
      return x && x.from !== "state" && x.from !== "unset" ? x.value : undefined;
    };
    const keep = (o: Json) =>
      Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined));
    const prev: Json = state.autonomy ?? {};
    const intake = readIntake(dir).intake;
    state.autonomy = {
      ...prev,
      mode: v.mode,
      decisions: value("decisions")?.value,
      onDoubt: value("on-doubt")?.value,
      hardStops: value("hard-stops")?.value,
      authorized: value("authorized")?.value,
      contract: keep({
        ...prev.contract,
        doneWhen: value("done-when")?.value ?? undefined,
        measuredAt: value("measured-at")?.value ?? undefined,
        outOfBounds: value("out-of-bounds")?.value,
        huntMinutes: value("hunt-minutes")?.value,
        navigation: value("navigation")?.value,
        rendering: value("rendering")?.value,
        markup: value("markup")?.value ?? undefined,
        merge: value("merge")?.value,
      }),
      ...(prev.contextRestart || !intake?.autonomy?.contextRestart
        ? {}
        : { contextRestart: intake.autonomy.contextRestart }),
      confirmedAt: at,
      confirmedBy: { who: o.by, at },
    };
    written = ["autonomy"];
    if (fresh("stage") !== undefined) {
      state.stage = fresh("stage");
      written.push("stage");
    }
    const budget = keep({
      stackPrs: fresh("pr-mode"),
      fixRounds: fresh("fix-rounds"),
      maxParallel: fresh("max-parallel"),
      maxUsd: fresh("max-usd"),
      maxPrFiles: fresh("max-pr-files"),
      maxPrLines: fresh("max-pr-lines"),
    });
    if (Object.keys(budget).length) {
      state.budget = { ...state.budget, ...budget };
      written.push("budget");
    }
    if (fresh("fix-mode") !== undefined) {
      state.qa = { ...state.qa, fixMode: fresh("fix-mode") };
      written.push("qa");
    }
    // What the form said about the target, which every later step reads from `target.*` only (the transpiler's
    // pair, `workflows`' hosting). Each key only where nothing is recorded: repo-setup writes repo, dir and the
    // branches the same way, so whichever runs first records and the other keeps it. The repo as `owner/name`,
    // the shape repo-setup records; one that does not parse is left for repo-setup to refuse with its reason.
    const target = keep({
      platform: fresh("target"),
      repo:
        fresh("target-repo") === undefined
          ? undefined
          : (repoSlug(fresh("target-repo")) ?? undefined),
      branch: fresh("target-branch"),
      commerce: fresh("target-commerce"),
      hosting: fresh("hosting"),
    });
    const t: Json = state.target ?? {};
    const missing = Object.entries(target).filter(
      // `target.name` is the older key for the platform: every reader takes `platform ?? name`.
      ([k]) => ![t[k], ...(k === "platform" ? [t.name] : [])].some((x) => x != null && x !== ""),
    );
    if (missing.length) {
      state.target = { ...t, ...Object.fromEntries(missing) };
      written.push("target");
    }
    // The run router forks on `state.kind`. Only an optimize run is recorded here: the hub's other kinds route as
    // they did before this was written, and changing that is a decision of its own.
    if (state.kind === undefined && fresh("kind") === "optimize") {
      state.kind = "optimize";
      written.push("kind");
    }
    state.intake = { path: join(dir, "intake.json"), confirmedBy: { who: o.by, at } };
    written.push("intake");
    writeStateAtomic(dir, state);
  });
  if (refused) return refused;
  for (const key of written) emitEvent(dir, "state-set", { key, by: "hub" });
  const view = contractView(dir);
  emitEvent(dir, "contract-confirmed", {
    by: o.by,
    mode: view.mode,
    revision: o.revision,
    decisions: view.items.find((x) => x.item === "decisions")?.value,
  });
  return { ok: true, view };
}

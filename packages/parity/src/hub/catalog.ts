/**
 * The `catalog` phase (`skills/migration-orchestrator/phases/catalog.md`): the product catalog moved to the target's
 * commerce backend with `parity catalog`. It replaces the by-hand todo the run router gave a person for the phase.
 *
 * Who does what: every phase with a clear result (extract, transform, plan, load, verify) is a `parity catalog`
 * command run here, read from the files it writes under `.parity/catalog/<run>/`. `catalog-migrator` is dispatched
 * once, for the one judgement (which spec is the colour, how products group, the image cap), with no store
 * credential and no shell: it reads the POC's files and proposes flags, and code decides what is applied.
 *
 * What holds:
 *   - Skipped, with why: `catalog` off (capability, or the intake's `scope.catalog: false`), no target commerce, both
 *     sides on one platform, or no `parity catalog` module for one side.
 *   - Nothing is written before the dry plan is recorded (`catalog-plan`, with its hash and counts) and authorised:
 *     `catalog-load:<run>` (or `catalog-load:all`) in `autonomy.authorized`, or the owner's "load" on the question
 *     that shows that plan's counts. The approval is that plan's: the question is keyed by the hash, so a plan whose
 *     content changed is asked again, and the hash on disk is checked again right before the write.
 *   - A load that started resumes (`--resume`, from its manifest) and is never planned again: re-planning a
 *     half-written store would change the plan the owner approved. One writer per store is the catalog's own lock. A
 *     resumed load that fails again is the owner's question: retry, replan (a new run), or skip.
 *   - A verify that compared nothing fails; differences are said with their count, in a question, never a pass.
 *   - A missing or refused store credential is one question for the step. Output is redacted of the credential's
 *     values before it reaches a reason, an event or a question.
 *
 * ponytail: the load runs in sequence, as every step does: the run waits for it. Running it beside porting (as the
 * plugin's phase file does, detached) is a later optimisation; then the load becomes a job the router watches.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sources, targets } from "@decocms/catalog";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { type Question, parkQuestion, readQuestions } from "../questions.ts";
import { capabilitiesOff } from "../scope/capabilities.ts";
import type { OrgTools } from "../server/hub-accounts.ts";
import { type Cms, toolProcess } from "./content.ts";
import { contractGate, contractView } from "./contract.ts";
import type { ConventionsDeps, ConventionsOptions } from "./conventions.ts";
import { readEvents, readJson, readJsonl } from "./data.ts";
import { readResult } from "./discovery.ts";
import { type DispatchResult, dispatch } from "./dispatch.ts";
import { type Json, patchState } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";
import type { QuestionCode } from "./question-words.ts";
import { said } from "./target-repo.ts";

export interface CatalogDeps extends Omit<ConventionsDeps, "env"> {
  /** `parity catalog <args>` in the target repo, on catalog-migrator's store credential (`catalogProcess`). */
  catalog: Cms;
}

export type CatalogOutcome =
  | { status: "skipped"; reason: string }
  | { status: "loaded"; reason: string; run: string; differences: number }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "limited"; reason: string; resetAt?: string }
  | { status: "failed"; reason: string };

/** The grant prefix in `autonomy.authorized`, as `cms-write` authorises the CMS. */
export const CATALOG_LOAD = "catalog-load:";
/** A load is hours on a large catalog; past the catalog lock's own TTL another writer may take the store over. */
export const LOAD_TIMEOUT_MS = 6 * 60 * 60_000;
const ASK_CREDENTIAL = "catalog: credential";
const ASK_SOURCE = "catalog: source commerce";
/** The storefront commerce a source kind runs on; a deco storefront can sit on any, so it is not guessed. */
const KIND_COMMERCE: Record<string, string> = {
  "vtex-io": "vtex",
  faststore: "vtex",
  "faststore-v4": "vtex",
  wake: "wake",
  shopify: "shopify",
  "salesforce-commerce": "salesforce-commerce",
};
/** The flags the mapping may set: the user's decisions of `skills/catalog-migration`. `--keep-superseded` is not one. */
const MAPPING_FLAGS = [
  "--from-color-spec",
  "--from-size-spec",
  "--from-group-spec",
  "--from-style-ref-length",
  "--to-max-images",
];
/**
 * What each mapping value may be. The modules parse the numbers with `Number`: "8 images" is NaN, and a NaN image cap
 * keeps no image and records no `images-capped` divergence, so verify then compares a store with no images to a
 * payload with none and passes. A spec name is free text (VTEX spec names hold spaces), but never empty.
 */
const NUMERIC = /^\d{1,4}$/;
const SPEC_NAME = /^[^-\s](?:[^\n]*\S)?$/;
const VALUE_OF: Record<string, RegExp> = {
  "--from-color-spec": SPEC_NAME,
  "--from-size-spec": SPEC_NAME,
  "--from-group-spec": SPEC_NAME,
  "--from-style-ref-length": NUMERIC,
  "--to-max-images": NUMERIC,
};
const REFUSED = /\b40[13]\b|unauthori[sz]ed|forbidden|_TOKEN\b|credential/i;

const Mapping = z.object({
  ok: z.boolean(),
  mapping: z.array(
    z.object({
      flag: z.string(),
      value: z
        .string()
        .regex(/^[^-\s][^\n]*$/)
        .nullable(),
      why: z.string().min(1),
    }),
  ),
  signal: z.string(),
  blocked: z.string().nullable(),
});
type Line = z.infer<typeof Mapping>["mapping"][number];

const argvOf = (m: Line[], side: "from" | "to") =>
  m.flatMap((l) => (l.value !== null && l.flag.startsWith(`--${side}-`) ? [l.flag, l.value] : []));
const shown = (m: Line[]) =>
  m.map((l) => `${l.flag} ${l.value ?? "(default)"} (${l.why})`).join("; ") || "module defaults";

/** `parity catalog` as a child of this process, on catalog-migrator's store credential and nothing of the machine's. */
export const catalogProcess = (dir: string, orgTools?: (agent: string) => OrgTools): Cms =>
  toolProcess("catalog", "catalog-migrator")(dir, orgTools, LOAD_TIMEOUT_MS);

export async function runCatalog(
  o: ConventionsOptions,
  deps: CatalogDeps,
): Promise<CatalogOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (out: CatalogOutcome): CatalogOutcome => {
    emitEvent(dir, "catalog-end", out);
    return out;
  };
  const failed = (reason: string) => end({ status: "failed", reason });
  const gate = contractGate(dir);
  if (gate) return failed(`the catalog phase did not start: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return failed(`cannot read ${join(dir, "migration.json")}`);

  // ---- does this migration move a catalog ---------------------------------------------------------
  let off: string | undefined;
  try {
    off = capabilitiesOff(dir).catalog?.reason;
  } catch (e) {
    return failed((e as Error).message);
  }
  const item = (name: string) => contractView(dir).items.find((i) => i.item === name)?.value;
  if (item("catalog") === false) off ??= "intake: scope.catalog is false";
  if (off) return end({ status: "skipped", reason: `catalog is off (${off})` });
  const to = item("target-commerce");
  if (typeof to !== "string" || !to)
    return end({
      status: "skipped",
      reason: "no target commerce is recorded (target.commerce): the backend does not change",
    });
  const questions = readQuestions(dir);
  const last = (blocks: string) => questions.filter((q) => q.blocks === blocks).at(-1);
  const waiting = (q: Pick<Question, "id">, reason: string) =>
    end({ status: "waiting", reason, questionId: q.id });
  const ask = (
    code: QuestionCode,
    blocks: string,
    kind: "hard-stop" | "judgement",
    question: string,
    options: string[],
    why: string,
  ) => {
    const open = last(blocks);
    if (open?.status === "open") return waiting(open, why);
    const q = parkQuestion(dir, {
      code,
      kind,
      phase: "catalog",
      question,
      options,
      applied: "blocked",
      blocks,
    });
    if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
    return waiting(q.value, why);
  };
  const src: Json = state.source ?? {};
  const asked = last(ASK_SOURCE);
  const from =
    (typeof src.commerce === "string" ? src.commerce : undefined) ??
    KIND_COMMERCE[src.kind] ??
    KIND_COMMERCE[src.liveKind] ??
    (asked?.status === "answered"
      ? asked.answer?.trim().split(/\s+/)[0]?.toLowerCase()
      : undefined);
  if (!from)
    return ask(
      "catalog-source",
      ASK_SOURCE,
      "hard-stop",
      `The catalog phase moves the products to ${to}, and the run does not know which commerce platform production runs on (source ${src.kind ?? "unknown"}). Answer with the platform (${Object.keys(sources).join(", ")} have a catalog module), or "skip" to leave the catalog out.`,
      [...Object.keys(sources), "skip"],
      "the source's commerce platform is not recorded",
    );
  if (/^skip\b/i.test(from))
    return end({
      status: "skipped",
      reason: `${asked?.id} was answered "skip": no catalog is moved`,
    });
  if (from === to)
    return end({
      status: "skipped",
      reason: `both sides run on ${to}: the products are already in the store`,
    });
  if (!sources[from] || !targets[to])
    return end({
      status: "skipped",
      reason: `parity catalog has no ${!sources[from] ? `source module for ${from}` : `target module for ${to}`} (sources: ${Object.keys(sources).join(", ")}; targets: ${Object.keys(targets).join(", ")})`,
    });

  // ---- the store credential: one question for the step ------------------------------------------
  const credential = o.tools?.("catalog-migrator");
  const secrets = credential && "secrets" in credential ? Object.values(credential.secrets) : [];
  const clean = (s: string) => secrets.reduce((t, v) => (v ? t.split(v).join("[redacted]") : t), s);
  // Redacted before `said` cuts to 300 characters: a value crossing the cut would keep its head, and an exact match
  // does not find half a value.
  const tell = (r: { out: string; err: string }) => said({ out: clean(r.out), err: clean(r.err) });
  const credentialQuestion = (why: string) =>
    ask(
      "catalog-credential",
      ASK_CREDENTIAL,
      "hard-stop",
      `The ${to} store refuses the catalog: ${clean(why).slice(0, 300)}. An admin of the organization adds or renews its ${to} credential under Configurações › Credenciais; then answer "retry".`,
      ["retry"],
      `the ${to} credential is missing or refused`,
    );
  if (credential && "error" in credential) return credentialQuestion(credential.error);
  /** A phase's run; on a refusal, the question instead of a failure the router would count twice. */
  const phase = async (args: string[]) => {
    const r = await deps.catalog(args, signal);
    const refused = r.exit !== 0 && !signal.aborted && REFUSED.test(r.err);
    return { ...r, refused, line: tell(r) };
  };

  // ---- the run: one id, recorded once ------------------------------------------------------------
  const cat: Json = state.catalog ?? {};
  if (cat.verified === true && Array.isArray(cat.runs) && cat.runs.length)
    return end({
      status: "loaded",
      reason: `run ${cat.runs.at(-1)} was loaded and verified before`,
      run: String(cat.runs.at(-1)),
      differences: 0,
    });
  const newRun = () => {
    const id = `r${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 6)}`;
    patchState(
      dir,
      ["catalog"],
      (s) => {
        s.catalog = { ...s.catalog, runs: [...(s.catalog?.runs ?? []), id] };
      },
      "catalog",
    );
    return id;
  };
  let run = Array.isArray(cat.runs) ? cat.runs.at(-1) : undefined;
  if (typeof run !== "string" || !/^[\w-]+$/.test(run)) run = newRun();
  const home = join(dirname(dir), ".parity", "catalog", run);
  const planFile = join(home, "target", to, "plan.jsonl");
  const planHash = () =>
    existsSync(planFile)
      ? createHash("sha256").update(readFileSync(planFile)).digest("hex").slice(0, 16)
      : null;
  const mine = (type: string) => readEvents(dir).filter((e) => e.type === type && e.run === run);
  const fromArgs = [
    "--from",
    from,
    "--from-url",
    String(src.prodUrl ?? state.plan?.url ?? ""),
    "--from-scope",
    "all",
  ];
  const loads = mine("catalog-load");
  const manifest = join(home, "target", to, "manifest.jsonl");
  /** What a partial load wrote, from its manifest: the latest row per record. */
  const partial = () => {
    const latest = new Map<string, string>();
    for (const r of readJsonl<{ type?: string; key?: string; action?: string }>(manifest))
      latest.set(`${r.type}:${r.key}`, String(r.action));
    const n = (a: string) => [...latest.values()].filter((x) => x === a).length;
    return `${n("created")} created, ${n("updated")} updated, ${n("deleted")} deleted, ${n("failed")} failed`;
  };

  // ---- a load that started and is stuck: the owner's way out ----------------------------------------
  // A record the store refuses every time fails every `--resume` of the same plan, and the router's own question
  // offers only retry/stop. "replan" is a new run: `known()` reads every run's manifest for the store, so what this
  // one wrote plans as skip, and the new plan's hash is asked again. Only the owner picks "replan" or "skip".
  const stuck = loads.filter((e) => e.status === "failed" && e.question).at(-1);
  const sq = stuck ? questions.find((q) => q.id === stuck.question) : undefined;
  if (sq?.status === "open") return waiting(sq, String(stuck?.reason ?? ""));
  if (sq?.status === "answered" && !loads.some((e) => e.status === "done")) {
    if (/^\s*skip\b/i.test(sq.answer ?? ""))
      return end({
        status: "skipped",
        reason: `${sq.id} was answered "skip": run ${run} stays partial (${partial()})`,
      });
    if (/^\s*replan\b/i.test(sq.answer ?? "")) {
      const lines =
        mine("catalog-mapping")
          .filter((e) => e.status === "applied")
          .at(-1)?.lines ?? [];
      const next = newRun();
      // The owner's mapping carries over; only the plan is made again, from a fresh extract.
      emitEvent(dir, "catalog-mapping", {
        ...{ run: next, status: "applied", by: "replan", lines },
        question: sq.id,
        replaces: run,
      });
      return runCatalog(o, deps);
    }
  }
  const stuckQuestion = (why: string) => {
    const q = parkQuestion(dir, {
      code: "catalog-load-stuck",
      kind: "hard-stop",
      phase: "catalog",
      question: `${why}. So far run ${run} wrote: ${partial()} (${manifest}). Answer "retry" to resume the load once the cause is fixed, "replan" to plan anew in a new run (what was written plans as skip, and the new plan is asked for approval), or "skip" to leave the catalog partial.`,
      options: ["retry", "replan", "skip"],
      applied: "blocked",
      blocks: `catalog: load stuck ${run} #${loads.filter((e) => e.status === "failed").length + 1}`,
    });
    if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
    emitEvent(dir, "catalog-load", { run, status: "failed", reason: why, question: q.value.id });
    return waiting(q.value, why);
  };

  if (!loads.length) {
    // ---- the mapping: the one judgement, after the POC's extract and transform ------------------------
    let mapping: Json | undefined = mine("catalog-mapping").at(-1);
    const mq =
      mapping?.status === "proposed"
        ? questions.find((q) => q.id === mapping?.question)
        : undefined;
    if (mq?.status === "open") return waiting(mq, "the catalog's mapping waits for the owner");
    if (mq?.status === "answered") {
      const lines = /^\s*apply\b/i.test(mq.answer ?? "") ? (mapping?.lines as Line[]) : [];
      emitEvent(dir, "catalog-mapping", {
        run,
        status: "applied",
        by: "owner",
        lines,
        question: mq.id,
      });
      mapping = { status: "applied", lines };
    }
    if (mapping?.status !== "applied") {
      for (const args of [
        ["extract", "--run", run, ...fromArgs],
        ["transform", "--run", run, ...fromArgs],
      ]) {
        const r = await phase(args);
        if (r.refused) return credentialQuestion(r.line);
        if (r.exit !== 0)
          return failed(`catalog ${args[0]} failed, nothing was written: ${r.line}`);
      }
      const delegated = state.autonomy?.decisions === "delegated";
      let res: DispatchResult;
      try {
        res = await (deps.dispatch ?? dispatch)(
          {
            dir,
            agent: "catalog-migrator",
            prompt: skillPart("dispatch", "catalog-mapping", {
              run,
              from,
              to,
              home,
              flags: MAPPING_FLAGS.join(", "),
            }),
            cwd: dirname(dir),
            maxTurns: 30,
            maxBudgetUsd: 1,
            // It judges files: no shell, no writes, and no store credential (`tools` absent).
            withhold: ["Bash", "Write", "Agent"],
            task: { phase: "catalog", attempt: 1 },
            credential: o.credential,
            approvals: o.approvals,
            signal,
          },
          { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
        );
      } catch (e) {
        return failed(`catalog-migrator could not be dispatched: ${(e as Error).message}`);
      }
      if (res.status === "limited" && res.limit === "usage")
        return end({
          status: "limited",
          reason: `catalog-migrator hit the usage limit: ${res.reason ?? ""}`,
          ...(res.resetAt ? { resetAt: res.resetAt } : {}),
        });
      if (res.status !== "done")
        return failed(`catalog-migrator ${res.status}: ${res.reason ?? "no reason given"}`);
      const read = readResult("catalog-migrator", res.text, Mapping);
      if ("reason" in read) return failed(read.reason);
      const lines = read.data.mapping;
      const stray = lines.find((l) => !MAPPING_FLAGS.includes(l.flag));
      const bad = lines.find((l) => l.value !== null && !VALUE_OF[l.flag]?.test(l.value));
      if (!read.data.ok || stray || bad)
        return failed(
          stray
            ? `catalog-migrator proposed ${stray.flag}, which is not a mapping flag (${MAPPING_FLAGS.join(", ")})`
            : bad
              ? `catalog-migrator proposed ${bad.flag} "${bad.value}", which is not a valid value for it (${VALUE_OF[bad.flag]})`
              : `catalog-migrator could not propose a mapping: ${read.data.blocked ?? read.data.signal}`,
        );
      if (delegated) {
        for (const l of lines)
          emitEvent(dir, "decision", {
            ...{ surface: "catalog", delegated: true, by: "catalog", run },
            decision: `${l.flag} ${l.value ?? "(module default)"}`,
            why: l.why,
          });
        emitEvent(dir, "catalog-mapping", { run, status: "applied", by: "delegated", lines });
        mapping = { status: "applied", lines };
      } else {
        const q = parkQuestion(dir, {
          code: "catalog-mapping",
          kind: "judgement",
          phase: "catalog",
          question: `The catalog of run ${run} (${from} → ${to}) needs its mapping decided, and decisions are the owner's. catalog-migrator proposes: ${shown(lines)}. Answer "apply" to plan with this mapping, or "defaults" to plan with the modules' defaults. Nothing is written to the store before you approve the plan.`,
          options: ["apply", "defaults"],
          applied: "blocked",
          blocks: `catalog: mapping ${run}`,
        });
        if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
        emitEvent(dir, "catalog-mapping", { run, status: "proposed", lines, question: q.value.id });
        return waiting(q.value, "the catalog's mapping waits for the owner");
      }
    }

    // ---- the dry plan, recorded before anything is written -------------------------------------------
    const lines = (mapping?.lines ?? []) as Line[];
    const toArgs = ["--to", to, ...argvOf(lines, "to")];
    const recorded = mine("catalog-plan").at(-1);
    if (!recorded || recorded.hash !== planHash()) {
      // A replanned run has the owner's mapping but nothing extracted yet.
      const extract =
        mapping?.by === "replan" && !recorded ? [["extract", "--run", run, ...fromArgs]] : [];
      for (const args of [
        ...extract,
        ["transform", "--run", run, ...fromArgs, ...argvOf(lines, "from")],
        ["plan", "--run", run, ...toArgs],
      ]) {
        const r = await phase(args);
        if (r.refused) return credentialQuestion(r.line);
        if (r.exit !== 0)
          return failed(`catalog ${args[0]} failed, nothing was written: ${r.line}`);
      }
      const summary = readJson<{
        ops?: Record<string, number>;
        superseded?: number;
        writes?: number;
      }>(join(home, "target", to, "plan.json"));
      const hash = planHash();
      if (!summary?.ops || !hash)
        return failed(`catalog plan wrote no plan.json/plan.jsonl in ${home}`);
      const count = (re: RegExp) =>
        Object.entries(summary.ops ?? {}).reduce(
          (n, [k, v]) => n + (re.test(k) ? Number(v) || 0 : 0),
          0,
        );
      const counts = {
        creates: count(/:create$/),
        updates: count(/:update(-commerce)?$/),
        skips: count(/:skip$/),
        other: count(/:(attach|cleanup)$/),
        superseded: Number(summary.superseded) || 0,
      };
      // A plan of nothing is no catalog: a source that read zero products would otherwise load "successfully".
      if (!Object.values(counts).some(Boolean))
        return failed(`the catalog plan of run ${run} has no record: nothing to load`);
      emitEvent(dir, "catalog-plan", { run, hash, counts, toArgs });
    }
  }

  // ---- the approval: this plan's, by hash ------------------------------------------------------------
  const plan = mine("catalog-plan").at(-1);
  if (!plan?.hash)
    return failed(`no dry plan is recorded for run ${run}: nothing is written without one`);
  if (planHash() !== plan.hash) {
    const why = `plan.jsonl of run ${run} is not the plan that was recorded (${plan.hash}): nothing is written`;
    // A load of it started, so the step never plans this run again; only a new run plans anew.
    return loads.length ? stuckQuestion(why) : failed(`${why}; run the step again to plan anew`);
  }
  const c = plan.counts as Record<string, number>;
  const counted = `${c.creates} create(s), ${c.updates} update(s), ${c.skips} skip(s), ${c.other} attach/cleanup, ${c.superseded} superseded record(s) deleted`;
  // `rollback` deletes only what the manifest marks created: updates over records already in the store and the
  // superseded records the load deletes are final, and the owner reads that before saying yes.
  const lasting = (c.updates || 0) + (c.superseded || 0);
  const undo = `\`parity catalog rollback\` deletes the ${c.creates} record(s) this load creates; the ${c.updates} update(s) and ${c.superseded} deletion(s) cannot be undone`;
  const final = lasting
    ? `This load changes or deletes ${lasting} record(s) already in the live ${to} store, and that cannot be undone. `
    : "";
  const authorized: unknown[] = Array.isArray(state.autonomy?.authorized)
    ? state.autonomy.authorized
    : [];
  if (!authorized.includes(`${CATALOG_LOAD}${run}`) && !authorized.includes(`${CATALOG_LOAD}all`)) {
    const blocks = `catalog: load ${run} ${plan.hash}`;
    const q = last(blocks);
    if (q?.status !== "answered")
      return ask(
        "catalog-load-approve",
        blocks,
        "hard-stop",
        `${final}Approve the catalog plan of run ${run} (${from} → ${to}) for load: ${counted}. The plan is ${join(home, "target", to, "plan.jsonl")}. A load writes to the live ${to} store; ${undo}. The contract does not grant ${CATALOG_LOAD}${run}. Answer "load" to write this plan, or "skip" to leave the catalog out.`,
        ["load", "skip"],
        `the catalog plan of run ${run} waits for approval`,
      );
    if (!/^\s*load\b/i.test(q.answer ?? ""))
      return end({
        status: "skipped",
        reason: `${q.id} was answered "${q.answer}": nothing is written to the store`,
      });
  }

  // ---- the load: resumed from the manifest, never restarted ----------------------------------------
  const toArgs = (plan.toArgs as string[]) ?? ["--to", to];
  if (!loads.some((e) => e.status === "done")) {
    const resume = loads.length > 0 || existsSync(join(home, "target", to, "manifest.jsonl"));
    emitEvent(dir, "catalog-load", { run, status: "started", hash: plan.hash, resume });
    const r = await phase([
      "load",
      "--run",
      run,
      ...toArgs,
      "--yes",
      ...(resume ? ["--resume"] : []),
    ]);
    if (r.refused) return credentialQuestion(r.line);
    // A resumed load that fails again fails the same way on the next resume: the owner decides, not a retry count.
    if (r.exit !== 0 && resume && !signal.aborted)
      return stuckQuestion(`catalog load of run ${run} failed again on resume: ${r.line}`);
    if (r.exit !== 0)
      return failed(
        `${signal.aborted ? "the load was stopped" : `catalog load failed: ${r.line}`}; the next try resumes from its manifest`,
      );
    emitEvent(dir, "catalog-load", { run, status: "done", hash: plan.hash });
  }

  // ---- verify: nothing compared is a failure, differences are counted and asked ------------------------
  const lastVerify = mine("catalog-verify").at(-1);
  const vq = lastVerify?.question ? questions.find((q) => q.id === lastVerify.question) : undefined;
  if (vq?.status === "open") return waiting(vq, String(lastVerify?.reason ?? ""));
  if (vq?.status === "answered" && /^\s*accept\b/i.test(vq.answer ?? ""))
    return end({
      status: "loaded",
      reason: `run ${run} loaded; ${lastVerify?.differences} difference(s) accepted by the owner (${vq.id})`,
      run,
      differences: Number(lastVerify?.differences) || 0,
    });
  const cand = candidateOf(state);
  const r = await phase([
    "verify",
    "--run",
    run,
    ...toArgs,
    ...(cand ? ["--storefront", cand] : []),
  ]);
  if (r.refused) return credentialQuestion(r.line);
  const v = readJson<{
    sample?: { checked?: number; mismatches?: unknown[] };
    storefront?: { pdpChecked?: number; pdp200?: number } | string;
  }>(join(home, "target", to, "verify.json"));
  const checked = Number(v?.sample?.checked) || 0;
  if (!checked) return failed(`catalog verify compared nothing for run ${run}: ${r.line}`);
  const pdp = typeof v?.storefront === "object" ? v.storefront : undefined;
  const mismatches = v?.sample?.mismatches?.length ?? 0;
  const badPdp = pdp ? (Number(pdp.pdpChecked) || 0) - (Number(pdp.pdp200) || 0) : 0;
  const differences = mismatches + badPdp;
  if (r.exit !== 0 && !differences) return failed(`catalog verify of run ${run} failed: ${r.line}`);
  // Counted: a candidate whose verify opened no PDP must not read as PDPs checked.
  const where = pdp?.pdpChecked
    ? `${pdp.pdp200 ?? 0} of ${pdp.pdpChecked} PDP(s) answered 200 on ${cand}`
    : `no PDP was checked (${cand ? `none was opened on ${cand}` : "no candidate is recorded"})`;
  if (r.exit === 0 && !differences) {
    patchState(
      dir,
      ["catalog"],
      (s) => {
        s.catalog = { ...s.catalog, verified: true };
      },
      "catalog",
    );
    return end({
      status: "loaded",
      reason: `run ${run} loaded and verified: ${checked} record(s) read back, ${where}`,
      run,
      differences: 0,
    });
  }
  const why = `catalog verify of run ${run} found ${differences} difference(s): ${mismatches} of ${checked} record(s) read back differ, ${badPdp} PDP(s) not 200`;
  const q = parkQuestion(dir, {
    code: "catalog-verify",
    kind: "hard-stop",
    phase: "catalog",
    question: `${why} (${join(home, "target", to, "verify.json")}). Answer "accept" to go on with them as known differences, or "retry" to verify again once they are fixed.`,
    options: ["accept", "retry"],
    applied: "blocked",
    blocks: `catalog: verify ${run} #${mine("catalog-verify").length + 1}`,
  });
  if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
  emitEvent(dir, "catalog-verify", { run, differences, reason: why, question: q.value.id });
  return waiting(q.value, why);
}

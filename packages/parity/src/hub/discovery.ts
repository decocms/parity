/**
 * Discovery in the hub (#966 b): `scout` maps the source, and code decides what of its answer is recorded.
 * It replaces the `discovery` phase of `skills/migration-orchestrator/phases/discovery.md` that an LLM ran in a
 * chat, for the part a model is needed for (the live fingerprint, the source repo, the scope's shape). The
 * contract part is `contract.ts`.
 *
 * What holds:
 *   - Only after a confirmed contract (`contractGate`): a dispatch spends the owner's budget, and the contract
 *     is where the owner said how much. Without it this refuses, as the run does.
 *   - An empty or partial answer is a failure with its reason, never "discovered": no result line, a field the
 *     schema wants and did not get, a directory nobody can open, a search that looked nowhere.
 *   - What is recorded already is kept. Each key is written only where the state has none, so an answer the
 *     owner or an earlier discovery gave is never replaced by a model's. `source.snapshot` is written once, by
 *     code (git), never from what the model says.
 *   - The source gate is the owner's: scout never sets `live-only`, and an answer that contradicts what the
 *     owner stated (a repo found while they said there is no code) is parked for them, not settled here.
 *
 * Each key goes to its existing home: `source`, `siteProfile`, `milestones` and `provenance` in migration.json
 * (`state-layout.ts`), the route list in `routes.json` through `writeRoutesScope`, the only writer.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { type Intake, parseIntake } from "../intake/schema.ts";
import { skillPart } from "../llm/skill.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { resolveRoutesScope, writeRoutesScope } from "../scope/routes.ts";
import { contractGate } from "./contract.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import {
  type DispatchDeps,
  type DispatchInput,
  type DispatchResult,
  dispatch,
} from "./dispatch.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** Read-only, one site: the page loop's triager is the closest in size. */
const SCOUT_LIMITS = { maxTurns: 40, maxBudgetUsd: 2 };

const PATTERN = /^\/[^\s?#]*$/;
/** `agents/scout.md`: a directory with one of these names is the migration's target, never its source. */
const TARGET_NAME = /-(tanstack|faststore|next|cand)$/;

const Answer = z.object({
  source: z.object({
    kind: z.string().min(1),
    dir: z.string().min(1).nullable(),
    liveKind: z.string().min(1).nullable().optional(),
    confidence: z.enum(["high", "medium", "low"]),
    evidence: z.array(z.string().min(1)),
    searched: z.array(z.string().min(1)),
  }),
  siteProfile: z.enum(["commerce", "content"]),
  routes: z
    .object({
      allow: z
        .array(z.string().regex(PATTERN))
        .min(1)
        // Recorded, it would stop every later discovery from recording the real scope.
        .refine((a) => !a.includes("/**"), "the whole domain is null, never /**"),
      deny: z.array(z.string().regex(PATTERN)).optional(),
    })
    .nullable(),
  milestones: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        pages: z.array(z.string().min(1)).min(1),
        flows: z.array(z.string()).default([]),
      }),
    )
    .optional(),
});
export type ScoutAnswer = z.infer<typeof Answer>;

/** The last `PARITY_RESULT:` line of `agent`'s reply, read with `schema`. A reason when it is not usable. */
export function readResult<T>(
  agent: string,
  text: string | undefined,
  schema: z.ZodType<T>,
): { data: T } | { reason: string } {
  const line = String(text ?? "")
    .split("\n")
    .reverse()
    .find((l) => /PARITY_RESULT:\s*\{/.test(l));
  if (!line) return { reason: `${agent} ended with no PARITY_RESULT line` };
  let raw: unknown;
  try {
    raw = JSON.parse(line.replace(/^.*?PARITY_RESULT:\s*/, ""));
  } catch (e) {
    return { reason: `${agent}'s PARITY_RESULT is not JSON: ${(e as Error).message}` };
  }
  const r = schema.safeParse(raw);
  if (!r.success)
    return {
      reason: `${agent}'s answer is incomplete: ${r.error.issues
        .slice(0, 6)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    };
  return { data: r.data };
}

/** The last `PARITY_RESULT:` line, checked against what discovery records. A reason when it is not usable. */
export function readScoutAnswer(
  text: string | undefined,
  o: { noCode?: boolean } = {},
): { answer: ScoutAnswer } | { reason: string } {
  const r = readResult("scout", text, Answer);
  if ("reason" in r) return r;
  const a = r.data;
  // Shapes the schema cannot see. "We looked here and found nothing" is an answer; "we looked nowhere" is not,
  // unless the owner said there is no code: then nobody was to look, and nowhere is the answer.
  if (!a.source.dir && !a.source.searched.length && !o.noCode)
    return { reason: "scout found no source and says it searched nowhere" };
  if (a.source.kind !== "unknown" && !a.source.evidence.length)
    return { reason: `scout says the source is ${a.source.kind} with no evidence` };
  if (a.source.dir) {
    if (!isAbsolute(a.source.dir))
      return { reason: `scout's source dir is not absolute: ${a.source.dir}` };
    if (TARGET_NAME.test(basename(a.source.dir)))
      return {
        reason: `scout's source dir is a migration target, not its source: ${a.source.dir}`,
      };
    if (!isDir(a.source.dir))
      return { reason: `scout's source dir does not exist: ${a.source.dir}` };
  }
  return { answer: a };
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** What a parked source question blocks: how its answer is found again. */
const SOURCE_QUESTION = "discovery: source";

/** The migration's own checkout, or a directory that holds it: its target, never its source. */
const holdsMigration = (found: string, dir: string, state: Json) =>
  [dir, state.target?.dir].some(
    (d) => typeof d === "string" && !relative(resolve(found), resolve(d)).startsWith(".."),
  );

type Git = (cwd: string, args: string[]) => { status: number; stdout: string };
const realGit: Git = (cwd, args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 30_000 });
  return { status: r.status ?? 1, stdout: (r.stdout ?? "").trim() };
};

/**
 * The commit the migration is cut from (`phases/discovery.md`, "record the cut commit"). No fetch: the
 * count behind is against the upstream the checkout last saw, and the older commit is the conservative cut.
 */
function sourceSnapshot(
  dir: string,
  git: Git = realGit,
  now = () => new Date(),
): { sha: string; branch: string; recordedAt: string; dirty: boolean; behind?: number } | null {
  const sha = git(dir, ["rev-parse", "HEAD"]);
  if (sha.status !== 0 || !/^[0-9a-f]{40}$/.test(sha.stdout)) return null;
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "HEAD";
  const behind = git(dir, ["rev-list", "--count", "HEAD..@{upstream}"]);
  const dirty = git(dir, ["status", "--porcelain"]);
  return {
    sha: sha.stdout,
    branch,
    recordedAt: now().toISOString(),
    dirty: dirty.status !== 0 || dirty.stdout.length > 0,
    ...(behind.status === 0 && Number(behind.stdout) > 0 ? { behind: Number(behind.stdout) } : {}),
  };
}

export type DiscoveryOutcome =
  | { status: "discovered"; recorded: string[]; kept: string[]; dispatchId: string }
  /** The owner has to settle something first (the source gate): parked, nothing recorded about it. */
  | { status: "waiting"; reason: string; questionId: string; dispatchId?: string }
  | { status: "failed"; reason: string; dispatchId?: string };

export interface DiscoveryOptions {
  /** The migration's `.parity/`. */
  dir: string;
  /** A git worktree scout runs in (it writes nothing). Default: `target.dir`, else the repo that holds `dir`. */
  cwd?: string;
  credential?: DispatchInput["credential"];
  tools?: DispatchInput["tools"];
  approvals?: DispatchInput["approvals"];
  signal?: AbortSignal;
}

export interface DiscoveryDeps extends DispatchDeps {
  /** The real `dispatch` unless a test hands one in. */
  dispatch?: (input: DispatchInput, deps: DispatchDeps) => Promise<DispatchResult>;
  git?: Git;
  now?: () => Date;
}

function readIntake(dir: string): Intake | null {
  try {
    return parseIntake(JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"))).intake ?? null;
  } catch {
    return null;
  }
}

/**
 * The owner's last answer to the parked source question, or null when it settles nothing: none was given, or it
 * names a directory that is not there, and the question is asked again.
 */
function sourceRuling(dir: string): "live-only" | { dir: string } | null {
  const q = readQuestions(dir)
    .filter((x) => x.blocks === SOURCE_QUESTION && x.status === "answered")
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
    .at(-1);
  const said = q?.answer?.trim() ?? "";
  const word = said.toLowerCase();
  if (word === "live-only") return word;
  return isAbsolute(said) && isDir(said) && !TARGET_NAME.test(basename(said)) ? { dir: said } : null;
}

/** The last discovery's end, for the run router's input: what is on record, never a guess. */
export function lastDiscovery(
  events: Array<{ type: string; [k: string]: unknown }>,
): { status: DiscoveryOutcome["status"]; reason?: string } | null {
  const e = events.filter((x) => x.type === "discovery-end").at(-1);
  return e
    ? { status: e.status as DiscoveryOutcome["status"], reason: e.reason as string | undefined }
    : null;
}

export async function runDiscovery(
  o: DiscoveryOptions,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryOutcome> {
  const dir = resolve(o.dir);
  const end = (out: DiscoveryOutcome): DiscoveryOutcome => {
    emitEvent(dir, "discovery-end", {
      status: out.status,
      ...("reason" in out ? { reason: out.reason } : {}),
      ...(out.status === "discovered" ? { recorded: out.recorded, kept: out.kept } : {}),
      // The run router waits on this question, by id, before it runs discovery again.
      ...(out.status === "waiting" ? { question: out.questionId } : {}),
      ...(out.dispatchId ? { dispatch: out.dispatchId } : {}),
    });
    return out;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `discovery did not start: ${gate}` });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  const intake = readIntake(dir);
  const prodUrl: string | undefined = state.source?.prodUrl ?? intake?.site.prodUrl;
  // What the owner answered when an earlier discovery parked the source: it settles this one, over the intake.
  const ruling = sourceRuling(dir);
  const sourceDir: string | undefined =
    ruling && typeof ruling === "object"
      ? ruling.dir
      : state.source?.repo && isDir(state.source.repo)
        ? state.source.repo
        : intake?.source?.dir;
  const codeAccess = intake?.source?.design
    ? "design"
    : (intake?.source?.codeAccess ?? "not stated");
  // The owner said there is no code (or answered `live-only` to the parked source): scout is told to search nothing,
  // and why is recorded with its empty `searched`.
  const noCode: string | null = state.source?.confirmed
    ? state.source.confirmed === "live-only"
      ? "the source is recorded live-only"
      : null
    : intake?.source?.design
      ? null
      : ruling
        ? ruling === "live-only"
          ? 'the owner answered "live-only" to the source question'
          : null
        : intake?.source?.codeAccess === "none"
          ? "the owner said there is no code access (codeAccess: none)"
          : null;
  const cwd = o.cwd ?? state.target?.dir ?? dirname(dir);
  if (!state.source?.confirmed) {
    // Already asked: a second scout would cost the same and ask the same thing under another id.
    const open = readQuestions(dir).find(
      (q) => q.blocks === SOURCE_QUESTION && q.status === "open",
    );
    if (open)
      return end({
        status: "waiting",
        reason: `${open.id} is not answered yet`,
        questionId: open.id,
      });
    if (sourceDir && !isDir(sourceDir))
      return end({
        status: "failed",
        reason: `the source checkout at ${sourceDir} does not exist`,
      });
  }

  emitEvent(dir, "discovery-start", { agent: "scout" });
  const prompt = [
    "task: full-discovery",
    "",
    skillPart("dispatch", "discovery", {
      prodUrl: prodUrl ?? "unknown",
      sourceDir: sourceDir && isDir(sourceDir) ? sourceDir : "none",
      codeAccess,
      sourceStep: noCode
        ? skillPart("dispatch", "discovery-no-code")
        : skillPart("dispatch", "discovery-find"),
      target: state.target?.platform ?? intake?.target?.id ?? "unknown",
      routesFile: join(dir, "routes.json"),
    }),
  ].join("\n");
  let res: DispatchResult;
  try {
    res = await (deps.dispatch ?? dispatch)(
      {
        dir,
        agent: "scout",
        prompt,
        cwd,
        ...SCOUT_LIMITS,
        task: { phase: "discovery" },
        credential: o.credential,
        tools: o.tools,
        approvals: o.approvals,
        signal: o.signal,
      },
      { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
    );
  } catch (e) {
    return end({
      status: "failed",
      reason: `scout could not be dispatched: ${(e as Error).message}`,
    });
  }
  const dispatchId = res.dispatchId;
  if (res.status !== "done")
    return end({
      status: "failed",
      reason: `scout ${res.status}: ${res.reason ?? "no reason given"}`,
      dispatchId,
    });
  const read = readScoutAnswer(res.text, { noCode: !!noCode });
  if ("reason" in read) return end({ status: "failed", reason: read.reason, dispatchId });
  const a = read.answer;

  // ---- the source gate: the owner's words, read against what scout found ----------------------------
  const said = intake?.source;
  const liveOnly = ruling ? ruling === "live-only" : said?.codeAccess === "none";
  const confirmed: string | null = state.source?.confirmed
    ? null // settled already: kept
    : said?.design
      ? "design"
      : liveOnly
        ? "live-only"
        : sourceDir
          ? "repo"
          : null;
  // A directory only scout named is an offer, never the answer: it reads the live site, whose text could steer it
  // to someone else's checkout, and every later agent reads the source it is given.
  const offer = a.source.dir && !holdsMigration(a.source.dir, dir, state) ? a.source.dir : null;
  const contradicts =
    !state.source?.confirmed &&
    !ruling &&
    said?.codeAccess === "none" &&
    (offer !== null || a.source.kind === "deco-fresh");
  if (contradicts || (!state.source?.confirmed && confirmed === null)) {
    const why = contradicts
      ? `the owner said there is no source code, and scout found ${offer ? `a repository at ${offer}` : "a deco-fresh site, whose code exists"} (${a.source.evidence.slice(0, 3).join(", ")})`
      : offer
        ? `scout found a repository at ${offer} (confidence: ${a.source.confidence}; ${a.source.evidence.slice(0, 3).join(", ")}), and the owner did not name one`
        : `no source repository was found (searched: ${a.source.searched.slice(0, 5).join(", ")}), and the owner did not say there is none`;
    const q = parkQuestion(dir, {
      code: "discovery-source",
      kind: "hard-stop",
      phase: "discovery",
      question: `Source of the migration: ${why}. Answer with the absolute path of a checkout on this machine, or "live-only" (every component rebuilt from the live site).`,
      // The path itself, so that the answer names a directory whatever a later scout finds.
      options: [...(offer ? [offer] : []), "live-only"],
      applied: "blocked",
      blocks: SOURCE_QUESTION,
    });
    if (!q.ok)
      return end({
        status: "failed",
        reason: `the source question could not be parked: ${q.error}`,
        dispatchId,
      });
    return end({ status: "waiting", reason: why, questionId: q.value.id, dispatchId });
  }

  // ---- the content scope needs its own milestones ------------------------------------------------
  const intakeMilestones = intake?.scope?.milestones;
  if (
    a.siteProfile === "content" &&
    !state.milestones?.length &&
    !intakeMilestones?.length &&
    !a.milestones?.length
  )
    return end({
      status: "failed",
      reason:
        "scout says the scope is content and names no milestone: the purchase journey is not a content site's",
      dispatchId,
    });

  // ---- one write, only where nothing is recorded -------------------------------------------------
  const recorded: string[] = [];
  const kept: string[] = [];
  let failed = null as string | null;
  let wroteRoutes = false;
  const now = deps.now ?? (() => new Date());
  withWriteLock(dir, () => {
    const s = readJson<Json>(join(dir, "migration.json"));
    if (!s) {
      failed = `cannot read ${join(dir, "migration.json")}`;
      return;
    }
    const prov: Json = { ...s.provenance };
    const found: Json = {
      // The owner's only: it is the production side of every run, and scout's would be a host a model chose.
      prodUrl,
      kind: said?.design ? "figma" : liveOnly ? "live-only" : a.source.kind,
      liveKind: a.source.liveKind ?? undefined,
      repo: confirmed === "repo" ? sourceDir : undefined,
      confirmed: confirmed ?? undefined,
      searched: a.source.searched,
      // Said, so an empty `searched` reads as the owner's word and not as a scout that skipped its search.
      notSearched: noCode && !a.source.searched.length ? noCode : undefined,
      evidence: a.source.evidence,
    };
    const src: Json = { ...s.source };
    for (const [k, v] of Object.entries(found)) {
      if (v === undefined) continue;
      if (src[k] !== undefined && src[k] !== null) kept.push(`source.${k}`);
      else {
        src[k] = v;
        recorded.push(`source.${k}`);
      }
    }
    // Once per migration, from the checkout itself: a resume that finds a newer HEAD keeps the real cut.
    if (src.snapshot !== undefined) kept.push("source.snapshot");
    else if (src.confirmed === "repo") {
      const snap =
        typeof src.repo === "string" && isDir(src.repo)
          ? sourceSnapshot(src.repo, deps.git, now)
          : null;
      if (!snap) {
        failed = `the source at ${src.repo} has no commit to record as the cut (git rev-parse HEAD failed)`;
        return;
      }
      src.snapshot = snap;
      recorded.push("source.snapshot");
    }
    s.source = src;
    prov.source ??= said?.design || said?.codeAccess ? "intake" : "detected";
    if (s.siteProfile !== undefined) kept.push("siteProfile");
    else {
      s.siteProfile = a.siteProfile;
      prov.siteProfile ??= "detected";
      recorded.push("siteProfile");
    }
    if (s.milestones?.length) kept.push("milestones");
    else if (intakeMilestones?.length) {
      s.milestones = intakeMilestones;
      prov.milestones ??= "intake";
      recorded.push("milestones");
    } else if (a.milestones?.length) {
      s.milestones = a.milestones;
      prov.milestones ??= "detected";
      recorded.push("milestones");
    }
    s.provenance = prov;
    writeStateAtomic(dir, s);
    // Its own file and its own writer, read and written under the same lock. An invalid file is the owner's to fix:
    // never replaced from here.
    if (resolveRoutesScope(dir).state !== "none") kept.push("routes");
    else if (a.routes) {
      writeRoutesScope(dir, { allow: a.routes.allow, deny: a.routes.deny }, "discovery");
      wroteRoutes = true;
    }
  });
  if (failed) return end({ status: "failed", reason: failed, dispatchId });
  const keys = [...new Set(recorded.map((k) => k.split(".")[0] as string))];
  for (const key of [...keys, "provenance"]) emitEvent(dir, "state-set", { key, by: "discovery" });
  if (wroteRoutes) recorded.push("routes");
  return end({ status: "discovered", recorded, kept, dispatchId });
}

/**
 * "Ver e testar": a person opens a finished component on the new site, alive, to hover it, open its menu and type in
 * it, beside the current store's. A picture (component-shot.ts) cannot answer "does it work"; this can.
 *
 * It is served by the previews the hub already builds (preview-run.ts), under one key per migration (`live`): one
 * at a time, because each is a full install and build of the target. Two people asking for the same commit share
 * it; asking for another commit while someone looked in the last minutes is refused with who and what, never a
 * silent swap under the first person's eyes. It stays up while a screen polls with `looking` and `IDLE_MS` after,
 * then stops by itself.
 *
 * It is never an agent's place: it asks `parity capacity` like the agents' previews do, and an agent's preview that
 * finds no room stops it (preview-run.ts, `evictLive`) and says so on the person's screen. Nothing here reads the run's
 * state beyond the plan and the branches, so it works while the run is paused.
 *
 * Which commit: the batch's branch when the component landed there, else its own port branch while it exists, else
 * the migration's branch. On the migration's branch, a preview the page loop already serves at that commit is used
 * as is, and left running afterwards: it is the loop's, not this screen's.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { capacityExitCode } from "../commands/capacity.ts";
import { emitEvent } from "../events.ts";
import { loadPlan } from "../migrate/plan.ts";
import { addTask, readEvents, readJson } from "./data.ts";
import { machineCapacity } from "./milestones.ts";
import { portingGit } from "./porting-git.ts";
import { batchOf } from "./porting-input.ts";
import {
  type EnsureOptions,
  type PreviewAnswer,
  ensurePreview,
  isOurs,
  keyOfBranch,
  readPreviews,
  stopPreview,
} from "./preview-run.ts";
import { componentBranch } from "./worker.ts";

/** The whole new site, for a page: no component, the migration's branch (`component: ""`). */
export const SITE = "";
/** The one live preview of a migration. */
export const LIVE_KEY = "live";
/** "Some minutes after" the last screen that looked. */
export const IDLE_MS = 5 * 60_000;
const TICK_MS = 15_000;
/** The bench is asked once per commit and component, and never waits long: the page is there either way. */
const PROBE_MS = 10_000;
/** A URL past this is refused by some servers: the component is then shown on its page, said as such. */
const MAX_PROPS_URL = 12_000;

export type LiveState = "starting" | "up" | "failed" | "no-room" | "waiting" | "stopped";
/** Why it is not up, as a code the screen words in Portuguese (`cockpit/src/lib/live-words.ts`). */
export type LiveWhy =
  | "no-room"
  | "no-branch"
  | "no-preview"
  | "build-failed"
  | "idle"
  | "stopped"
  | "agent-needed"
  | "gone";

export interface LiveSession {
  state: LiveState;
  /** The component it was started for; another on the same commit is shown by the same server. */
  component: string;
  branch: string;
  sha: string | null;
  by: string;
  startedAt: number;
  upAt?: number;
  lastSeen: number;
  stoppedAt?: number;
  url?: string;
  /** The preview's checkout, where the CMS blocks are read from. */
  cwd?: string;
  /** The page loop's preview of the migration's branch, used as is: never stopped from here. */
  borrowed?: boolean;
  why?: LiveWhy;
  detail?: string;
  /** What the capacity check said, when it said no. */
  limitedBy?: string;
  abort?: AbortController;
  bench?: Map<string, Bench>;
}

/** How one component is mounted in the live preview. */
export type Bench =
  | { mode: "bench"; path: string }
  | { mode: "page"; why: "no-route" | "no-block" | "too-big"; status?: number };

export interface LiveDeps {
  repoDir: string;
  now?: () => number;
  ensure?: (dir: string, o: EnsureOptions) => Promise<PreviewAnswer>;
  /** The commit a branch has on the remote; null = it has none. */
  remote?: (branch: string) => Promise<string | null>;
  room?: () => { ok: boolean; limitedBy?: string };
  /** `GET url` → status, for the bench route. */
  probe?: (url: string) => Promise<number>;
  stop?: (dir: string, key: string) => Promise<unknown>;
}

const sessions = new Map<string, LiveSession>();
/** The deps of the last start per migration: the idle stop and the wait for room need them after the request. */
const depsOf = new Map<string, LiveDeps>();
let timer: NodeJS.Timeout | null = null;

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type State = Record<string, any>;
const stateOf = (dir: string) => readJson<State>(join(dir, "migration.json"));

function roomOf(dir: string): { ok: boolean; limitedBy?: string } {
  const r = machineCapacity(dir, stateOf(dir)?.budget?.maxParallel);
  return capacityExitCode(r) === 0 ? { ok: true } : { ok: false, limitedBy: r.limitedBy };
}

/** The branch the component is on now, and why that one. */
export async function liveBranch(
  dir: string,
  component: string,
  remote: (b: string) => Promise<string | null>,
): Promise<{ branch: string; sha: string } | null> {
  const batch = component === SITE ? null : batchOf(readEvents(dir));
  const main = stateOf(dir)?.target?.branch;
  const tries = [
    batch?.landed.includes(component) ? batch.branch : null,
    // Ported on its own branch and not landed yet: that branch is where its code is.
    batch ? componentBranch(batch, component) : null,
    typeof main === "string" ? main : null,
  ].filter((b): b is string => !!b);
  for (const branch of tries) {
    const sha = await remote(branch).catch(() => null);
    if (sha) return { branch, sha };
  }
  return null;
}

/** What a screen reads: the session without its handles, and how the component is mounted. */
export function liveView(
  dir: string,
  component?: string,
  o: { looking?: boolean; now?: () => number } = {},
) {
  const s = sessions.get(dir);
  const now = (o.now ?? depsOf.get(dir)?.now ?? Date.now)();
  if (s && o.looking && s.state !== "stopped" && s.state !== "failed") s.lastSeen = now;
  if (s?.state === "up" && !s.borrowed && !stillThere(dir, s))
    end(dir, s, evicted(dir) ? "agent-needed" : "gone");
  const row = component ? loadPlan(dir)?.components.find((c) => c.name === component) : undefined;
  const pages =
    component && row
      ? (loadPlan(dir)
          ?.pages.filter((p) => p.components?.includes(component))
          .map((p) => p.path) ?? [])
      : [];
  const prodShot = component
    ? readEvents(dir)
        .filter(
          (e) =>
            e.type === "component-shot" && e.component === component && e.side === "prod" && e.file,
        )
        .map((e) => ({ file: String(e.file), viewport: String(e.viewport) }))
        .slice(-2)
    : [];
  const state = stateOf(dir);
  return {
    ...(s
      ? {
          live: {
            state: s.state,
            component: s.component,
            branch: s.branch,
            sha: s.sha,
            by: s.by,
            startedAt: new Date(s.startedAt).toISOString(),
            ...(s.upAt ? { upAt: new Date(s.upAt).toISOString() } : {}),
            ...(s.stoppedAt ? { stoppedAt: new Date(s.stoppedAt).toISOString() } : {}),
            ...(s.state === "up" || s.state === "starting" || s.state === "waiting"
              ? { stopAt: new Date(s.lastSeen + IDLE_MS).toISOString() }
              : {}),
            ...(s.url ? { url: s.url } : {}),
            ...(s.borrowed ? { borrowed: true } : {}),
            ...(s.why ? { why: s.why } : {}),
            ...(s.detail ? { detail: s.detail } : {}),
            ...(s.limitedBy ? { limitedBy: s.limitedBy } : {}),
            ...(s.state === "starting" ? { phase: phaseOf(dir) } : {}),
            ...(component && s.bench?.get(component) ? { bench: s.bench.get(component) } : {}),
          },
        }
      : {}),
    ...(component
      ? {
          component: {
            name: component,
            known: !!row,
            selector: row?.selector ?? null,
            pages,
            prodShot,
          },
        }
      : {}),
    prodUrl: typeof state?.source?.prodUrl === "string" ? state.source.prodUrl : null,
    lastMs: lastBuildMs(dir),
  };
}

/** Where the build is, from the preview's own log: the last command it started. */
function phaseOf(dir: string): "checkout" | "install" | "build" | "start" {
  const rec = readPreviews(dir).find((p) => p.key === LIVE_KEY);
  let text = "";
  try {
    text = rec ? readFileSync(rec.log, "utf8").slice(-200_000) : "";
  } catch {
    /* not written yet */
  }
  const last = [...text.matchAll(/^\$ (.+)$/gm)].at(-1)?.[1] ?? "";
  if (!last) return "checkout";
  if (/\binstall\b/.test(last)) return "install";
  if (/\brun\b/.test(last)) return "build";
  return "start";
}

/** How long the last live build took, for "a última vez levou…"; null before the first. */
function lastBuildMs(dir: string): number | null {
  const up = readEvents(dir)
    .filter(
      (e) =>
        e.type === "component-live" && e.state === "up" && typeof e.ms === "number" && !e.borrowed,
    )
    .at(-1);
  return up ? (up.ms as number) : null;
}

const stillThere = (dir: string, s: LiveSession) => {
  const rec = readPreviews(dir).find((p) => p.key === LIVE_KEY);
  return !!rec && rec.sha === s.sha && isOurs(rec);
};
const evicted = (dir: string) =>
  readEvents(dir)
    .filter((e) => e.type === "component-live")
    .at(-1)?.why === "agent-needed";

/**
 * Starts (or joins) the live preview of `component`. Answers at once with the session; the build goes on in the
 * background and the screen polls `liveView`. `wait`: with no room, keep trying while someone looks.
 */
export async function liveStart(
  dir: string,
  o: { component: string; by: string; wait?: boolean },
  deps: LiveDeps,
): Promise<
  { ok: true; live: ReturnType<typeof liveView> } | { error: string; status: number; code?: string }
> {
  const now = deps.now ?? Date.now;
  if (o.component !== SITE && !loadPlan(dir)?.components.some((c) => c.name === o.component))
    return { error: `the plan has no component ${o.component}`, status: 404 };
  depsOf.set(dir, deps);
  await dropLeftover(dir, deps);
  const remote = deps.remote ?? ((b: string) => portingGit(deps.repoDir).remote(b));
  const at = await liveBranch(dir, o.component, remote);
  const had = sessions.get(dir);
  const running =
    had && (had.state === "up" || had.state === "starting" || had.state === "waiting");
  if (!at) {
    if (!running)
      put(dir, { ...base(o, now()), branch: "", sha: null, state: "failed", why: "no-branch" });
    return {
      error: "no branch with this component can be read on the remote",
      status: 409,
      code: "no-branch",
    };
  }
  if (running && had.sha === at.sha) {
    had.lastSeen = now();
    if (had.state === "waiting" && !o.wait) had.state = "no-room";
    return { ok: true, live: liveView(dir, o.component) };
  }
  // Someone else is looking at another commit: theirs until they leave (IDLE_MS), said with who and what. The same
  // person asking again wants the newer one: the branch moves every few minutes, and they were refused by themselves.
  if (running && had.by !== o.by && now() - had.lastSeen < IDLE_MS)
    return {
      error: `${had.by} is looking at ${had.component || "the site"} (${had.branch}) now; this opens when they leave or stop it`,
      status: 409,
      code: "busy",
    };
  if (had && running) await end(dir, had, "idle");
  const s: LiveSession = { ...base(o, now()), ...at, state: "starting" };
  put(dir, s);
  ensureTimer();
  // Borrowed: the loop's preview of the migration's branch, at this very commit.
  const main = stateOf(dir)?.target?.branch;
  const loop = readPreviews(dir).find((p) => p.key === keyOfBranch(at.branch));
  if (at.branch === main && loop?.sha === at.sha && isOurs(loop)) {
    Object.assign(s, { state: "up", url: loop.url, cwd: loop.cwd, borrowed: true, upAt: now() });
    emitEvent(dir, "component-live", {
      state: "up",
      component: o.component,
      branch: at.branch,
      sha: at.sha,
      by: o.by,
      borrowed: true,
      ms: 0,
    });
    void mount(dir, s, o.component, deps);
    return { ok: true, live: liveView(dir, o.component) };
  }
  const room = (deps.room ?? (() => roomOf(dir)))();
  if (!room.ok) {
    Object.assign(s, {
      state: o.wait ? "waiting" : "no-room",
      why: "no-room",
      limitedBy: room.limitedBy,
    });
    emitEvent(dir, "component-live", {
      state: s.state,
      component: o.component,
      branch: at.branch,
      sha: at.sha,
      by: o.by,
      why: "no-room",
      limitedBy: room.limitedBy,
    });
    return { ok: true, live: liveView(dir, o.component) };
  }
  build(dir, s, deps);
  return { ok: true, live: liveView(dir, o.component) };
}

const base = (o: { component: string; by: string }, t: number) => ({
  component: o.component,
  by: o.by,
  startedAt: t,
  lastSeen: t,
});
const put = (dir: string, s: LiveSession) => sessions.set(dir, s);

function build(dir: string, s: LiveSession, deps: LiveDeps): void {
  const now = deps.now ?? Date.now;
  s.state = "starting";
  s.why = undefined;
  s.limitedBy = undefined;
  s.startedAt = now();
  s.abort = new AbortController();
  emitEvent(dir, "component-live", {
    state: "starting",
    component: s.component,
    branch: s.branch,
    sha: s.sha,
    by: s.by,
  });
  const room = deps.room ?? (() => roomOf(dir));
  void (deps.ensure ?? ensurePreview)(dir, {
    ...{ key: LIVE_KEY, kind: "live", branch: s.branch, sha: s.sha as string },
    ...{ repoDir: deps.repoDir, signal: s.abort.signal, admits: () => room().ok },
  })
    .catch((e: Error): PreviewAnswer => ({ refused: e.message }))
    .then(async (got) => {
      // Stopped meanwhile, or replaced: what it answers is for nobody.
      if (sessions.get(dir) !== s || s.state !== "starting") return;
      if ("url" in got) {
        const rec = readPreviews(dir).find((p) => p.key === LIVE_KEY);
        Object.assign(s, { state: "up", url: got.url, cwd: rec?.cwd, upAt: now() });
        emitEvent(dir, "component-live", {
          state: "up",
          component: s.component,
          branch: s.branch,
          sha: s.sha,
          by: s.by,
          ms: now() - s.startedAt,
        });
        await mount(dir, s, s.component, deps);
        return;
      }
      const failed = "failed" in got;
      const noRoom = !failed && /no room|previews already run/.test(got.refused);
      Object.assign(s, {
        state: noRoom ? "no-room" : "failed",
        why: noRoom ? "no-room" : failed ? "build-failed" : "no-preview",
        detail: (failed ? got.failed : got.refused).slice(-1_500),
        stoppedAt: now(),
      });
      emitEvent(dir, "component-live", {
        state: s.state,
        component: s.component,
        branch: s.branch,
        sha: s.sha,
        by: s.by,
        why: s.why,
        detail: s.detail?.slice(-600),
      });
    });
}

/**
 * How `component` is shown: the target's bench route when it answers, fed the CMS block the port wrote, else the
 * page it is on. An empty-props bench is never used: a component without its content is not the one that ships.
 */
export async function mount(
  dir: string,
  s: LiveSession,
  component: string,
  deps: Pick<LiveDeps, "probe">,
): Promise<Bench> {
  s.bench ??= new Map();
  if (component === SITE) return { mode: "page", why: "no-block" };
  const had = s.bench.get(component);
  if (had) return had;
  const props = s.cwd ? blockProps(s.cwd, component) : null;
  let got: Bench;
  if (!props) got = { mode: "page", why: "no-block" };
  else {
    const path = `/__parity/bench?${new URLSearchParams({ component, props: Buffer.from(JSON.stringify(props)).toString("base64") })}`;
    if (path.length > MAX_PROPS_URL) got = { mode: "page", why: "too-big" };
    else {
      const status = await (deps.probe ?? probe)(new URL(path, s.url).href).catch(() => 0);
      got =
        status === 200
          ? { mode: "bench", path }
          : { mode: "page", why: "no-route", ...(status ? { status } : {}) };
    }
  }
  s.bench.set(component, got);
  return got;
}

async function probe(url: string): Promise<number> {
  const r = await fetch(url, { signal: AbortSignal.timeout(PROBE_MS), redirect: "manual" });
  await r.body?.cancel().catch(() => undefined);
  return r.status;
}

/**
 * The props the port saved for `component` in the checkout's CMS blocks (`.deco/blocks/*.json`): the first section
 * whose `__resolveType` names it (`site/sections/Hero.tsx` for `Hero`). Null when none does: then there is no real
 * content to feed the bench with.
 */
export function blockProps(cwd: string, component: string): Record<string, unknown> | null {
  const at = join(cwd, ".deco", "blocks");
  if (!existsSync(at)) return null;
  const name = component.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = new RegExp(`(?:^|/)${name}(?:\\.tsx?)?$`);
  const find = (v: unknown, depth: number): Record<string, unknown> | null => {
    if (!v || typeof v !== "object" || depth > 12) return null;
    if (Array.isArray(v)) {
      for (const x of v) {
        const f = find(x, depth + 1);
        if (f) return f;
      }
      return null;
    }
    const o = v as Record<string, unknown>;
    if (typeof o.__resolveType === "string" && names.test(o.__resolveType)) {
      const { __resolveType: _, ...props } = o;
      return props;
    }
    for (const x of Object.values(o)) {
      const f = find(x, depth + 1);
      if (f) return f;
    }
    return null;
  };
  for (const f of readdirSync(at)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .slice(0, 5_000)) {
    try {
      const p = join(at, f);
      if (statSync(p).size > 5 * 2 ** 20) continue;
      const hit = find(JSON.parse(readFileSync(p, "utf8")), 0);
      if (hit) return hit;
    } catch {
      /* a block that does not parse is not this component's */
    }
  }
  return null;
}

/** Stops the live preview: by a person, when nobody looked for `IDLE_MS`, or at the hub's stop. */
export async function liveStop(dir: string, why: LiveWhy = "stopped"): Promise<boolean> {
  const s = sessions.get(dir);
  if (!s || s.state === "stopped") return false;
  await end(dir, s, why);
  return true;
}

async function end(dir: string, s: LiveSession, why: LiveWhy): Promise<void> {
  const deps = depsOf.get(dir);
  const was = s.state;
  s.abort?.abort(new Error("stopped"));
  Object.assign(s, { state: "stopped", why, stoppedAt: (deps?.now ?? Date.now)() });
  if (!s.borrowed && (was === "up" || was === "starting"))
    await (deps?.stop ?? stopPreview)(dir, LIVE_KEY).catch(() => false);
  if (why !== "agent-needed")
    emitEvent(dir, "component-live", {
      state: "stopped",
      component: s.component,
      branch: s.branch,
      sha: s.sha,
      why,
    });
}

/** A live preview on record that no session of this process holds: a hub that died left it. */
async function dropLeftover(dir: string, deps: LiveDeps): Promise<void> {
  if (sessions.has(dir)) return;
  if (readPreviews(dir).some((p) => p.key === LIVE_KEY))
    await (deps.stop ?? stopPreview)(dir, LIVE_KEY).catch(() => false);
}

/** The idle stop and the wait for room: one timer for every migration of this hub, not holding the process open. */
function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => void liveTick(), TICK_MS);
  timer.unref();
}

export async function liveTick(): Promise<void> {
  for (const [dir, s] of sessions) {
    const deps = depsOf.get(dir);
    if (!deps) continue;
    const now = (deps.now ?? Date.now)();
    const live = s.state === "up" || s.state === "starting" || s.state === "waiting";
    if (live && now - s.lastSeen >= IDLE_MS) await end(dir, s, "idle");
    else if (s.state === "waiting" && (deps.room ?? (() => roomOf(dir)))().ok) build(dir, s, deps);
  }
}

/** The hub stops: every live preview it started goes with it. */
export async function liveStopAll(): Promise<void> {
  for (const dir of sessions.keys()) await liveStop(dir, "stopped").catch(() => false);
  if (timer) clearInterval(timer);
  timer = null;
}

/** Tests only: forget every session of this process. */
export function liveReset(): void {
  sessions.clear();
  depsOf.clear();
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * "Está certo" / "Tem um problema", said on the live screen. A problem becomes what a comment on the card becomes (a
 * comment in the inbox the run reads, routed to the component's card), with the width and the commit it was seen at.
 * "Está certo" is recorded and approves nothing: the QA's gate is the QA's.
 */
export function liveSay(
  dir: string,
  o: {
    component: string;
    verdict: "ok" | "problem";
    text?: string;
    width?: number;
    sha?: string;
    page?: string;
    by: string;
  },
): { ok: true; task?: string } | { error: string; status: number } {
  const row = loadPlan(dir)?.components.find((c) => c.name === o.component);
  if (!row) return { error: `the plan has no component ${o.component}`, status: 404 };
  const text = (o.text ?? "").trim();
  if (o.verdict === "problem" && !text) return { error: "say what is wrong", status: 400 };
  const width = Number.isFinite(o.width) ? Math.round(o.width as number) : undefined;
  const sha = typeof o.sha === "string" && /^[0-9a-f]{7,40}$/.test(o.sha) ? o.sha : undefined;
  let task: string | undefined;
  if (o.verdict === "problem") {
    const seen = [width ? `${width} px wide` : null, sha ? `commit ${sha.slice(0, 8)}` : null]
      .filter(Boolean)
      .join(", ");
    const r = addTask(
      dir,
      `${text}\n\n(Seen live on the new site${seen ? `, ${seen}` : ""}.)`,
      "web",
      {
        kind: "comment",
        component: o.component,
        ...(o.page ? { page: o.page } : {}),
        ...(row.selector ? { selector: row.selector } : {}),
        side: "cand",
        ...(width ? { viewport: `${width}px` } : {}),
      },
    );
    if (!r.ok) return { error: r.error, status: 400 };
    task = r.id;
  }
  emitEvent(dir, "component-live-said", {
    component: o.component,
    verdict: o.verdict,
    by: o.by,
    ...(width ? { width } : {}),
    ...(sha ? { sha } : {}),
    ...(task ? { task } : {}),
    ...(text ? { text: text.slice(0, 500) } : {}),
  });
  return { ok: true, ...(task ? { task } : {}) };
}

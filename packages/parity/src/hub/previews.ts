import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join, sep } from "node:path";
import type { PreviewRecord } from "./preview-run.ts";

/**
 * The candidate previews running on the machine the hub reads from. Previews move ports every
 * round (main-ref on one, each PR's worktree on another) and `migration.json` only remembers the
 * first, so the hub finds them itself: a listening loopback/any socket whose process runs
 * inside `<target>/.parity/worktrees/<name>`. The cwd is the filter, not the port: a 43xx range
 * once hid every preview of a Next target, whose dev servers take 31xx. That needs Linux
 * `/proc`; anywhere else the list holds only what the state file and `--cand` say, silently.
 */
export interface Preview {
  /** `main`, `pr-49`, `cand` — stable for one preview across ports. */
  id: string;
  label: string;
  url: string;
  worktree?: string;
  branch?: string;
  pr?: number;
  /** It serves the migration's branch, so every page that was ported; any other is one task's or one component's. */
  site?: boolean;
  /** false = seen earlier, not listening now: shown as stopped, never as an error page. */
  up: boolean;
}

export interface Listener {
  port: number;
  cwd: string;
}

/** Listening sockets on loopback/any (unprivileged ports), with their process's cwd. */
export function procListeners(proc = "/proc"): Listener[] {
  if (!existsSync(join(proc, "net", "tcp"))) return [];
  const inodes = new Map<string, number>();
  for (const file of ["tcp", "tcp6"]) {
    let text = "";
    try {
      text = readFileSync(join(proc, "net", file), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[3] !== "0A") continue; // LISTEN
      const [addr, hexPort] = (f[1] ?? "").split(":");
      const port = Number.parseInt(hexPort ?? "", 16);
      const local =
        addr === "0100007F" ||
        /^0+$/.test(addr ?? "") ||
        addr === "00000000000000000000000001000000";
      if (local && port >= 1024 && f[9]) inodes.set(f[9], port);
    }
  }
  if (!inodes.size) return [];
  const out: Listener[] = [];
  for (const pid of readdirSync(proc).filter((p) => /^\d+$/.test(p))) {
    try {
      const fds = join(proc, pid, "fd");
      for (const fd of readdirSync(fds)) {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(fds, fd)));
        const port = m && inodes.get(m[1] as string);
        if (!port) continue;
        const cwd = readlinkSync(join(proc, pid, "cwd"));
        // A server whose worktree was removed still listens, serving a tree that no longer exists.
        if (!cwd.endsWith(" (deleted)")) out.push({ port, cwd });
      }
    } catch {
      /* another user's process, or one that exited: not ours to list */
    }
  }
  return out;
}

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type State = Record<string, any> | null;

/** A worktree's PR, from the gates the orchestrator records: `fix/r9-a1-img` ↔ worktree `fix-r9-a1-img`. */
export function prOf(state: State, name: string): { pr?: number; branch?: string } {
  for (const [k, v] of Object.entries(state ?? {})) {
    if (!/^gates/.test(k) || !v || typeof v !== "object") continue;
    const all: Array<Record<string, unknown>> = "branch" in v ? [v] : Object.values(v);
    for (const g of all) {
      const branch = typeof g?.branch === "string" ? g.branch : undefined;
      if (branch && branch.replaceAll("/", "-") === name) {
        const pr = Number(g.pr);
        return { pr: Number.isFinite(pr) && pr > 0 ? pr : undefined, branch };
      }
    }
  }
  return {};
}

/** What the picker calls the preview of the migration's branch: its folder name said nothing to a person. */
const SITE = "site da migração";
const MAIN = /^(r\d+-)?main(-ref)?$/;

/** `main` first, then the migration's branch, then the newest pull request. */
const rank = (p: Preview) => (p.id === "main" ? 2 : p.site ? 1 : 0);
const byUse = (a: Preview, b: Preview) => rank(b) - rank(a) || (b.pr ?? 0) - (a.pr ?? 0);

export function discoverPreviews(opts: {
  planDir: string;
  state: State;
  candUrl?: string | null;
  listeners?: () => Listener[];
  /**
   * `readPreviews` of the same folder. Handed in, never imported: `preview-run.ts` reaches the workers, and the cycle
   * left `container-brief.ts` unread when a container worker was loaded first.
   */
  running?: PreviewRecord[];
}): Preview[] {
  const target: string | undefined = opts.state?.target?.dir;
  const root = target ? join(target, ".parity", "worktrees") : join(opts.planDir, "worktrees");
  const out: Preview[] = [];
  const seen = new Set<string>();
  const main: string | undefined = opts.state?.target?.branch;
  const sites = new Set(
    (opts.running ?? [])
      .filter((r) => main && (r.key === `branch:${main}` || r.branch === main))
      .map((r) => r.cwd.split(sep).at(-1)),
  );
  for (const l of (opts.listeners ?? procListeners)()) {
    const rel = l.cwd.startsWith(root + sep)
      ? l.cwd.slice(root.length + 1).split(sep)[0]
      : undefined;
    if (!rel) continue;
    const url = `http://127.0.0.1:${l.port}`;
    if (seen.has(url)) continue;
    seen.add(url);
    // `main`, `main-ref`, or one per round (`r9-main`): each round rebuilds main on a new port.
    const isMain = MAIN.test(rel);
    const site = sites.has(rel);
    const { pr, branch } = isMain ? {} : prOf(opts.state, rel);
    out.push({
      id: isMain ? rel : pr ? `pr-${pr}` : rel,
      label: site ? `${SITE} · ${main}` : isMain ? rel.replace(/^(?:(r\d+)-)?main(-ref)?$/, (_, r) => (r ? `main · ${r}` : "main")) : pr ? `PR #${pr} · ${rel}` : rel,
      url,
      worktree: rel,
      branch,
      pr,
      ...(site ? { site } : {}),
      up: true,
    });
  }
  // The newest round's main is *the* main (the cockpit opens it first); older ones keep their name.
  const round = (id: string) => Number(/^r(\d+)-main/.exec(id)?.[1] ?? Number.MAX_SAFE_INTEGER);
  const mains = out.filter((p) => MAIN.test(p.worktree ?? ""));
  const newest = mains.sort((a, b) => round(b.id) - round(a.id))[0];
  if (newest) newest.id = "main";
  out.sort(byUse);
  // What the state file or --cand says is a candidate too, unless a discovered one is already it.
  const fixed =
    opts.candUrl ?? opts.state?.parity?.mainReference?.preview ?? opts.state?.parity?.preview;
  if (typeof fixed === "string") {
    try {
      const u = new URL(fixed);
      const key = `http://127.0.0.1:${u.port}`;
      if (!seen.has(key) && !seen.has(u.origin))
        out.push({ id: "cand", label: "candidate (configured)", url: u.origin, up: true });
    } catch {
      /* not a URL */
    }
  }
  return out;
}

/** Keeps previews that were up and are gone, so a PR preview that stopped reads "stopped", not "missing". */
export function previewTracker(
  scan: () => Preview[],
  probe: (url: string) => Promise<boolean>,
  keep = 12,
) {
  const known = new Map<string, Preview>();
  const rescan = async (): Promise<Preview[]> => {
    const now = scan();
    // A configured candidate is not found through /proc: ask the port.
    for (const p of now) if (p.id === "cand") p.up = await probe(p.url);
    const live = new Set(now.map((p) => p.id));
    for (const p of now) known.set(p.id, p);
    for (const [id, p] of known) if (!live.has(id)) known.set(id, { ...p, up: false });
    while (known.size > keep) known.delete(known.keys().next().value as string);
    return [...known.values()].sort(
      (a, b) =>
        Number(b.up) - Number(a.up) || byUse(a, b),
    );
  };
  return { rescan, origins: () => [...known.values()].map((p) => new URL(p.url).host) };
}

/** First answer wins: a TCP connect to 127.0.0.1 (never `localhost`, which Node may resolve to ::1). */
export async function probePort(url: string, timeoutMs = 400): Promise<boolean> {
  const { connect } = await import("node:net");
  const u = new URL(url);
  return new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port: Number(u.port) || 80 });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

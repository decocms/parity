/**
 * `parity worker join --hub <url> --migration <id>` (#1071): this machine works for a migration a hub conducts.
 *
 * Only outgoing connections: it signs in with a machine credential, says what it has, and asks for work. A task is
 * what a container of the worker image runs (`runWorkerTask`), in a folder of its own under this process's root,
 * and what it gives back goes to the hub, which decides everything: this side has no router, no merge and no
 * `.parity/` of the migration.
 *
 * What it holds, and how:
 *   - the machine credential, from `PARITY_MACHINE_TOKEN` or a file, never from argv (`ps` shows argv). It is sent
 *     as a Bearer header and printed nowhere;
 *   - a task's model token, in memory and in the task's agent only, never on disk: it dies with its lease at the hub;
 *   - none of this machine's own Claude or GitHub credentials: they are taken out of this process's environment
 *     first, so a task runs on what the hub lent it, or fails;
 *   - with `--own-account`, this machine's Claude login, read as a local worker reads it (`CREDENTIAL`, else the
 *     login Claude Code keeps on disk) and taken out of the environment all the same: kept in this process's memory
 *     and handed to an agent's own process only, for a task the hub sent for it. The hub hears that it is offered,
 *     never what it is; an `argv` task never sees it (its environment is `commandEnv`, its HOME its own).
 *
 * SIGINT once: it takes no more work, finishes what it has, gives the answers and leaves. Twice (or SIGTERM): it gives
 * its tasks back at once, so the hub hands them to another worker, and leaves. Either way it removes what it made.
 */
import { spawnSync } from "node:child_process";
import {
  constants,
  accessSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { localCredentialFile } from "../agent-runtime/hub-lease.mjs";
import { CREDENTIAL, type DispatchInput, type DispatchResult } from "../hub/dispatch.ts";
import { goldenStore } from "../hub/golden-copy.ts";
import { MAX_AGENTS } from "../hub/machines.ts";
import { type TaskInput, type TaskOutput, runWorkerTask } from "../hub/worker-task.ts";
import { getPackageVersion } from "../util/version.ts";
import { type CapacityInputs, measure } from "./capacity.ts";

export interface JoinOptions {
  hub: string;
  migration: string;
  name?: string;
  /** Tasks at once, at most; unless given, the hub decides by this machine's mode and what it measures. */
  parallel?: number;
  roles?: string[];
  /** false = it takes no task that needs a browser, whether one is here or not. */
  browser?: boolean;
  /** Plain http to an address of a private network (a home LAN). Loopback never needs it. */
  privateHttp?: boolean;
  /** Where its tasks' folders go; a new folder in the system's temp dir unless given. */
  root?: string;
  credentialFile?: string;
  /** It offers to run agents on this machine's own Claude login (`--own-account`); the hub says at join whether it takes it. */
  ownAccount?: boolean;
  /** Tests: what this machine measures. */
  capacity?: () => CapacityInputs;
  /** Tests: the agent, whether a browser is here, and how long a poll waits. */
  dispatch?: (input: DispatchInput) => Promise<DispatchResult>;
  probeBrowser?: () => Promise<boolean>;
  /** Tests: the package managers and the sandbox this machine has (`toolsHere`). */
  probeTools?: () => Tools;
  waitMs?: number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/** What this process must not hand a task by accident: the hub lends what a task needs. */
const OWN_CREDENTIALS =
  /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN|(GH|GITHUB)(_ENTERPRISE)?_TOKEN|GITLAB_TOKEN|PARITY_MACHINE_TOKEN|PARITY_HUB_\w+)$/;

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
/** RFC 1918, and IPv6's unique local addresses: a home or office network. Never a name: what it resolves to is not known. */
const PRIVATE =
  /^(10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|\[f[cd][0-9a-f]{2}:[0-9a-f:]*\])$/i;

/** Why the hub's address may not carry the credential, or null. */
export function transportRefusal(url: string, privateHttp = false): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "--hub is not a URL";
  }
  if (u.username || u.password) return "--hub must not carry a user or a password";
  if (u.protocol === "https:") return null;
  if (u.protocol !== "http:") return "--hub must be https";
  if (LOOPBACK.test(u.hostname)) return null;
  if (PRIVATE.test(u.hostname))
    return privateHttp
      ? null
      : `--hub is plain http to ${u.hostname}: anyone on that network can read the credential and the code. On a home or office network you trust, say so with --private-http`;
  return "--hub must be https (plain http only to loopback, or to a private network address with --private-http)";
}

/** The machine credential: the env, a file given, or the one the hub wrote for this host when the hub is local. */
function credentialOf(o: JoinOptions, env: NodeJS.ProcessEnv): string | null {
  const read = (f: string) => {
    try {
      return readFileSync(f, "utf8").trim();
    } catch {
      return "";
    }
  };
  const loopback = LOOPBACK.test(new URL(o.hub).hostname);
  const c =
    env.PARITY_MACHINE_TOKEN?.trim() ||
    (o.credentialFile ? read(o.credentialFile) : loopback ? read(localCredentialFile(env)) : "");
  return /^pmt_[0-9a-f]{8}\.[\w-]{20,}$/.test(c) ? c : null;
}

/** Whether a browser can be started here: the one Playwright installed is on disk. */
async function hasBrowser(): Promise<boolean> {
  try {
    const { chromium } = await import("playwright");
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

export interface Tools {
  packageManagers: string[];
  sandbox: boolean;
}

/** Whether `name` is an executable file in a directory of `path`. Read, never run: nothing of it starts. */
function onPath(name: string, path: string): boolean {
  return path
    .split(delimiter)
    .filter(Boolean)
    .some((d) => {
      try {
        accessSync(join(d, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

/**
 * What this machine has of what a task needs, said at join so the hub sends it only what it can run: a task without its
 * package manager, or an agent on a login whose shell cannot be sandboxed, failed here after its code came across.
 * The sandbox is Claude Code's: on Linux bubblewrap and socat (code.claude.com/docs/en/sandbox-setup), and bubblewrap
 * has to start (AppArmor or a missing user namespace stop it with the package installed); on macOS it is built in.
 */
export function toolsHere(
  o: {
    path?: string;
    platform?: NodeJS.Platform;
    starts?: (argv: string[]) => boolean;
  } = {},
): Tools {
  const path = o.path ?? process.env.PATH ?? "";
  const platform = o.platform ?? process.platform;
  const starts =
    o.starts ??
    ((argv: string[]) =>
      spawnSync(argv[0] as string, argv.slice(1), { stdio: "ignore", timeout: 10_000 }).status ===
      0);
  const linux =
    platform === "linux" &&
    onPath("bwrap", path) &&
    onPath("socat", path) &&
    starts(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "true"]);
  return {
    packageManagers: ["bun", "npm", "pnpm", "yarn"].filter((x) => onPath(x, path)),
    sandbox: platform === "darwin" || linux,
  };
}

class Gone extends Error {}
/** The hub, or what is between (a tunnel, a proxy), is not there now: asked again, never a reason to leave. */
class NoAnswer extends Error {}

/** How long a worker stopped now waits for the hub to take its tasks back: well inside a container's stop grace. */
const LEAVE_NOW_MS = 5_000;

/**
 * The hub refuses a credential with the same words whatever the cause, and on purpose (`workerDoor`): it does not say
 * whether a migration exists to someone who may not see it. Here, on the computer that holds the credential, the usual
 * causes and the way out are said, since the refusal alone left a person with nothing to do.
 */
const REFUSED = [
  "",
  "  The usual reasons: this computer's credential was revoked, or it expired; it was registered for another",
  "  organization than this migration's; or --migration names a migration this hub does not have (its id is the",
  "  <id> in the hub's address /m/<id>).",
  "  Register this computer again on the hub, Configurações > Máquinas, and use the new credential it shows.",
].join("\n");

export async function joinWorker(o: JoinOptions): Promise<number> {
  const log = o.log ?? ((l: string) => console.error(l));
  const env = o.env ?? process.env;
  const why = transportRefusal(o.hub, o.privateHttp);
  if (why) {
    log(`worker join: ${why}`);
    return 2;
  }
  const credential = credentialOf(o, env);
  if (!credential) {
    log(
      "worker join: no machine credential: set PARITY_MACHINE_TOKEN, or --credential-file (the hub's Máquinas page issues one)",
    );
    return 2;
  }
  // Read before the environment is emptied, and only when offered: the same keys a local worker's agent would get.
  let mine: Record<string, string> | null = o.ownAccount
    ? Object.fromEntries(
        Object.entries(env).filter((e): e is [string, string] => CREDENTIAL.test(e[0]) && !!e[1]),
      )
    : null;
  for (const k of Object.keys(env)) if (OWN_CREDENTIALS.test(k)) delete env[k];
  /** No label the pool would know: the dispatch drops it for a credential it was handed (`dispatch.ts`). */
  const ownAccount = () =>
    mine
      ? { label: "own", env: { ...mine } }
      : { error: "this worker's own account was not accepted" };

  const hub = o.hub.replace(/\/+$/, "");
  const base = `${hub}/m/${encodeURIComponent(o.migration)}/api/worker`;
  const made = !o.root;
  const root = o.root ? resolve(o.root) : mkdtempSync(join(tmpdir(), "parity-worker-"));
  mkdirSync(root, { recursive: true });
  const parallel = o.parallel
    ? Math.max(1, Math.min(MAX_AGENTS, Math.floor(o.parallel)))
    : undefined;

  const stopping = { after: false, now: false };
  const polling = new AbortController();
  const tasks = new Map<string, { stop: AbortController; done: Promise<void> }>();
  const onSignal = (s: NodeJS.Signals) => {
    if (s === "SIGINT" && !stopping.after) {
      stopping.after = true;
      log("worker: finishing the current task, then leaving (Ctrl-C again to give it back now)");
    } else {
      stopping.after = stopping.now = true;
      log("worker: giving the tasks back and leaving");
      for (const t of tasks.values()) t.stop.abort(new Error("given back"));
    }
    polling.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const post = async (op: string, body: object, signal?: AbortSignal, timeoutMs = 30_000) => {
    let r: Response;
    try {
      r = await fetch(`${base}/${op}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: JSON.stringify(body),
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Never the error's text: it can carry the address and what was sent.
      throw new NoAnswer("the hub did not answer");
    }
    return r;
  };
  /** Production's recording, once for every task that names it, as long as this worker is joined. */
  const golden = goldenStore(root, (id, signal) =>
    // Its own long wait: hundreds of MB through a tunnel. Leaving ends it.
    post("golden", { worker, golden: id }, signal, 3_600_000),
  );
  const said = async (r: Response) => {
    const j = (await r.json().catch(() => ({}))) as { error?: unknown };
    return (
      (typeof j.error === "string" ? j.error : `HTTP ${r.status}`) +
      (r.status === 401 ? REFUSED : "")
    );
  };

  /**
   * What this machine has free now. The hub judges it, by the mode its operator gave this machine, before each start:
   * the running tasks are already in what it reads.
   */
  const roomNow = () => o.capacity?.() ?? measure(root);

  let worker = "";
  let leaseMs = 90_000;
  // Once: what is installed does not change while it is joined, and a second join says the same.
  const tools = (o.probeTools ?? toolsHere)();
  if (!tools.sandbox)
    log(
      "worker: Claude Code's sandbox cannot start here (on Linux: bubblewrap and socat): the hub sends no agent that runs on a login it lends or on this computer's own",
    );
  const join_ = async () => {
    const r = await post("join", {
      name: o.name, // Unset, the hub calls it by the name its credential was registered with.
      memoryGB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
      cpus: availableParallelism(),
      browser: o.browser !== false && (await (o.probeBrowser ?? hasBrowser)()),
      roles: o.roles ?? [],
      parallel,
      version: getPackageVersion(),
      room: roomNow(),
      ...tools,
      takesLent: true,
      ...(mine ? { ownAccount: true } : {}),
    });
    if (r.status >= 500) throw new NoAnswer("the hub did not answer");
    if (r.status !== 200) throw new Gone(await said(r));
    const j = (await r.json()) as {
      worker: string;
      leaseMs: number;
      ownAccount?: { accepted: boolean; reason?: string };
    };
    worker = j.worker;
    leaseMs = j.leaseMs;
    // Refused (an organization's migration): forgotten here too, so nothing of it is held for a task.
    if (mine && !j.ownAccount?.accepted) {
      mine = null;
      log(
        `worker: the hub did not take this computer's own account: ${j.ownAccount?.reason ?? "no reason given"}`,
      );
    }
  };

  /** One task, start to answer. Its folder is removed after it, whatever happened. */
  const run = async (lease: string, body: Buffer, stop: AbortController) => {
    // The id the lease was given to. The loop empties `worker` when the hub forgot it and joins again under another:
    // an answer sent meanwhile carried no id, and the hub refused it unread (400) instead of recording it as late.
    const holder = worker;
    const nl = body.indexOf(10);
    const input = JSON.parse(body.subarray(0, nl).toString("utf8")) as TaskInput;
    // The relay is the hub's address: it is reached the way the hub is.
    const relay = input.claude?.ANTHROPIC_BASE_URL;
    if (relay?.startsWith("/api/worker/relay/"))
      (input.claude as Record<string, string>).ANTHROPIC_BASE_URL = `${hub}${relay}`;
    const raw = Buffer.concat([Buffer.from(`${JSON.stringify(input)}\n`), body.subarray(nl + 1)]);
    const dir = mkdtempSync(join(root, "t-"));
    const renew = async () => {
      try {
        const r = await post("renew", { worker: holder, lease });
        if (r.status === 410) stop.abort(new Error("the hub ended this lease"));
      } catch {
        /* the next one may get through; past the lease the hub gives the task to another */
      }
    };
    const timer = setInterval(renew, Math.max(1_000, leaseMs / 4));
    let out: TaskOutput;
    let copy: Awaited<ReturnType<typeof golden.take>> | undefined;
    try {
      copy = input.goldenCopy ? await golden.take(input.goldenCopy) : undefined;
      if (copy && "missing" in copy)
        log(`worker: no recording for ${input.task.id}: ${copy.missing}`);
      out = await runWorkerTask(raw, {
        root: dir,
        signal: stop.signal,
        say: () => {},
        dispatch: o.dispatch,
        ownAccount,
        golden: copy && ("at" in copy ? copy.at : copy),
      });
    } catch (e) {
      out = { result: { status: "failed", reason: `worker: ${(e as Error).message}` }, files: {} };
    } finally {
      clearInterval(timer);
    }
    try {
      // Given back: the hub already moved on. A lease that ended at the hub is still answered: the hub refuses it and
      // says so in the migration's log, where a person can see a worker that keeps losing its tasks.
      if (!stopping.now) {
        // For as long as its lease can still live at the hub: a tunnel that dropped comes back with the work in hand.
        const until = Date.now() + leaseMs;
        do {
          try {
            const r = await post(
              "deliver",
              { worker: holder, lease, output: out },
              undefined,
              300_000,
            );
            if (r.status >= 500) throw new NoAnswer();
            if (r.status !== 200)
              log(`worker: the hub did not take the answer of ${input.task.id}: ${await said(r)}`);
            break;
          } catch {
            await delay(2_000);
          }
        } while (Date.now() < until);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      if (copy && "at" in copy) copy.release();
    }
  };

  let code = 0;
  try {
    await join_();
    log(
      `worker: joined ${o.migration} as ${worker}, ${parallel ? `at most ${parallel} at a time` : "as many at a time as it has room for"}${mine ? ", agents on this computer's own account" : ""}`,
    );
    let failures = 0;
    while (!stopping.after) {
      const waitMs = o.waitMs ?? 20_000;
      let r: Response;
      try {
        if (!worker) await join_();
        r = await post(
          "poll",
          { worker, waitMs, room: roomNow() },
          polling.signal,
          waitMs + 15_000,
        );
        if (r.status >= 500) throw new NoAnswer("the hub did not answer");
        failures = 0;
      } catch (e) {
        if (stopping.after) break;
        if (!(e instanceof NoAnswer)) throw e;
        if (++failures === 1) log("worker: the hub did not answer; trying again");
        await delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5)), undefined, {
          signal: polling.signal,
        }).catch(() => {});
        continue;
      }
      if (r.status === 204) continue;
      if (r.status === 410) {
        // The hub forgot it (a restart, or it stayed away past its lease): it joins again.
        await r.body?.cancel();
        worker = "";
        continue;
      }
      if (r.status !== 200) throw new Gone(await said(r));
      if (!r.headers.get("content-type")?.startsWith("application/octet-stream")) {
        const j = (await r.json().catch(() => ({}))) as { leave?: boolean; full?: boolean };
        if (j.leave) {
          log("worker: removed by the hub");
          stopping.after = true;
        }
        // No room here, by the hub's reading of it: until a task ends, or the machine frees up by itself.
        if (j.full)
          await Promise.race([
            ...[...tasks.values()].map((t) => t.done),
            delay(Math.min(10_000, waitMs), undefined, { signal: polling.signal }).catch(() => {}),
          ]);
        continue;
      }
      const lease = r.headers.get("x-parity-lease") ?? "";
      const body = Buffer.from(await r.arrayBuffer());
      const stop = new AbortController();
      const done = run(lease, body, stop)
        .catch((e) => log(`worker: a task ended badly: ${(e as Error).message}`))
        .finally(() => tasks.delete(lease));
      tasks.set(lease, { stop, done });
    }
  } catch (e) {
    log(`worker: ${(e as Error).message}`);
    code = 1;
  } finally {
    // Given back first, so the hub hands them on while this side still cleans up. Briefly: `docker stop` (and a
    // sandbox's stop) sends SIGKILL 10 s after SIGTERM, and a hub that does not answer in time loses nothing, since
    // the lease gives the task back anyway.
    if (stopping.now && worker)
      await post("leave", { worker }, undefined, LEAVE_NOW_MS).catch(() => undefined);
    await Promise.allSettled([...tasks.values()].map((t) => t.done));
    if (worker && !stopping.now) await post("leave", { worker }).catch(() => undefined);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    // Read-only inside, so the root's own removal could not take it: removed by the store, as its tasks' folders are.
    await golden.clear();
    if (made) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  return code;
}

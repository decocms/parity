/** `parity loop page <path>`: what the hub's page loop would do next, and with `--run` the loop itself (#905). */
import { existsSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type ApprovalVerifier, closedApprovals } from "../hub/approval-seal.ts";
import { bindWorker, workerRefusal } from "../hub/container-worker.ts";
import { readJson } from "../hub/data.ts";
import { type GitAccess, withGitAccess } from "../hub/org-git.ts";
import {
  type PageLoopOutcome,
  github,
  nameOf,
  parityProcess,
  runPageLoop,
} from "../hub/page-loop.ts";
import { loadRouterInput } from "../hub/router-input.ts";
import { route } from "../hub/router.ts";
import { KEY_ENV } from "../server/credential-box.ts";
import { type OrgCredential, type OrgTools, createOrgAccounts } from "../server/hub-accounts.ts";
import { DEFAULT_CONFIG, loadHubConfig } from "../server/hub-config.ts";

/**
 * Where people sign in, a migration runs on its organization's credentials, Claude's and its tools', and on no other (#909).
 * This process is not the hub, so it reads what the hub wrote: the owner in `hub.json`, and the hub's store.
 * Undefined = no owner is recorded and no sign-in is configured here: the machine's pool or login, as before.
 */
export function orgAccess(dir: string, config = DEFAULT_CONFIG) {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  // An unreadable file throws: whose migration this is cannot be told, and the operator's account is not the guess.
  const entry = (existsSync(config) ? loadHubConfig(config) : []).find(
    (m) => "dir" in m && real(m.dir) === real(dir),
  );
  if (!entry?.orgId && !process.env.PARITY_HUB_SIGN_IN_ORG?.trim()) return undefined;
  const state = dirname(config);
  // Read once and dropped, as the hub does: the commands this process starts inherit its environment.
  const key = process.env[KEY_ENV];
  delete process.env[KEY_ENV];
  const orgs = createOrgAccounts({
    dir: join(state, "claude-accounts"),
    key,
    keyFile: join(state, "hub-credentials.key"),
  });
  return orgs.forLoop(entry?.orgId);
}

/**
 * The loop with everything it runs on. `approvals`: the hub passes its seal; this command passes none
 * without sign-in and a closed one with it (`loopPageCommand`).
 */
export function runPageLoopIn(
  dir: string,
  page: string,
  o: {
    credential?: () => OrgCredential;
    tools?: (agent: string) => OrgTools;
    /** The organization's GitHub for the loop's own `git` and `gh` (org-git.ts). Absent = the machine's, as before. */
    git?: () => GitAccess;
    approvals?: ApprovalVerifier;
    signal: AbortSignal;
  },
): Promise<PageLoopOutcome> {
  const target = dirname(dir);
  const repo = readJson<{ target?: { repo?: string } }>(`${dir}/migration.json`)?.target?.repo;
  // Everything the loop starts runs in this scope: the worker's fetch and push, the lookups, the WIP push.
  return withGitAccess(o.git, async () =>
    runPageLoop(
      { dir, page, signal: o.signal },
      {
        worker: await bindWorker({
          dir,
          repoDir: target,
          credential: o.credential,
          tools: o.tools,
          approvals: o.approvals,
        }),
        parity: parityProcess(dir, o.credential),
        github: github(dir, target, repo),
      },
    ),
  );
}

/**
 * Where people sign in, a yes is a seal only the hub's memory can check, and this process is not the hub. Every
 * way to reach that memory from here (its address, its token, a file it writes) is one the agent can rewrite, so
 * here no yes is taken: the loop that needs one is started from the hub.
 */
export const OUTSIDE_HUB =
  "people sign in on this hub: an approval is taken only by a page loop the hub started (POST /api/loop/page), not by `parity loop page --run`";

/** Exit 0: it stopped at its target (or only looked). 1: it ended before that. 2: it could not run. */
export async function loopPageCommand(
  page: string,
  opts: { dir: string; run?: boolean; json?: boolean },
): Promise<number> {
  const dir = resolve(opts.dir);
  const say = (json: object, text: string) => console.log(opts.json ? JSON.stringify(json) : text);
  try {
    if (!opts.run) {
      const { state, results } = loadRouterInput(dir, page, {
        now: Date.now(),
        worker: hostname(),
      });
      const d = route(state, results);
      say(d, `${nameOf(d)}\n  ${d.reason}\nNothing was started: --run starts the loop.`);
      return 0;
    }
    const access = orgAccess(dir);
    const missing = access?.missing();
    if (missing) throw new Error(missing);
    const refused = await workerRefusal({ dir, credential: access?.credential });
    if (refused) throw new Error(refused);
    const stop = new AbortController();
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.once(s, () => stop.abort(new Error(`stopped by ${s}`)));
    // The same test that picks the organization's credential: sign-in is on for this migration.
    const out = await runPageLoopIn(dir, page, {
      credential: access?.credential,
      tools: access?.tools,
      git: access?.git,
      approvals: access ? closedApprovals(OUTSIDE_HUB) : undefined,
      signal: stop.signal,
    });
    const more = [
      ...out.questions.map((q) => `  open question: ${q}`),
      ...out.kept.map((k) => `  kept ${k.path}: ${k.why}`),
      ...(out.feedback
        ? [`  feedback about parity recorded: ${out.feedback} (parity feedback list)`]
        : []),
    ];
    say(out, [`${out.end}${out.why ? ` (${out.why})` : ""}: ${out.reason}`, ...more].join("\n"));
    return out.end === "failed" ? 2 : out.end === "stop" && out.why === "target" ? 0 : 1;
  } catch (e) {
    console.error(`parity loop page: ${(e as Error).message}`);
    return 2;
  }
}

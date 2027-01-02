import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { paneState } from "../task/wake.ts";
import { designImportCommand } from "../commands/design.ts";
import { isolated } from "../hub/org-git.ts";
import { type Intake, parseIntake } from "./schema.ts";

/**
 * `parity migrate new` — start a migration from an intake: folders, clones, the
 * intake file, and a tmux session running Claude Code that is sent
 * `/parity:migrate` once its pane shows an idle prompt (the same verified-idle
 * rule as the wake and the context restart: never type into a dialog).
 *
 * `planLaunch` is pure (no I/O besides existence checks through `Exec`), so a
 * dry run and the real run share one plan and cannot drift. The hub calls
 * `launchMigration` directly; it is a privileged action, so the hub gates it.
 */
export interface Step {
  /** Human label, shown by --dry-run. */
  what: string;
  cmd: string[];
  cwd?: string;
}

export interface LaunchPlan {
  slug: string;
  dir: string;
  session: string;
  sourceDir: string;
  targetDir: string;
  intake: Intake;
  steps: Step[];
}

export interface LaunchOptions {
  intake: unknown;
  root?: string;
  name?: string;
  /** Stamp `autonomy.confirmedBy` (a person passed `--confirm-as`). */
  confirmAs?: string;
  pluginDir?: string;
  now?: () => Date;
  /**
   * Who conducts the migration. `plugin` (default): a tmux session running Claude Code, typed `/parity:migrate`.
   * `hub`: no session at all; the hub's run loop conducts it once the owner confirms the contract.
   */
  conductor?: "plugin" | "hub";
  /**
   * The Claude credential the session runs on, and with sign-in the organization's GitHub and tools (undefined =
   * unset that variable). The clones get it too. Without it, the machine's own logins.
   */
  env?: Record<string, string | undefined>;
}

/** Injected so tests never touch tmux, git or the disk. */
export interface Exec {
  /** `env`: what to change in this process's environment for the command (undefined = unset). */
  run(cmd: string[], cwd?: string, input?: string, env?: Record<string, string | undefined>): { status: number; stdout: string };
  exists(path: string): boolean;
}

export const realExec: Exec = {
  run(cmd, cwd, input, env) {
    const merged = env ? Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, v]) => v !== undefined)) : undefined;
    const r = spawnSync(cmd[0] as string, cmd.slice(1), { cwd, input, encoding: "utf8", timeout: 600_000, env: merged });
    return { status: r.status ?? 1, stdout: r.stdout ?? "" };
  },
  exists: existsSync,
};

const shq = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

/** `acme/store` -> an https URL; anything else (URL, ssh, local path) is cloned as given. */
export function cloneUrl(repo: string): string {
  return /^[\w.-]+\/[\w.-]+$/.test(repo) && !existsSync(repo) ? `https://github.com/${repo}.git` : repo;
}

export function slugFor(intake: Intake, name?: string): string {
  // A design-only site has no hostname; the brand is then the only name there is.
  const raw =
    name ??
    intake.site.brand ??
    (intake.site.prodUrl ? new URL(intake.site.prodUrl).hostname.replace(/^www\./, "") : "");
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error(`cannot derive a slug from "${raw}"; pass --name (or set site.brand)`);
  return slug;
}

/** The plugin checkout: an explicit dir, or the nearest ancestor holding `.claude-plugin/plugin.json`. */
export function findPluginDir(explicit?: string, from = import.meta.dirname): string | null {
  if (explicit) return resolve(explicit);
  for (let d = from; ; d = dirname(d)) {
    if (existsSync(join(d, ".claude-plugin", "plugin.json"))) return d;
    if (dirname(d) === d) return null;
  }
}

export function planLaunch(opts: LaunchOptions, exec: Exec): LaunchPlan {
  const { intake, errors } = parseIntake(opts.intake);
  if (!intake) throw new Error(`invalid intake:\n${errors.join("\n")}`);
  // The hub's run loop needs neither the plugin nor tmux: an install from npm has no plugin checkout (#907).
  const plugin = opts.conductor !== "hub";
  const pluginDir = plugin ? findPluginDir(opts.pluginDir) : null;
  if (plugin && !pluginDir) throw new Error("cannot find the parity plugin directory; pass --plugin-dir");
  const slug = slugFor(intake, opts.name);
  const dir = resolve((opts.root ?? join(homedir(), "migrations")).replace(/^~(?=\/|$)/, homedir()), slug);
  const session = `migration-${slug}`;
  if (exec.exists(dir)) throw new Error(`${dir} already exists`);
  if (plugin && exec.run(["tmux", "has-session", "-t", session]).status === 0)
    throw new Error(`tmux session ${session} already exists`);

  const sourceDir = join(dir, "source");
  const targetDir = join(dir, "target");
  const written: Intake = {
    ...intake,
    version: 1,
    source: {
      ...intake.source,
      ...(intake.source?.repo ? { dir: sourceDir } : {}),
      ...(intake.source?.design
        ? { design: { ...intake.source.design, file: join(targetDir, ".parity", "design", "source.fig") } }
        : {}),
    },
    target: { ...intake.target, dir: targetDir },
    ...(opts.confirmAs
      ? {
          autonomy: {
            ...intake.autonomy,
            confirmedBy: { who: opts.confirmAs, at: (opts.now?.() ?? new Date()).toISOString() },
          },
        }
      : {}),
  };

  const steps: Step[] = [{ what: "create the migration folder", cmd: ["mkdir", "-p", dir] }];
  if (intake.source?.repo) {
    steps.push(
      { what: "clone the source", cmd: ["git", "clone", cloneUrl(intake.source.repo), sourceDir] },
      // Read-only the way the PC sets it up: a push from the source checkout fails loudly.
      { what: "make the source read-only", cmd: ["git", "-C", sourceDir, "remote", "set-url", "--push", "origin", "no_push"] },
    );
  }
  steps.push(
    intake.target?.repo
      ? { what: "clone the target", cmd: ["git", "clone", cloneUrl(intake.target.repo), targetDir] }
      : // No target repo yet is normal: repo-setup creates it (discovery.md). The tree only has to exist to hold .parity/.
        { what: "init an empty target (repo-setup creates the remote)", cmd: ["git", "init", "-q", targetDir] },
    { what: "write .parity/intake.json", cmd: ["write", join(targetDir, ".parity", "intake.json")] },
  );
  // The staged upload becomes the migration's own copy; the intake keeps pointing at it afterwards,
  // so a re-read finds the file where the pipeline (and `parity design`) look.
  const design = intake.source?.design;
  if (design) {
    if (!exec.exists(design.file)) throw new Error(`source.design.file not found: ${design.file}`);
    steps.push({ what: "import the design (.fig)", cmd: ["design-import", design.file, join(targetDir, ".parity")] });
  }
  if (opts.conductor === "hub") return { slug, dir, session, sourceDir, targetDir, intake: written, steps };
  const env = Object.entries(opts.env ?? {});
  const claude = [
    // Names only, never a value: the plan is printed and its commands end up in error messages.
    ...(env.length ? ["env", ...env.flatMap(([k, v]) => (v === undefined ? ["-u", k] : []))] : []),
    "claude",
    "--model",
    "opus",
    "--permission-mode",
    "auto",
    "--add-dir",
    dir,
    "--add-dir",
    pluginDir as string,
    // Claude Code asks once whether to use a key it finds in the environment, and "no" means the machine's own
    // login. The helper outranks that login, so the session runs on the key it was given whatever the answer.
    ...(opts.env?.ANTHROPIC_API_KEY ? ["--settings", '{"apiKeyHelper":"printenv ANTHROPIC_API_KEY"}'] : []),
  ];
  steps.push(
    {
      what: "start the tmux session",
      cmd: ["tmux", "new-session", "-d", "-s", session, "-c", targetDir, claude.map(shq).join(" ")],
    },
    { what: "send /parity:migrate once the pane is idle", cmd: ["tmux", "send-keys", "-t", session, "-l", "/parity:migrate"] },
  );
  return { slug, dir, session, sourceDir, targetDir, intake: written, steps };
}

export interface LaunchResult {
  plan: LaunchPlan;
  /** "sent" | why the command was not typed (the session is still up: type it yourself) | "hub": no session, the hub conducts. */
  migrate: string;
}


/** Type `/parity:migrate` into the session once two consecutive reads say idle. */
async function sendWhenIdle(exec: Exec, session: string): Promise<string> {
  const POLL_MS = Number(process.env.PARITY_LAUNCH_POLL_MS) || 1500;
  const end = Date.now() + (Number(process.env.PARITY_LAUNCH_WAIT_MS) || 90_000);
  let idle = 0;
  while (Date.now() < end) {
    await sleep(POLL_MS);
    const cap = exec.run(["tmux", "capture-pane", "-p", "-t", session]);
    if (cap.status !== 0) return "pane-gone";
    const cur = /^(\d+) (\d+)\s*$/.exec(exec.run(["tmux", "display-message", "-p", "-t", session, "#{cursor_x} #{cursor_y}"]).stdout);
    const st = paneState(cap.stdout, cur ? { x: Number(cur[1]), y: Number(cur[2]) } : undefined);
    if (st === "dialog") return "dialog-open";
    idle = st === "idle" ? idle + 1 : 0;
    if (idle >= 2) {
      if (exec.run(["tmux", "send-keys", "-t", session, "-l", "/parity:migrate"]).status !== 0) return "send-failed";
      await sleep(400);
      return exec.run(["tmux", "send-keys", "-t", session, "Enter"]).status === 0 ? "sent" : "send-failed";
    }
  }
  return "pane-not-idle";
}

/**
 * `new-session` with variables of its own, over stdin: `-e KEY=value` on the command line would show the
 * credential in `ps`, and the client's environment becomes every later session's when it starts the server.
 */
function newSession(cmd: string[], env: Record<string, string | undefined>): { cmd: string[]; input: string } {
  const [tmux, verb, ...rest] = cmd as [string, string, ...string[]];
  const vars = Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : ["-e", `${k}=${v}`]));
  return { cmd: [tmux, "start-server", ";", "source-file", "-"], input: `${[verb, ...vars, ...rest].map(shq).join(" ")}\n` };
}

export async function launchMigration(opts: LaunchOptions, exec: Exec = realExec): Promise<LaunchResult> {
  const plan = planLaunch(opts, exec);
  try {
    return await runLaunch(plan, opts, exec);
  } catch (e) {
    // `planLaunch` refuses a folder that exists, so this one is ours; left behind, it would refuse the retry.
    rmSync(plan.dir, { recursive: true, force: true });
    throw e;
  }
}

async function runLaunch(plan: LaunchPlan, opts: LaunchOptions, exec: Exec): Promise<LaunchResult> {
  for (const step of plan.steps) {
    if (step.cmd[0] === "write") {
      const file = step.cmd[1] as string;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(plan.intake, null, 2)}\n`);
    } else if (step.cmd[0] === "design-import") {
      // In process, not a subprocess: no PATH assumption, and the error text reaches the caller.
      if ((await designImportCommand(step.cmd[1] as string, { dir: step.cmd[2] })) !== 0)
        throw new Error(`${step.what} failed: ${step.cmd[1]}`);
    } else if (step.what.startsWith("send ")) {
      return { plan, migrate: await sendWhenIdle(exec, plan.session) };
    } else {
      const s = opts.env && step.cmd[1] === "new-session" ? newSession(step.cmd, opts.env) : { cmd: step.cmd, input: undefined };
      // A clone is the organization's read of its repository. Not tmux: a server it starts keeps that environment for every later session.
      // With its config files out of reach too (`isolated`): `insteadOf` or a helper per address in them would still apply.
      // A migration launched from the hub's chat is a session of its own, not one of the hub's (plugin-handshake.ts).
      const env = step.cmd[1] === "new-session" && !opts.env ? { PARITY_HUB_SESSION: undefined } : step.cmd[0] === "git" && opts.env ? isolated(opts.env) : undefined;
      const r = exec.run(s.cmd, step.cwd, s.input, env);
      if (r.status !== 0) throw new Error(`${step.what} failed: ${step.cmd.join(" ")}`);
    }
  }
  return { plan, migrate: opts.conductor === "hub" ? "hub" : "not-run" };
}

export const readIntakeFile = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

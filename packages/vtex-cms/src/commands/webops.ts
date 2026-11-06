/** `webops env …` and `webops redeploy`: the storefront project's variables, without the Admin. */

import { readFileSync } from "node:fs";
import chalk from "chalk";
import type { Config } from "../client.ts";
import {
  type EnvChange,
  type WebopsCaller,
  callWebops,
  createSecret,
  deleteSecret,
  type Deployment,
  getDeployment,
  getDeploymentStep,
  getSecret,
  isWriteOnly,
  listDeployments,
  listProductionDeployments,
  listSecretKeys,
  maskValue,
  parseAssignments,
  planEnvChanges,
  redeploy,
  resolveProject,
  updateSecret,
} from "../webops.ts";
import { config, fail } from "./shared.ts";

interface ProjectOpts {
  project?: string;
  json?: boolean;
}

async function target(
  opts: ProjectOpts,
  call: WebopsCaller,
): Promise<{ cfg: Config; projectId: string; label: string } | null> {
  const cfg = await config({ storeOptional: true });
  if (!cfg) return null;
  const project = await resolveProject(cfg, opts.project, call);
  return { cfg, projectId: project.id, label: `${cfg.account} · ${project.name ?? project.id}` };
}

export async function webopsEnvLsCommand(
  opts: ProjectOpts & { values?: boolean; reveal?: boolean },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const t = await target(opts, call);
    if (!t) return 1;
    const keys = await listSecretKeys(t.cfg, t.projectId, call);
    const rows = opts.values
      ? await Promise.all(
          keys.map(async (k) => {
            if (isWriteOnly(k.type)) return { key: k.key, value: "<secret: not readable>" };
            const s = await getSecret(t.cfg, t.projectId, k.key, call);
            return { key: k.key, value: opts.reveal ? s.value : maskValue(k.key, s.value) };
          }),
        )
      : keys.map((k) => ({ key: k.key }));
    rows.sort((a, b) => a.key.localeCompare(b.key));
    if (opts.json) {
      console.log(JSON.stringify({ project: t.projectId, env: rows }, null, 2));
      return 0;
    }
    console.log(chalk.dim(`${t.label} · ${rows.length} variable(s)`));
    for (const r of rows) {
      console.log("value" in r ? `${r.key}=${r.value}` : r.key);
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function webopsEnvGetCommand(
  key: string,
  opts: ProjectOpts & { reveal?: boolean },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const t = await target(opts, call);
    if (!t) return 1;
    const s = await getSecret(t.cfg, t.projectId, key, call);
    if (isWriteOnly(s.type)) {
      console.error(
        chalk.yellow(
          `${key} is a secret: WebOps never returns its value. It is set, but unreadable.`,
        ),
      );
      if (opts.json) console.log(JSON.stringify({ key, type: s.type, value: null }));
      return 0;
    }
    const value = opts.reveal ? s.value : maskValue(key, s.value);
    console.log(opts.json ? JSON.stringify({ key, value }) : value);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

function describeChange(c: EnvChange): string {
  const shown = maskValue(c.key, c.value);
  if (c.action === "create") return `${chalk.green("+")} ${c.key}=${shown}`;
  if (c.action === "update") {
    const was =
      c.previous === null
        ? "current value is a secret and cannot be read — this replaces it"
        : `was ${maskValue(c.key, c.previous)}`;
    return `${chalk.yellow("~")} ${c.key}=${shown} ${chalk.dim(`(${was})`)}`;
  }
  return `${chalk.gray("=")} ${c.key} ${chalk.dim("(unchanged)")}`;
}

/**
 * Upserts. Reads every target key's current value first so the plan says create / update /
 * unchanged, and a run that changes nothing writes nothing. The build only picks the new values
 * up on the next deploy — `NEXT_PUBLIC_*` are inlined at build time — so this says so.
 */
export async function webopsEnvSetCommand(
  assignments: string[],
  opts: ProjectOpts & { file?: string; yes?: boolean },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const lines = [
      ...(opts.file ? readFileSync(opts.file, "utf8").split(/\r?\n/) : []),
      ...assignments,
    ];
    const wanted = parseAssignments(lines);
    if (wanted.size === 0) {
      console.error(chalk.red("Nothing to set. Pass KEY=value pairs or --file <dotenv>."));
      return 1;
    }
    // WebOps answers 400 for an empty value (secretValue min length 1). Refusing here, before the
    // first write, keeps a batch from stopping halfway with some keys written and some not.
    const empty = [...wanted].filter(([, value]) => value === "").map(([key]) => key);
    if (empty.length > 0) {
      console.error(
        chalk.red(
          `WebOps does not accept empty values: ${empty.join(", ")}. Leave them unset (an unset variable reads as empty in the build) or remove them with \`webops env rm\`.`,
        ),
      );
      return 1;
    }
    const t = await target(opts, call);
    if (!t) return 1;
    const types = new Map(
      (await listSecretKeys(t.cfg, t.projectId, call)).map((k) => [k.key, k.type] as const),
    );
    const current = new Map<string, string | null>();
    for (const key of wanted.keys()) {
      if (!types.has(key)) continue;
      current.set(
        key,
        isWriteOnly(types.get(key)) ? null : (await getSecret(t.cfg, t.projectId, key, call)).value,
      );
    }
    const plan = planEnvChanges(wanted, current);
    const writes = plan.filter((c) => c.action !== "unchanged");
    if (opts.json && !opts.yes) {
      console.log(
        JSON.stringify(
          {
            project: t.projectId,
            dryRun: true,
            changes: plan.map((c) => ({ key: c.key, action: c.action })),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    console.log(chalk.dim(t.label));
    for (const c of plan) console.log(`  ${describeChange(c)}`);
    if (writes.length === 0) {
      console.log(chalk.green("✓ nothing to change"));
      return 0;
    }
    if (!opts.yes) {
      console.log(chalk.yellow(`dry run — ${writes.length} change(s) not written. Pass --yes.`));
      return 0;
    }
    for (const c of writes) {
      if (c.action === "create") await createSecret(t.cfg, t.projectId, c.key, c.value, call);
      else await updateSecret(t.cfg, t.projectId, c.key, c.value, types.get(c.key), call);
    }
    console.log(
      `${chalk.green("✓")} ${writes.length} variable(s) written. ${chalk.dim(
        "They reach the site on the next build: `vtex-cms webops redeploy --yes`.",
      )}`,
    );
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function webopsEnvRmCommand(
  keys: string[],
  opts: ProjectOpts & { yes?: boolean },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const t = await target(opts, call);
    if (!t) return 1;
    const existing = new Set((await listSecretKeys(t.cfg, t.projectId, call)).map((k) => k.key));
    const missing = keys.filter((k) => !existing.has(k));
    if (missing.length > 0) {
      console.error(chalk.red(`Not set on ${t.label}: ${missing.join(", ")}`));
      return 1;
    }
    console.log(chalk.dim(t.label));
    for (const k of keys) console.log(`  ${chalk.red("-")} ${k}`);
    if (!opts.yes) {
      console.log(chalk.yellow(`dry run — ${keys.length} deletion(s) not done. Pass --yes.`));
      return 0;
    }
    for (const k of keys) await deleteSecret(t.cfg, t.projectId, k, call);
    console.log(`${chalk.green("✓")} ${keys.length} variable(s) deleted.`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Rebuilds the current production deployment with today's variables — the step that makes `env
 * set` take effect without pushing a commit.
 */
export async function webopsRedeployCommand(
  opts: ProjectOpts & { yes?: boolean },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const t = await target(opts, call);
    if (!t) return 1;
    const deployments = await listProductionDeployments(t.cfg, t.projectId, 10, call);
    const last = deployments.find((d) => d.current) ?? deployments[0];
    if (!last) {
      console.error(chalk.red(`${t.label} has no production deployment to rebuild.`));
      return 1;
    }
    const what = `${last.id} · ${last.meta?.branch ?? "?"}@${(last.meta?.commit ?? "").slice(0, 7)} · ${last.status ?? "?"}`;
    if (!opts.yes) {
      console.log(`${chalk.dim(t.label)}\n  would redeploy ${what}`);
      console.log(chalk.yellow("dry run — pass --yes to rebuild production."));
      return 0;
    }
    await redeploy(t.cfg, t.projectId, last.id, call);
    console.log(`${chalk.green("✓")} redeploy started for ${what}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

function statusColor(status: string | undefined): string {
  const st = status ?? "?";
  if (/SUCCESS/.test(st)) return chalk.green(st);
  if (/FAIL|ERROR|CANCEL/.test(st)) return chalk.red(st);
  return chalk.yellow(st);
}

function deploymentLine(d: Deployment): string {
  const when = (d.createdAt ?? "").replace("T", " ").slice(0, 16);
  const branch = d.meta?.branch ?? d.branch ?? "?";
  const commit = (d.meta?.commit ?? "").slice(0, 7);
  const took = typeof d.duration === "number" ? `${Math.round(d.duration / 60)}m` : "";
  const env = d.production ? "prod" : "preview";
  const live = d.current ? chalk.cyan(" ● live") : "";
  const why = d.meta?.failureReason ? chalk.red(` — ${d.meta.failureReason}`) : "";
  return `${d.id}  ${when}  ${statusColor(d.status)}  ${env}  ${branch}@${commit}  ${took}${live}${why}`;
}

/** Recent builds, newest first: status, where, how long, and why it failed when it did. */
export async function webopsDeploysLsCommand(
  opts: ProjectOpts & { limit?: number; production?: boolean; branch?: string },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const t = await target(opts, call);
    if (!t) return 1;
    const rows = await listDeployments(
      t.cfg,
      t.projectId,
      {
        perPage: opts.limit ?? 10,
        ...(opts.production ? { environment: "production" as const } : {}),
        ...(opts.branch ? { branch: opts.branch } : {}),
      },
      call,
    );
    if (opts.json) {
      console.log(JSON.stringify({ project: t.projectId, deployments: rows }, null, 2));
      return 0;
    }
    console.log(chalk.dim(`${t.label} · ${rows.length} deployment(s)`));
    for (const d of rows) console.log(deploymentLine(d));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * One build in full: every step with its status and log. Without an id, the newest build — the one
 * someone is asking about when they say "the deploy failed".
 */
export async function webopsDeploysShowCommand(
  deploymentId: string | undefined,
  opts: ProjectOpts & { tail?: number },
  call: WebopsCaller = callWebops,
): Promise<number> {
  try {
    const t = await target(opts, call);
    if (!t) return 1;
    const id =
      deploymentId ?? (await listDeployments(t.cfg, t.projectId, { perPage: 1 }, call))[0]?.id;
    if (!id) {
      console.error(chalk.red(`${t.label} has no deployments.`));
      return 1;
    }
    const detail = await getDeployment(t.cfg, t.projectId, id, call);
    const steps = await Promise.all(
      (detail.steps ?? []).map((st) => getDeploymentStep(t.cfg, t.projectId, id, st.id, call)),
    );
    if (opts.json) {
      console.log(JSON.stringify({ ...detail, steps }, null, 2));
      return 0;
    }
    console.log(chalk.dim(t.label));
    console.log(deploymentLine(detail));
    if (detail.meta?.description) console.log(chalk.dim(`  ${detail.meta.description}`));
    if (detail.meta?.failureDetail) console.log(chalk.red(`  ${detail.meta.failureDetail}`));
    const tail = opts.tail ?? 60;
    for (const st of steps) {
      const took = typeof st.duration === "number" ? ` ${st.duration}s` : "";
      console.log(`\n${chalk.bold(st.name ?? st.id)} ${statusColor(st.status)}${took}`);
      const logs = st.buildInfo?.logs?.trimEnd() ?? "";
      if (!logs) {
        console.log(chalk.dim("  (no log)"));
        continue;
      }
      const lines = logs.split("\n");
      if (lines.length > tail) {
        console.log(chalk.dim(`  … ${lines.length - tail} earlier line(s); --tail to see more`));
      }
      for (const line of lines.slice(-tail)) console.log(`  ${line}`);
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

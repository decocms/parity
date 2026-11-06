/**
 * FastStore WebOps — the project that builds and hosts the storefront for an account. Its
 * environment variables ("secrets" in the API) decide which account, locale and currency the
 * build bakes in, so setting them by hand in the Admin was the slowest step of every new market.
 *
 * Endpoints come from the WebOps Admin itself (faststore.vtex.com/_next chunks), not from public
 * docs: every request carries `?account=` and the VTEX ID token in `VtexIdclientAutCookie`, the
 * same token `vtex-cms login` already stores. The list endpoint returns keys only; values come one
 * at a time from the per-key endpoint.
 */

import type { Config } from "./client.ts";

const WEBOPS_BASE = "https://faststore.vtex.com/api/v1";

export interface WebopsRequest {
  path: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
}

/** Injected so tests record calls instead of mocking `fetch`, like `ManageCaller`. */
export type WebopsCaller = <T>(cfg: Config, req: WebopsRequest) => Promise<T>;

export const callWebops: WebopsCaller = async <T>(cfg: Config, req: WebopsRequest): Promise<T> => {
  const method = req.method ?? "GET";
  const sep = req.path.includes("?") ? "&" : "?";
  const url = `${WEBOPS_BASE}/${req.path}${sep}account=${encodeURIComponent(cfg.account)}`;
  const res = await fetch(url, {
    method,
    headers: {
      VtexIdclientAutCookie: cfg.token,
      accept: "application/json",
      ...(req.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`${method} ${req.path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
};

export interface WebopsProject {
  id: string;
  name?: string;
  account?: string;
  git?: { org?: string; repo?: string; branch?: string };
}

export interface SecretKey {
  key: string;
  type: string;
}

export interface Secret extends SecretKey {
  value: string;
}

export interface Deployment {
  id: string;
  production?: boolean;
  current?: boolean;
  status?: string;
  createdAt?: string;
  finishedAt?: string | null;
  duration?: number | null;
  branch?: string;
  source?: string;
  meta?: {
    branch?: string;
    commit?: string;
    description?: string;
    failureReason?: string;
    failureDetail?: string;
  };
}

export interface DeploymentStep {
  id: string;
  name?: string;
  status?: string;
  duration?: number | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  isOptional?: boolean;
  /** The step's log lives here, not in `output` (which the API leaves null). */
  buildInfo?: { logs?: string; duration?: string; stepStatus?: string } | null;
}

export interface DeploymentDetail extends Deployment {
  steps?: DeploymentStep[];
}

async function listProjects(
  cfg: Config,
  call: WebopsCaller = callWebops,
): Promise<WebopsProject[]> {
  const rows = await call<WebopsProject[]>(cfg, {
    path: `account/${encodeURIComponent(cfg.account)}/projects`,
  });
  return Array.isArray(rows) ? rows : [];
}

/**
 * The account's project. One account has one storefront project in practice; when there are more,
 * refuse to guess and name them, so a variable never lands on the wrong storefront.
 */
export async function resolveProject(
  cfg: Config,
  projectId: string | undefined,
  call: WebopsCaller = callWebops,
): Promise<WebopsProject> {
  const projects = await listProjects(cfg, call);
  if (projectId) {
    const match = projects.find((p) => p.id === projectId);
    if (!match) {
      throw new Error(`No WebOps project ${projectId} on ${cfg.account}.`);
    }
    return match;
  }
  if (projects.length === 0) {
    throw new Error(`${cfg.account} has no FastStore WebOps project.`);
  }
  if (projects.length > 1) {
    const names = projects.map((p) => `${p.id} (${p.name ?? "unnamed"})`).join(", ");
    throw new Error(
      `${cfg.account} has ${projects.length} WebOps projects: ${names}. Pass --project.`,
    );
  }
  return projects[0] as WebopsProject;
}

export async function listSecretKeys(
  cfg: Config,
  projectId: string,
  call: WebopsCaller = callWebops,
): Promise<SecretKey[]> {
  const res = await call<{ secrets?: SecretKey[] }>(cfg, { path: `projects/${projectId}/secrets` });
  return Array.isArray(res.secrets) ? res.secrets : [];
}

export async function getSecret(
  cfg: Config,
  projectId: string,
  key: string,
  call: WebopsCaller = callWebops,
): Promise<Secret> {
  return call<Secret>(cfg, {
    path: `projects/${projectId}/secrets/${encodeURIComponent(key)}`,
  });
}

export async function createSecret(
  cfg: Config,
  projectId: string,
  key: string,
  value: string,
  call: WebopsCaller = callWebops,
): Promise<void> {
  await call(cfg, {
    path: `projects/${projectId}/secrets`,
    method: "POST",
    body: { secretKey: key, secretValue: value, secretType: "text" },
  });
}

/**
 * Keeps the variable's type. A `secret` is write-only in the API (its value reads back as ""), and
 * sending `text` here would quietly turn it into a readable one.
 */
export async function updateSecret(
  cfg: Config,
  projectId: string,
  key: string,
  value: string,
  type = "text",
  call: WebopsCaller = callWebops,
): Promise<void> {
  await call(cfg, {
    path: `projects/${projectId}/secrets/${encodeURIComponent(key)}`,
    method: "PUT",
    body: { newSecretKey: key, newSecretValue: value, newSecretType: type },
  });
}

/** `secret`-typed variables never return their value; "" from them means hidden, not empty. */
export function isWriteOnly(type: string | undefined): boolean {
  return type === "secret";
}

export async function deleteSecret(
  cfg: Config,
  projectId: string,
  key: string,
  call: WebopsCaller = callWebops,
): Promise<void> {
  await call(cfg, {
    path: `projects/${projectId}/secrets/${encodeURIComponent(key)}`,
    method: "DELETE",
  });
}

export async function listDeployments(
  cfg: Config,
  projectId: string,
  filter: { perPage?: number; environment?: "production" | "preview"; branch?: string } = {},
  call: WebopsCaller = callWebops,
): Promise<Deployment[]> {
  const params = new URLSearchParams({
    page: "1",
    perPage: String(filter.perPage ?? 10),
    sortBy: "desc",
  });
  if (filter.environment) params.set("environment", filter.environment);
  if (filter.branch) params.set("branch", filter.branch);
  const res = await call<{ deployments?: Deployment[] }>(cfg, {
    path: `projects/${projectId}/deployments?${params.toString()}`,
  });
  return Array.isArray(res.deployments) ? res.deployments : [];
}

export async function listProductionDeployments(
  cfg: Config,
  projectId: string,
  perPage = 5,
  call: WebopsCaller = callWebops,
): Promise<Deployment[]> {
  return listDeployments(cfg, projectId, { perPage, environment: "production" }, call);
}

/**
 * One deployment with its steps. Each step's log is fetched separately: the detail answer carries
 * the step list, and `steps/{id}` carries `buildInfo.logs`. A build that fails before compiling
 * (an infrastructure failure) shows only the pre-build scan there — that absence is the diagnosis.
 */
export async function getDeployment(
  cfg: Config,
  projectId: string,
  deploymentId: string,
  call: WebopsCaller = callWebops,
): Promise<DeploymentDetail> {
  return call<DeploymentDetail>(cfg, { path: `projects/${projectId}/deployments/${deploymentId}` });
}

export async function getDeploymentStep(
  cfg: Config,
  projectId: string,
  deploymentId: string,
  stepId: string,
  call: WebopsCaller = callWebops,
): Promise<DeploymentStep> {
  return call<DeploymentStep>(cfg, {
    path: `projects/${projectId}/deployments/${deploymentId}/steps/${stepId}`,
  });
}

export async function redeploy(
  cfg: Config,
  projectId: string,
  deploymentId: string,
  call: WebopsCaller = callWebops,
): Promise<unknown> {
  return call(cfg, {
    path: `projects/${projectId}/deployments/${deploymentId}/redeploy`,
    method: "POST",
  });
}

const SENSITIVE = /(TOKEN|SECRET|PASSWORD|_KEY$|APP_KEY|CLIENT_ID|TENANT_ID)/i;

/** Credentials never reach a terminal or a log in full; everything else is plain config. */
export function maskValue(key: string, value: string): string {
  if (!SENSITIVE.test(key)) return value;
  if (value.length <= 6) return "•".repeat(value.length);
  return `${value.slice(0, 3)}${"•".repeat(Math.min(12, value.length - 6))}${value.slice(-3)}`;
}

/** `KEY=value` pairs from argv or a dotenv file. Quotes are stripped; comments and blanks ignored. */
export function parseAssignments(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Not KEY=value: ${line}`);
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^export\s+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid variable name: ${key}`);
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    out.set(key, value);
  }
  return out;
}

export type EnvChange =
  | { key: string; action: "create"; value: string }
  | { key: string; action: "update"; value: string; previous: string | null }
  | { key: string; action: "unchanged"; value: string };

/**
 * What `set` would do, decided against the values the project holds now. A `null` current value
 * is a write-only `secret`: it cannot be compared, so it is always an update with `previous: null`.
 */
export function planEnvChanges(
  wanted: Map<string, string>,
  current: Map<string, string | null>,
): EnvChange[] {
  return [...wanted].map(([key, value]): EnvChange => {
    if (!current.has(key)) return { key, action: "create", value };
    const previous = current.get(key) ?? null;
    if (previous === null) return { key, action: "update", value, previous };
    return previous === value
      ? { key, action: "unchanged", value }
      : { key, action: "update", value, previous };
  });
}

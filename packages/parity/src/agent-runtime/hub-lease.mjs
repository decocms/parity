// Client of the hub's Claude account pool (`/api/claude-accounts/*`), for a sandbox machine.
//
// On when PARITY_HUB_URL and PARITY_MACHINE_TOKEN are both set (or, for a hub on this same host, the
// credential file the hub wrote): the account tokens live on the
// hub, and this machine asks for one per process it starts (`lease`) and tells the hub what
// happened (`report`), so a limit seen here takes the account out of rotation everywhere.
// Unset: callers keep today's behaviour (the local pool, or nothing).
//
// The leased token is handed to a child's `env` by the caller and nowhere else: not argv, not
// a file, not an event. The machine credential is only ever sent as a Bearer header, and
// neither value appears in any error message built here.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const TIMEOUT_MS = 10_000;

const isLoopbackUrl = (url) => {
  try {
    return LOOPBACK.has(new URL(url).hostname);
  } catch {
    return false;
  }
};

// Where the hub's "Usar nesta máquina" button put this machine's credential (mode 0600, beside the
// hub's settings). Read only when the hub is on loopback and no credential came by env: a remote
// hub always needs the credential the admin handed out.
export const localCredentialFile = (env = process.env) =>
  env.PARITY_MACHINE_TOKEN_FILE ||
  join(env.PARITY_CONFIG_DIR || join(env.HOME || homedir(), ".config", "parity"), "machine-token");

export function hubConfig(env = process.env) {
  if (!env.PARITY_HUB_URL) return null;
  const url = env.PARITY_HUB_URL.replace(/\/+$/, "");
  if (env.PARITY_MACHINE_TOKEN) return { url, machineToken: env.PARITY_MACHINE_TOKEN };
  if (!isLoopbackUrl(url)) return null;
  try {
    const t = readFileSync(localCredentialFile(env), "utf8").trim();
    return /^pmt_[0-9a-f]{8}\.\S+$/.test(t) ? { url, machineToken: t } : null;
  } catch {
    return null;
  }
}

// The credential and the leased token travel in these requests: https, or plain http only to
// this machine itself (a hub on loopback, a tunnel).
export function assertTransport(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("PARITY_HUB_URL is not a valid URL");
  }
  if (u.protocol === "https:") return;
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return;
  throw new Error("PARITY_HUB_URL must be https (plain http only for loopback)");
}

async function call(cfg, path, body, fetchImpl) {
  assertTransport(cfg.url);
  let res;
  try {
    res = await fetchImpl(`${cfg.url}/api/claude-accounts/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.machineToken}` },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Never `e.message`: a fetch error can carry the URL.
    throw new Error("the parity hub is unreachable");
  }
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// -> { label, token, planType }                       leased
//    { none: true, earliestAt, status, error }          no account may be used now
// Throws "the parity hub is unreachable" or an auth error: the caller fails closed.
export async function lease(cfg, request = {}, fetchImpl = fetch) {
  const { status, json } = await call(cfg, "lease", { role: request.role, model: request.model }, fetchImpl);
  if (status === 200 && typeof json.token === "string" && typeof json.label === "string")
    return { label: json.label, token: json.token, planType: json.planType ?? "other" };
  if (status === 401 || status === 403) throw new Error("the parity hub refused this machine credential (revoked or wrong)");
  if (status === 429) throw new Error("the parity hub rate-limited this machine; retry shortly");
  return { none: true, earliestAt: json.earliestAt ?? null, status, error: String(json.error ?? "no account available").slice(0, 200) };
}

// event: "limited" (resetAt optional ISO), "ok" (usage optional), "failed" (dead or revoked token)
export async function report(cfg, body, fetchImpl = fetch) {
  const { status } = await call(cfg, "report", body, fetchImpl);
  return status === 200;
}

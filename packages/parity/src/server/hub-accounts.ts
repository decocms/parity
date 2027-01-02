import { execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  whyNot,
  backAt,
  type AccountMeta,
  PLANS,
  type PoolMeta,
  TIERS,
  activeLabel,
  allowanceFor,
  credentialEnv,
  estimate,
  hasCaps,
  inWindow,
  normalizeWindow,
  readMeta,
  removeToken,
  selectAccount,
  tokenFileExists,
  usageByAccount,
  validLabel,
  validToken,
  writeMeta,
  writeToken,
} from "../agent-runtime/accounts.mjs";
import {
  DEFAULT_WINDOW_MS,
  clearLimit,
  listLabels,
  markLimited,
  readLimits,
  repoint,
  tokenOf,
  tripAccount,
} from "../agent-runtime/token-pool.mjs";
import { credentialsOf } from "../hub/agent-grants.ts";
import type { ModelTokens } from "../llm/usage.ts";
import { type AccountWeek, addReading, addSpend } from "../llm/week-value.ts";
import { type GitAccess, type OrgGit, isolated } from "../hub/org-git.ts";
import { type CredentialBox, CredentialLocked, credentialBox } from "./credential-box.ts";
import { type ChildEnv, TOOLS, TOOL_KINDS, type ToolKind, readTool, toolsEnv } from "./org-tools.ts";

/**
 * The Claude accounts the sandboxes use, kept on the HUB (the hub is the source of truth, one hub
 * serves many machines). Same approach as hub-settings.ts: files in the hub's own state dir, mode
 * 0600, tmp + rename; a token is WRITE-ONLY.
 *
 *   <dir>/<label>          one token per file (the layout agent-runtime/token-pool.mjs reads)
 *   <dir>/.accounts.json   metadata, no secrets (agent-runtime/accounts.mjs documents the format)
 *   <dir>/.limits.json     observed limits, shared by every machine that reports
 *   <dir>/.machines.json   the machines: name, SHA-256 of the credential, last seen, revoked
 *   <dir>/.usage.jsonl     usage reported per account and machine (an estimate's only input)
 *   <dir>/.audit.jsonl     who leased which account, as which role, when (never a token)
 *
 * A token leaves this process in exactly one place: `lease`, answered to a valid machine credential.
 * Nothing else here returns one, and no message built here carries a submitted value.
 *
 * With sign-in, each organization has a store of its own: this same layout, in `<dir>/.orgs/<sha256 of
 * the org id>/`, with the tokens encrypted (credential-box.ts). The pool above stays the operator's. Two
 * directories, and not an owner field on each account, because then no lookup, listing, name clash or
 * lease can reach across: a machine's `lease` reads the pool and the pool only, and the only thing that
 * hands out an organization's credential is `credentialFor(org)`. Its GitHub, CMS and commerce credentials
 * (org-tools.ts) are the same store once more, one per kind in `.<kind>/` below it, and leave by `toolsFor(org)`.
 */
type Result = { status: number; body: Record<string, unknown> };
export interface Machine {
  id: string;
  name: string;
  hash: string;
  createdAt: string;
  lastSeen?: string;
  revokedAt?: string;
  /** Past it the credential is refused, as a revoked one is. */
  expiresAt?: string;
  /**
   * The organization whose migrations its workers may join (`parity worker join`). Absent = the operator's: it joins
   * only a migration that has no organization, which is every migration of a hub without sign-in.
   */
  org?: string;
  /** Accounts this machine may lease (empty/absent = all). */
  labels?: string[];
  /** Roles this machine may ask for (empty/absent = any). */
  roles?: string[];
}

const HOUR_MS = 3_600_000;
const MAX_RESET_MS = 8 * 24 * HOUR_MS;
export const LEASES_PER_MINUTE = 30;
const SEEN_EVERY_MS = 30_000;
const USAGE_COMPACT_BYTES = 2 * 1024 * 1024;
const MAX_NAME = 60;
const LOCAL = "local";
/** A machine may report a limit/failure only for an account it leased within this window. */
export const REPORT_WINDOW_MS = 7 * 24 * HOUR_MS;

const ok = (body: Record<string, unknown> = {}): Result => ({ status: 200, body });
const err = (status: number, error: string, extra: Record<string, unknown> = {}): Result => ({ status, body: { error, ...extra } });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function writeSecret(file: string, text: string) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

const str = (v: unknown, max = 40): string | undefined => (typeof v === "string" && v.length <= max && v ? v : undefined);
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9 ? Math.round(v) : 0);

export interface Accounts {
  /** Where everything is kept; absent = nothing is persisted and nothing can be written. */
  dir: string | undefined;
  view(): Result;
  addAccount(body: unknown): Result;
  patchAccount(label: string, body: unknown): Result;
  removeAccount(label: string): Result;
  patchPool(body: unknown): Result;
  createMachine(body: unknown): Result;
  revokeMachine(id: string): Result;
  patchMachine(id: string, body: unknown): Result;
  /** Before a sign-in starts: would `label` be accepted? null = yes, otherwise why not. */
  precheck(label: unknown): string | null;
  /** The end of "Entrar com a conta": the token `claude setup-token` printed, never from a request body. */
  addLoggedIn(body: unknown, token: string): Result;
  /** "Importar desta máquina": the credential the hub machine's own Claude Code is logged in with. */
  importLocal(body: unknown): Result;
  /** "Usar nesta máquina": register the machine `local` and write its credential to a 0600 file. */
  useLocal(): Result;
  /** "Verificar": one 1-token call with the account's own token, to read Anthropic's rate-limit headers. */
  probe(label: string): Promise<Result>;
  authenticate(credential: string | undefined): Machine | null;
  lease(machine: Machine, body: unknown): Result;
  report(machine: Machine, body: unknown): Result;
  /** An organization's credential for a process the hub starts. The operator's pool has none to give this way. */
  credential(name?: string, request?: AccountRequest): OrgCredential;
}
/** Who will use it, for the accounts kept for some agents or models. Absent = asked only whether there is one. */
export type AccountRequest = { role?: string; model?: string };

/** What starting an agent for an organization needs: `env` goes to the child's environment only (undefined = unset). */
export type OrgCredential =
  | {
      label: string;
      env: ChildEnv;
      /** Said by the dispatch that met the account's usage limit: it is passed over until then, so the next one is used. */
      limited?: (resetAt?: string) => void;
      /** Said when an agent ends: its list price, for what 1% of the account's week is worth (`llm/week-value.ts`). */
      spent?: (usd: number, models?: ModelTokens) => void;
    }
  /** `earliestAt`: there are accounts and none may work NOW (limit, hours, share); the first is back then. */
  | { error: string; earliestAt?: string };
/** The same for its tools. `secrets`: the tokens in `env`, by variable, for whoever must keep them out of a record. */
export type OrgTools = { env: ChildEnv; secrets: Record<string, string> } | { error: string };
/** What an organization may do with its own: add, check, remove. Machines, leases and sign-ins are the operator's. */
export type OrgAccounts = Pick<Accounts, "dir" | "view" | "addAccount" | "patchAccount" | "patchPool" | "removeAccount" | "probe" | "precheck" | "addLoggedIn" | "importLocal">;

/** Read by the hub and by `parity loop page`, which is another process on the same store. */
export const SUBSCRIPTION_ORG_ENV = "PARITY_HUB_SUBSCRIPTION_ORG";
export const SUBSCRIPTION_REFUSED =
  "uma organização usa o Claude com uma API key: login com assinatura (Pro, Max, Team) fica desligado aqui enquanto a Anthropic não aprovar esse uso por escrito";

/**
 * The environment of an agent that works for an organization. Whatever else could pay for it is taken out:
 * what Claude Code prefers over an API key, and the operator's pool and hub lease, which the usage-limit
 * hooks of that session would otherwise switch to. OpenRouter too: parity's own model calls (`llm/client.ts`) take
 * its key before a subscription, and the one in the hub's environment is the operator's.
 */
const orgEnv = (token: string): Record<string, string | undefined> => ({
  ...credentialEnv(token),
  ANTHROPIC_AUTH_TOKEN: undefined,
  OPENROUTER_API_KEY: undefined,
  CLAUDE_CODE_USE_BEDROCK: undefined,
  CLAUDE_CODE_USE_VERTEX: undefined,
  CLAUDE_CODE_USE_FOUNDRY: undefined,
  PARITY_CLAUDE_TOKEN_DIR: undefined,
  PARITY_HUB_URL: undefined,
  PARITY_MACHINE_TOKEN: undefined,
});

/** What Claude Code keeps for a logged-in user: `{ claudeAiOauth: { accessToken, expiresAt, … } }`. */
export type LocalCredentialReader = () => { token: string; expiresAt: number | null } | null;

/**
 * macOS keeps it in the Keychain, elsewhere in ~/.claude/.credentials.json. Only the access token
 * is taken: the refresh token stays where it is, because refreshing it from here would rotate it
 * and log the machine's own Claude Code out.
 */
export const readClaudeCodeCredential: LocalCredentialReader = () => {
  const parse = (raw: string) => {
    const j = JSON.parse(raw)?.claudeAiOauth;
    return typeof j?.accessToken === "string" ? { token: j.accessToken as string, expiresAt: Number.isFinite(j.expiresAt) ? (j.expiresAt as number) : null } : null;
  };
  if (process.platform === "darwin") {
    try {
      return parse(execFileSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }));
    } catch {
      /* not in the Keychain: try the file */
    }
  }
  try {
    return parse(readFileSync(join(homedir(), ".claude", ".credentials.json"), "utf8"));
  } catch {
    return null;
  }
};

const TOKEN_HINT = "token: uma linha, sem espaços, ao menos 16 caracteres (o de `claude setup-token`)";
const API_PREFIX = "sk-ant-api";
/** What `claude setup-token` prints: a person's subscription. */
const isSubscription = (token: string) => /^\s*sk-ant-oat/.test(token);

/** What the last probe of an account saw. `h5`/`d7` null = the response carried no such window: "sem dados", never 0%. */
interface Live {
  at: string;
  invalid: boolean;
  status: string | null;
  claim: string | null;
  h5: LiveWindow | null;
  d7: LiveWindow | null;
}
interface LiveWindow {
  pct: number;
  resetAt: string | null;
  status: string | null;
}
/** A subscription's limit with no reset time said: looked at again then, as the run does (`LIMIT_PROBE_MS`). */
const UNKNOWN_RESET_MS = 30 * 60_000;
/** Why an organization's account is passed over, for the person who reads the run's error. */
const PASSED_OVER: Record<string, string> = {
  parked: "pausada",
  role: "reservada a outros agentes",
  model: "reservada a outros modelos",
  limited: "no limite de uso",
  "outside-window": "fora do horário dela",
  "cap-5h": "chegou à parte da sessão de 5h que ela pode usar",
  "cap-week": "chegou à parte da semana que ela pode usar",
  "margin-5h": "perto do limite da sessão de 5h (margem de segurança)",
  "margin-week": "perto do limite da semana (margem de segurança)",
};
/** The same accounts without the agents and models each is kept for: "is there one at all?" names neither. */
const anyone = (m: PoolMeta): PoolMeta => ({
  ...m,
  accounts: Object.fromEntries(Object.entries(m.accounts).map(([l, a]) => [l, { ...a, roles: [], models: [] }])),
});
export const PROBE_EVERY_MS = 2 * 60_000;
export const LIVE_FRESH_MS = 15 * 60_000;
const PROBE_URL = "https://api.anthropic.com/v1/messages";
/** Lists models and runs none, so it costs nothing: 200 = the key is accepted, 401 = it is not. */
const KEY_CHECK_URL = "https://api.anthropic.com/v1/models?limit=1";

/** Anthropic's unified rate-limit headers, as the OAuth token sees them on any /v1/messages answer (a 429 included). */
export function readRateLimit(h: { get(name: string): string | null }): Pick<Live, "status" | "claim" | "h5" | "d7"> {
  const g = (k: string) => h.get(`anthropic-ratelimit-unified-${k}`);
  const win = (w: "5h" | "7d"): LiveWindow | null => {
    const raw = g(`${w}-utilization`);
    const pct = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    if (!Number.isFinite(pct) || pct < 0) return null;
    const reset = Number(g(`${w}-reset`));
    // Epoch seconds; anything else is no reset time rather than a wrong one.
    return { pct, resetAt: Number.isFinite(reset) && reset > 1e9 ? new Date(reset * 1000).toISOString() : null, status: g(`${w}-status`) };
  };
  return { status: g("status"), claim: g("representative-claim"), h5: win("5h"), d7: win("7d") };
}

export function createAccounts(o: { dir?: string; localCredentialFile?: string; now?: () => number; readLocalCredential?: LocalCredentialReader; probeFetch?: typeof fetch; org?: { id: string; box: CredentialBox; kind?: ToolKind; subscription?: boolean } }): Accounts {
  const dir = o.dir;
  const now = o.now ?? Date.now;
  const kind = o.org?.kind;
  const who = kind ? TOOLS[kind].who : "a Anthropic";
  const lastSeenWrite = new Map<string, number>();
  const leases = new Map<string, number[]>();

  // The two ways a token touches the disk. An organization's is never there in the clear.
  const putToken = (label: string, token: string) => writeToken(dir as string, label, o.org ? o.org.box.seal(o.org.id, label, token.trim(), kind) : token);
  const readToken = (label: string) => (o.org ? o.org.box.open(o.org.id, label, tokenOf(dir as string, label), kind) : tokenOf(dir as string, label));

  const prepare = () => mkdirSync(dir as string, { recursive: true, mode: 0o700 });
  const audit = (event: string, fields: Record<string, unknown>) => {
    if (!dir) return;
    try {
      prepare();
      appendFileSync(join(dir, ".audit.jsonl"), `${JSON.stringify({ ts: new Date(now()).toISOString(), event, ...fields })}\n`, { mode: 0o600 });
    } catch {
      /* an audit line must never fail the call it records */
    }
  };

  const machinesFile = () => join(dir as string, ".machines.json");
  const readMachines = (): Machine[] => {
    if (!dir) return [];
    try {
      const j = JSON.parse(readFileSync(machinesFile(), "utf8"));
      return Array.isArray(j.machines) ? j.machines.filter((m: Machine) => m && typeof m.id === "string" && typeof m.hash === "string") : [];
    } catch {
      return [];
    }
  };
  const writeMachines = (machines: Machine[]) => {
    prepare();
    writeSecret(machinesFile(), `${JSON.stringify({ machines }, null, 2)}\n`);
  };

  const usageFile = () => join(dir as string, ".usage.jsonl");
  const readUsage = (): unknown[] => {
    if (!dir) return [];
    try {
      return readFileSync(usageFile(), "utf8")
        .split("\n")
        .flatMap((l) => {
          try {
            return l.trim() ? [JSON.parse(l)] : [];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  };
  const appendUsage = (line: Record<string, unknown>) => {
    prepare();
    appendFileSync(usageFile(), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    // ponytail: compaction on append (keep 8 days) is the only retention; move to a rotating file if usage ever outgrows it.
    try {
      const raw = readFileSync(usageFile(), "utf8");
      if (raw.length > USAGE_COMPACT_BYTES) {
        const keep = readUsage().filter((l) => now() - Date.parse((l as { ts?: string }).ts ?? "") < 8 * 24 * HOUR_MS);
        writeSecret(usageFile(), keep.map((l) => `${JSON.stringify(l)}\n`).join(""));
      }
    } catch {
      /* best effort */
    }
  };

  const leasesFile = () => join(dir as string, ".leases.json");
  const readLeases = (): Record<string, Record<string, string>> => {
    try {
      return JSON.parse(readFileSync(leasesFile(), "utf8"));
    } catch {
      return {};
    }
  };
  const noteLease = (machineId: string, label: string, t: number) => {
    const all = readLeases();
    const mine = all[machineId] ?? {};
    mine[label] = new Date(t).toISOString();
    all[machineId] = mine;
    prepare();
    writeSecret(leasesFile(), `${JSON.stringify(all)}\n`);
  };
  const liveFile = () => join(dir as string, ".ratelimits.json");
  const readLive = (): Record<string, Live> => {
    if (!dir) return {};
    try {
      return JSON.parse(readFileSync(liveFile(), "utf8"));
    } catch {
      return {};
    }
  };
  const writeLive = (all: Record<string, Live>) => {
    prepare();
    writeSecret(liveFile(), `${JSON.stringify(all)}\n`);
  };
  // One entry per account and week, kept for good: the history is what shows that a week started to be worth less.
  const weeksFile = () => join(dir as string, ".week-values.json");
  const readWeeks = (): Record<string, AccountWeek[]> => {
    if (!dir) return {};
    try {
      return JSON.parse(readFileSync(weeksFile(), "utf8"));
    } catch {
      return {};
    }
  };
  // ponytail: read-modify-write with no lock, as `writeLive`: two agents ending in the same instant may lose one cost.
  const noteWeek = (label: string, change: (weeks: AccountWeek[]) => AccountWeek[]) => {
    try {
      const all = readWeeks();
      const before = all[label] ?? [];
      const after = change(before);
      if (after !== before) writeSecret(weeksFile(), `${JSON.stringify({ ...all, [label]: after })}\n`);
    } catch {
      /* a measurement must never fail the reading or the agent it comes from */
    }
  };
  const dropUsage = (label: string) => {
    const keep = readUsage().filter((l) => (l as { account?: string }).account !== label);
    if (dir) writeSecret(usageFile(), keep.map((l) => `${JSON.stringify(l)}\n`).join(""));
  };
  const scopeList = (v: unknown): string[] | string =>
    !Array.isArray(v) || v.some((x) => typeof x !== "string" || !/^[\w.-]{1,40}$/.test(x)) ? "uma lista de nomes curtos" : [...new Set(v.map((x: string) => x.toLowerCase()))];

  const noDir = () => err(409, "nenhuma pasta de contas: o hub foi iniciado sem persistência");

  // Validates the metadata fields of a body; the first problem wins and never echoes a value.
  const parseMeta = (b: Record<string, unknown>, base: AccountMeta): AccountMeta | string => {
    const out = { ...base };
    if ("type" in b) {
      if (typeof b.type !== "string" || !PLANS.includes(b.type)) return `type: use um de ${PLANS.join(", ")}`;
      out.type = b.type;
    }
    if ("parked" in b) {
      if (typeof b.parked !== "boolean") return "parked: precisa ser verdadeiro ou falso";
      out.parked = b.parked;
    }
    if ("window" in b) {
      if (b.window === null) out.window = undefined;
      else {
        const w = normalizeWindow(b.window);
        if (!w) return "window: dias (0-6), de/até em HH:MM (de diferente de até) e um fuso IANA válido";
        out.window = w;
      }
    }
    for (const k of ["cap5h", "capWeek"] as const) {
      if (!(k in b)) continue;
      const v = b[k];
      if (!(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100)) return `${k}: um inteiro de 1 a 100 (%)`;
      // 100 is "no cap", which is the absence of the field.
      out[k] = v === 100 ? undefined : (v as number);
    }
    if ("brlMonth" in b) {
      const v = b.brlMonth;
      if (v !== null && !(typeof v === "number" && v > 0 && v <= 1e6)) return "brlMonth: quanto a assinatura custa por mês, em reais (vazio = não informado)";
      out.brlMonth = v === null ? undefined : (v as number);
    }
    for (const k of ["roles", "models"] as const) {
      if (!(k in b)) continue;
      const v = b[k];
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !/^[\w.-]{1,40}$/.test(x))) return `${k}: uma lista de nomes curtos`;
      const list = [...new Set(v.map((x: string) => x.toLowerCase()))];
      if (k === "models" && list.some((x) => !TIERS.includes(x))) return `models: use ${TIERS.join(", ")}`;
      out[k] = list;
    }
    return out;
  };

  const save = (meta: PoolMeta, label: string, a: AccountMeta) => {
    const { window, ...rest } = a;
    meta.accounts[label] = window ? { ...rest, window } : rest;
    writeMeta(dir as string, meta);
  };

  /** The one write path for a new account; `source` is recorded for display, the token's prefix decides its env. */
  const add = (body: Record<string, unknown>, source: "login" | "token" | "apiKey" | "import", expiresAt?: string): Result => {
    if (!dir) return noDir();
    // An organization's is a name and a key: the pool's routing fields mean nothing to it.
    const b = o.org ? { label: body.label, token: body.token } : body;
    const tool = kind ? readTool(kind, body) : null;
    if (o.org && !tool && !o.org.subscription && (source !== "apiKey" || isSubscription(String(b.token)))) return err(403, SUBSCRIPTION_REFUSED);
    if (!validLabel(b.label)) return err(400, "label: letras, números, ponto, hífen ou sublinhado (até 40), sem espaços");
    const label = b.label as string;
    if (tool && "error" in tool) return err(400, tool.error);
    if (!validToken(b.token)) return err(400, TOKEN_HINT);
    const isKey = !tool && (b.token as string).trim().startsWith(API_PREFIX);
    if (source === "apiKey" && !tool && !isKey) return err(400, `token: uma API key começa com ${API_PREFIX}`);
    if (source !== "apiKey" && isKey) return err(400, "token: isso é uma API key; use a aba API key");
    if (tokenFileExists(dir, label)) return err(409, `a conta "${label}" já existe`);
    const meta = readMeta(dir);
    const a = parseMeta(source === "apiKey" ? { ...b, type: "api" } : b, { type: "other", parked: false, roles: [], models: [] });
    if (typeof a === "string") return err(400, a);
    prepare();
    try {
      putToken(label, tool ? tool.secret : (b.token as string));
    } catch (e) {
      if (e instanceof CredentialLocked) return err(503, e.message);
      throw e;
    }
    const until = expiresAt ?? tool?.expiresAt;
    save(meta, label, { ...a, source, addedAt: new Date(now()).toISOString(), ...(until ? { expiresAt: until } : {}) });
    if (!o.org && !activeLabel(dir)) repoint(dir, label);
    audit("account-added", { label, source });
    return ok({ label });
  };

  return {
    dir,

    view() {
      const t = now();
      if (!dir) return ok({ configured: false, plans: PLANS, tiers: TIERS, accounts: [], machines: [] });
      const labels = listLabels(dir);
      const meta = readMeta(dir);
      const limits = readLimits(dir);
      const { by, unattributed } = usageByAccount(readUsage(), t);
      const lives = readLive();
      const weeks = readWeeks();
      const current = activeLabel(dir);
      const all = readMachines();
      const names = new Map(all.map((m) => [m.id, m.name]));
      // When and where each account was last handed out: the newest lease across machines.
      const last = new Map<string, { at: string; machine: string }>();
      for (const [id, byLabel] of Object.entries(readLeases())) {
        for (const [label, at] of Object.entries(byLabel)) {
          if (at > (last.get(label)?.at ?? "")) last.set(label, { at, machine: names.get(id) ?? id });
        }
      }
      const accounts = labels.map((label) => {
        const m = meta.accounts[label] ?? { type: "other", parked: false, roles: [], models: [] };
        const until = Date.parse(limits.limited[label] ?? "") || 0;
        const state = m.parked ? "parked" : until > t ? "limited" : label === current ? "active" : "idle";
        return {
          label,
          type: m.type,
          parked: m.parked,
          state,
          limitedUntil: until > t ? new Date(until).toISOString() : null,
          window: m.window ?? null,
          windowOpen: inWindow(m.window, t),
          // Why an organization's is passed over now, as `credential()` decides it; null = it may serve.
          ...(o.org && !kind ? { blocked: whyNot({ label, meta: anyone(meta), limits, now: t, live: lives[label] }) } : {}),
          roles: m.roles,
          models: m.models,
          cap5h: m.cap5h ?? 100,
          capWeek: m.capWeek ?? 100,
          source: m.source ?? null,
          addedAt: m.addedAt ?? null,
          expiresAt: m.expiresAt ?? null,
          lastUsedAt: last.get(label)?.at ?? null,
          lastMachine: last.get(label)?.machine ?? null,
          // Anthropic's own numbers from the last probe; `fresh` is what lets the screen prefer them to the estimate.
          live: lives[label] ? { ...lives[label], fresh: t - Date.parse(lives[label].at) < LIVE_FRESH_MS } : null,
          weeks: weeks[label] ?? [],
          brlMonth: m.brlMonth ?? null,
          // An estimate against nominal allowances, from usage the machines reported: never Anthropic's own number.
          usage: estimate({ type: m.type, meta, rows: by[label], limitedUntil: until, now: t }),
        };
      });
      const machines = all.map(({ hash: _hash, ...m }) => m);
      const local = all.some((m) => m.name === LOCAL && !m.revokedAt);
      const allowances = Object.fromEntries(PLANS.map((p) => [p, allowanceFor(meta, p)]));
      return ok({ configured: true, plans: PLANS, tiers: TIERS, marginPct: meta.marginPct, allowances, unattributedTokens: unattributed, accounts, machines, local: { registered: local, available: Boolean(o.localCredentialFile) } });
    },

    addAccount(body) {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (kind) return add(b, "token");
      // The operator's own organization pastes either in one field: what it is decides, not what the request calls it.
      if (o.org?.subscription) return add(b, isSubscription(String(b.token)) ? "token" : "apiKey");
      const source = b.source === undefined ? (o.org ? "apiKey" : "token") : b.source;
      if (o.org && source !== "apiKey") return err(403, SUBSCRIPTION_REFUSED);
      if (source !== "token" && source !== "apiKey") return err(400, "source: token ou apiKey (login e importação têm rotas próprias)");
      return add(b, source);
    },

    precheck(label) {
      if (!dir) return "nenhuma pasta de contas: o hub foi iniciado sem persistência";
      if (!validLabel(label)) return "label: letras, números, ponto, hífen ou sublinhado (até 40), sem espaços";
      return tokenFileExists(dir, label as string) ? `a conta "${label}" já existe` : null;
    },

    addLoggedIn(body, token) {
      const { token: _drop, ...rest } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      return add({ ...rest, token }, "login");
    },

    importLocal(body) {
      if (!dir) return noDir();
      const { token: _drop, ...rest } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const got = (o.readLocalCredential ?? readClaudeCodeCredential)();
      if (!got) return err(404, "o Claude Code deste computador não está logado (nada no Keychain nem em ~/.claude/.credentials.json)");
      if (got.expiresAt !== null && got.expiresAt <= now()) return err(409, "a credencial local já expirou: abra o Claude Code neste computador para renová-la e tente de novo");
      return add({ ...rest, token: got.token }, "import", got.expiresAt === null ? undefined : new Date(got.expiresAt).toISOString());
    },

    patchAccount(label, body) {
      if (!dir) return noDir();
      if (!validLabel(label) || !tokenFileExists(dir, label)) return err(404, "conta desconhecida");
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const meta = readMeta(dir);
      const a = parseMeta(b, meta.accounts[label] ?? { type: "other", parked: false, roles: [], models: [] });
      if (typeof a === "string") return err(400, a);
      if (o.org && !o.org.subscription && isSubscription(String(b.token ?? ""))) return err(403, SUBSCRIPTION_REFUSED);
      // Anthropic gives a key no 5-hour or weekly window: a share of one would be a limit that never stops anything.
      if (o.org && (a.cap5h || a.capWeek) && ("token" in b ? String(b.token).trim().startsWith(API_PREFIX) : a.source === "apiKey"))
        return err(400, "cap5h, capWeek: uma API key não tem janela de 5h nem da semana; limite o gasto dela no Console da Anthropic");
      // A new token for the same label (the old one expired): write-only like the first one.
      if ("token" in b) {
        if (!validToken(b.token)) return err(400, TOKEN_HINT);
        putToken(label, b.token as string);
        // A replaced credential is a pasted one: an import's expiry no longer applies.
        a.source = (b.token as string).trim().startsWith(API_PREFIX) ? "apiKey" : "token";
        a.expiresAt = undefined;
        // The block and the trips belonged to the old credential: a fixed account re-enters rotation.
        clearLimit(dir, label);
      }
      save(meta, label, a);
      // A share is judged by Anthropic's reading: have one before the next agent asks.
      if (o.org && (a.cap5h || a.capWeek)) void this.probe(label).catch(() => {});
      audit("account-updated", { label, fields: Object.keys(b).filter((k) => k !== "token").concat("token" in b ? ["token"] : []) });
      return ok({ label });
    },

    removeAccount(label) {
      if (!dir) return noDir();
      if (!validLabel(label) || !tokenFileExists(dir, label)) return err(404, "conta desconhecida");
      removeToken(dir, label, listLabels(dir).find((l) => l !== label));
      clearLimit(dir, label);
      dropUsage(label);
      noteWeek(label, () => []);
      const lives = readLive();
      if (lives[label]) {
        delete lives[label];
        writeLive(lives);
      }
      const meta = readMeta(dir);
      delete meta.accounts[label];
      writeMeta(dir, meta);
      audit("account-removed", { label });
      return ok({ label });
    },

    patchPool(body) {
      if (!dir) return noDir();
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const meta = readMeta(dir);
      if ("marginPct" in b) {
        // An organization's account inside the margin is not used at all: a margin of 100 would be no account, ever.
        const max = o.org ? 99 : 100;
        if (typeof b.marginPct !== "number" || !(b.marginPct >= 0 && b.marginPct <= max)) return err(400, `marginPct: um número de 0 a ${max}`);
        meta.marginPct = b.marginPct;
      }
      if ("allowances" in b) {
        const al = b.allowances;
        if (!al || typeof al !== "object") return err(400, "allowances: um objeto por plano");
        for (const [plan, v] of Object.entries(al)) {
          if (!PLANS.includes(plan)) return err(400, `allowances: plano desconhecido (${PLANS.join(", ")})`);
          if (v === "default") delete meta.allowances[plan];
          else if (v === null) meta.allowances[plan] = null;
          else if (v && typeof v === "object" && Number((v as Record<string, unknown>).fiveHour) > 0 && Number((v as Record<string, unknown>).week) > 0) {
            meta.allowances[plan] = { fiveHour: Number((v as Record<string, unknown>).fiveHour), week: Number((v as Record<string, unknown>).week) };
          } else return err(400, "allowances: {fiveHour, week} positivos, null (sem estimativa) ou \"default\"");
        }
      }
      prepare();
      writeMeta(dir, meta);
      // As a share is: judged by Anthropic's reading, so have one before the next agent asks.
      if (o.org && meta.marginPct > 0) for (const l of listLabels(dir)) if (meta.accounts[l]?.source !== "apiKey") void this.probe(l).catch(() => {});
      audit("pool-updated", {});
      return ok();
    },

    createMachine(body) {
      if (!dir) return noDir();
      const name = str((body as { name?: unknown } | null)?.name, MAX_NAME)?.trim();
      if (!name) return err(400, `name: um nome para a máquina (até ${MAX_NAME} caracteres)`);
      const machines = readMachines();
      const id = randomBytes(4).toString("hex");
      const secret = randomBytes(24).toString("base64url");
      const scope = { labels: [] as string[], roles: [] as string[] };
      for (const k of ["labels", "roles"] as const) {
        const v = (body as Record<string, unknown> | null)?.[k];
        if (v === undefined) continue;
        const list = scopeList(v);
        if (typeof list === "string") return err(400, `${k}: ${list}`);
        scope[k] = list;
      }
      const b = (body ?? {}) as Record<string, unknown>;
      const org = b.org === undefined ? undefined : str(b.org, 100);
      if (b.org !== undefined && !org) return err(400, "org: o id da organização (até 100 caracteres)");
      const days = b.expiresInDays;
      if (days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 365))
        return err(400, "expiresInDays: de 1 a 365 dias");
      const expiresAt = days === undefined ? undefined : new Date(now() + (days as number) * 24 * HOUR_MS).toISOString();
      machines.push({
        ...{ id, name, hash: sha(secret), createdAt: new Date(now()).toISOString(), ...scope },
        ...(org ? { org } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      });
      writeMachines(machines);
      audit("machine-created", { machine: id, name, ...(org ? { org } : {}), ...(expiresAt ? { expiresAt } : {}) });
      // The only time the credential exists in clear: it is stored as a hash.
      return ok({ machine: { id, name }, credential: `pmt_${id}.${secret}` });
    },

    useLocal() {
      if (!dir) return noDir();
      if (!o.localCredentialFile) return err(409, "este hub não tem pasta de configuração para gravar a credencial local");
      // One `local` machine at a time: pressing the button again rotates its credential.
      const machines = readMachines();
      for (const m of machines) if (m.name === LOCAL && !m.revokedAt) m.revokedAt = new Date(now()).toISOString();
      const id = randomBytes(4).toString("hex");
      const secret = randomBytes(24).toString("base64url");
      machines.push({ id, name: LOCAL, hash: sha(secret), createdAt: new Date(now()).toISOString() });
      try {
        mkdirSync(dirname(o.localCredentialFile), { recursive: true, mode: 0o700 });
        writeSecret(o.localCredentialFile, `pmt_${id}.${secret}\n`);
      } catch (e) {
        return err(500, `não deu para gravar a credencial local (${(e as NodeJS.ErrnoException).code ?? "erro"})`);
      }
      writeMachines(machines);
      audit("machine-created", { machine: id, name: LOCAL, local: true });
      // The credential goes to the file only: the answer carries no secret, like every other read.
      return ok({ machine: { id, name: LOCAL } });
    },

    patchMachine(id, body) {
      if (!dir) return noDir();
      const machines = readMachines();
      const m = machines.find((x) => x.id === id);
      if (!m || m.revokedAt) return err(404, "máquina desconhecida");
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      for (const k of ["labels", "roles"] as const) {
        if (!(k in b)) continue;
        const list = scopeList(b[k]);
        if (typeof list === "string") return err(400, `${k}: ${list}`);
        m[k] = list;
      }
      writeMachines(machines);
      audit("machine-scoped", { machine: id, name: m.name, labels: m.labels ?? [], roles: m.roles ?? [] });
      return ok({ id });
    },

    revokeMachine(id) {
      if (!dir) return noDir();
      const machines = readMachines();
      const m = machines.find((x) => x.id === id);
      if (!m) return err(404, "máquina desconhecida");
      if (!m.revokedAt) m.revokedAt = new Date(now()).toISOString();
      writeMachines(machines);
      audit("machine-revoked", { machine: id, name: m.name });
      return ok({ id });
    },

    async probe(label) {
      if (!dir) return noDir();
      if (!validLabel(label) || !tokenFileExists(dir, label)) return err(404, "conta desconhecida");
      const meta = readMeta(dir);
      if (!o.org && meta.accounts[label]?.source === "apiKey") return err(409, "uma API key não tem janela de 5h: não há o que verificar");
      const t = now();
      const prev = readLive()[label];
      // Throttled: a second press inside the window answers with what the first saw.
      if (prev && t - Date.parse(prev.at) < PROBE_EVERY_MS) return ok({ label, cached: true });
      let live: Live;
      let token: string;
      try {
        token = readToken(label);
      } catch (e) {
        if (e instanceof CredentialLocked) return err(503, e.message);
        throw e;
      }
      // A subscription has no key to list models with: it is asked as the operator's pool is, below.
      if (o.org && (kind || !isSubscription(token))) {
        let status: number;
        try {
          // `error`: a redirect must not carry the key anywhere else. The body is never read, as below.
          const check = kind ? TOOLS[kind].check(JSON.parse(token)) : { url: KEY_CHECK_URL, headers: { "x-api-key": token, "anthropic-version": "2023-06-01" } };
          const r = await (o.probeFetch ?? fetch)(check.url, { headers: check.headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
          status = r.status;
        } catch {
          return err(502, `não deu para falar com ${who} agora: tente de novo em instantes`);
        }
        // Anything else (a 403, a 429, an outage) says nothing about the key: it is neither accepted nor refused.
        if (status !== 200 && status !== 401) return err(502, `${who} não confirmou a chave (HTTP ${status}): tente de novo em instantes`);
        if (!tokenFileExists(dir, label)) return err(404, "conta desconhecida"); // removed meanwhile
        const invalid = status === 401;
        writeLive({ ...readLive(), [label]: { at: new Date(t).toISOString(), invalid, status: null, claim: null, h5: null, d7: null } });
        audit("probe", { label, invalid });
        return ok({ label });
      }
      try {
        const r = await (o.probeFetch ?? fetch)(PROBE_URL, {
          method: "POST",
          redirect: "error", // a redirect must not carry the token anywhere else
          headers: {
            authorization: `Bearer ${token}`,
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "oauth-2025-04-20",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "claude-haiku-4-5",
            max_tokens: 1,
            system: "You are Claude Code, Anthropic's official CLI for Claude.",
            messages: [{ role: "user", content: "hi" }],
          }),
          signal: AbortSignal.timeout(15_000),
        });
        // The body is never read: it is not needed, and an error body could echo the credential.
        live = { at: new Date(t).toISOString(), invalid: r.status === 401, ...(r.status === 401 ? { status: null, claim: null, h5: null, d7: null } : readRateLimit(r.headers)) };
      } catch {
        // Network down or slow: keep what was known, say nothing new (never a made-up 0%).
        return err(502, "não deu para falar com a Anthropic agora: tente de novo em instantes");
      }
      writeLive({ ...readLive(), [label]: live });
      noteWeek(label, (w) => addReading(w, live.d7, live.at));
      audit("probe", { label, invalid: live.invalid });
      return ok({ label });
    },

    authenticate(credential) {
      if (!dir || !credential) return null;
      const m = /^pmt_([0-9a-f]{8})\.([\w-]{20,})$/.exec(credential);
      if (!m) return null;
      const machines = readMachines();
      const machine = machines.find((x) => x.id === m[1]);
      if (!machine || machine.revokedAt || !same(machine.hash, sha(m[2] as string))) return null;
      const t = now();
      if (machine.expiresAt && Date.parse(machine.expiresAt) <= t) return null;
      if (t - (lastSeenWrite.get(machine.id) ?? 0) > SEEN_EVERY_MS) {
        lastSeenWrite.set(machine.id, t);
        machine.lastSeen = new Date(t).toISOString();
        try {
          writeMachines(machines);
        } catch {
          /* last-seen is a courtesy */
        }
      }
      return machine;
    },

    lease(machine, body) {
      if (!dir) return noDir();
      const t = now();
      const recent = (leases.get(machine.id) ?? []).filter((x) => t - x < 60_000);
      if (recent.length >= LEASES_PER_MINUTE) return err(429, "muitas solicitações de conta; tente em instantes");
      leases.set(machine.id, [...recent, t]);
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const request = { role: str(b.role), model: str(b.model) };
      // The machine's scope is the hub's, not the caller's: a role the machine may not ask for is refused.
      if (machine.roles?.length && !machine.roles.includes((request.role ?? "other").toLowerCase())) {
        audit("lease-refused", { machine: machine.id, name: machine.name, role: request.role ?? null, reason: "role-scope" });
        return err(403, "esta máquina não pode pedir esse papel");
      }
      const labels = listLabels(dir).filter((l) => !machine.labels?.length || machine.labels.includes(l));
      if (!labels.length) return err(503, "o hub não tem contas do Claude para esta máquina");
      const meta = readMeta(dir);
      const sel = selectAccount({
        labels,
        limits: readLimits(dir),
        current: activeLabel(dir),
        now: t,
        meta,
        request,
        usageRows: meta.marginPct > 0 || hasCaps(meta) ? usageByAccount(readUsage(), t).by : {},
        switches: [],
        keepCurrent: true,
      });
      if (!("to" in sel)) {
        audit("lease-refused", { machine: machine.id, name: machine.name, role: request.role ?? null, model: request.model ?? null });
        return err(503, "nenhuma conta elegível agora", { earliestAt: "earliestAt" in sel ? sel.earliestAt : null, reasons: sel.reasons });
      }
      const a = meta.accounts[sel.to];
      // The shared rotation: an unrestricted lease that had to move off the active account moves it for every machine.
      if (sel.switched && !a?.roles.length && !a?.models.length) repoint(dir, sel.to);
      noteLease(machine.id, sel.to, t);
      audit("lease", { machine: machine.id, name: machine.name, label: sel.to, role: request.role ?? null, model: request.model ?? null });
      return ok({ label: sel.to, token: readToken(sel.to), planType: a?.type ?? "other" });
    },

    credential(name, request) {
      if (!dir || !o.org) return { error: "nenhuma credencial de organização neste hub" };
      const lives = readLive();
      const recorded = readMeta(dir);
      const { accounts } = recorded;
      const meta = request ? recorded : anyone(recorded);
      const limits = readLimits(dir);
      const why: string[] = [];
      let back = Number.POSITIVE_INFINITY;
      // One with its own hours goes first while they last: the others will still be there after them.
      const labels = listLabels(dir)
        .filter((l) => name === undefined || l === name)
        .sort((a, b) => Number(!accounts[a]?.window) - Number(!accounts[b]?.window));
      // Two Claude keys do the same job. Two of these are two stores or two accounts: picking one writes to the wrong one.
      if (kind && labels.length > 1) return { error: `há mais de uma credencial para ${who} (${labels.join(", ")}): diga qual usar` };
      for (const label of labels) {
        if (lives[label]?.invalid) {
          why.push(`"${label}": ${who} recusou a chave na última verificação`);
          continue;
        }
        if (Date.parse(accounts[label]?.expiresAt ?? "") <= now()) {
          why.push(`"${label}": expirou`);
          continue;
        }
        try {
          const token = readToken(label);
          // Asked again at each use: one saved while the hub allowed it serves nothing once it no longer does.
          if (!kind && isSubscription(token) && !o.org.subscription) {
            why.push(`"${label}": é uma assinatura, e este hub só aceita API key para esta organização`);
            continue;
          }
          if (!kind) {
            const live = lives[label];
            const reason = whyNot({ label, meta, limits, now: now(), request, live });
            const a = accounts[label];
            // Read again for the next agent (`probe` holds itself to one call in two minutes): this one goes by the last.
            if (a?.cap5h || a?.capWeek || (meta.marginPct > 0 && isSubscription(token))) void this.probe(label).catch(() => {});
            if (reason) {
              back = Math.min(back, backAt({ label, reason, meta, limits, now: now(), live }));
              why.push(`"${label}": ${PASSED_OVER[reason] ?? reason}`);
              continue;
            }
          }
          noteLease("hub", label, now());
          audit("credential", { label });
          if (kind) return { label, env: TOOLS[kind].env(JSON.parse(token)) };
          const limited = (resetAt?: string) => {
            const at = Date.parse(resetAt ?? "");
            // A key's rate limit is not a window that ends: without a time it is not taken out.
            if (!(at > now()) && !isSubscription(token)) return;
            const until = at > now() ? Math.min(at, now() + MAX_RESET_MS) : now() + UNKNOWN_RESET_MS;
            markLimited(dir, label, Math.max(until, Date.parse(readLimits(dir).limited[label] ?? "") || 0));
            audit("limited", { label, until: new Date(until).toISOString() });
          };
          const spent = (usd: number, models?: ModelTokens) => {
            if (!isSubscription(token)) return; // a key has no week
            noteWeek(label, (w) => addSpend(w, usd, models));
            void this.probe(label).catch(() => {});
          };
          return { label, env: orgEnv(token), limited, spent };
        } catch (e) {
          if (!(e instanceof CredentialLocked)) throw e;
          why.push(`"${label}": ${e.message}`);
        }
      }
      const missing = kind
        ? `falta uma credencial válida para ${who}${name === undefined ? "" : ` com o nome "${name}"`} nesta organização: um admin dela adiciona uma em Configurações › Credenciais`
        : `falta uma API key ${o.org.subscription ? "ou assinatura " : ""}válida do Claude para esta organização: um admin dela adiciona uma em Configurações › Contas do Claude`;
      if (Number.isFinite(back)) {
        const earliestAt = new Date(back).toISOString();
        return { error: `nenhuma conta do Claude desta organização pode trabalhar agora (${why.join("; ")}): a primeira volta em ${earliestAt}`, earliestAt };
      }
      return { error: why.length ? `${missing} (${why.join("; ")})` : missing };
    },

    report(machine, body) {
      if (!dir) return noDir();
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const label = str(b.label);
      if (!label || !validLabel(label) || !tokenFileExists(dir, label)) return err(404, "conta desconhecida");
      const t = now();
      // Only an account this machine holds (leased in the last window) can be taken out of rotation by it.
      const leasedAt = Date.parse(readLeases()[machine.id]?.[label] ?? "");
      if (!(t - leasedAt < REPORT_WINDOW_MS)) {
        audit("report-refused", { machine: machine.id, name: machine.name, label, event: b.event ?? null });
        return err(403, "esta máquina não tem essa conta emprestada");
      }
      if (b.event === "limited") {
        const reset = typeof b.resetAt === "string" ? Date.parse(b.resetAt) : Number.NaN;
        const until = Number.isFinite(reset) && reset > t ? Math.min(reset, t + MAX_RESET_MS) : t + DEFAULT_WINDOW_MS;
        // Never shorten a block that is already longer (another machine saw the real reset).
        const prev = Date.parse(readLimits(dir).limited[label] ?? "") || 0;
        markLimited(dir, label, Math.max(until, prev));
      } else if (b.event === "failed") {
        tripAccount(dir, label, t);
      } else if (b.event === "ok") {
        const u = (b.usage && typeof b.usage === "object" ? b.usage : {}) as Record<string, unknown>;
        if (u.input !== undefined || u.output !== undefined || u.cacheWrite !== undefined) {
          appendUsage({ ts: new Date(t).toISOString(), account: label, machine: machine.id, model: str(b.model) ?? null, input: count(u.input), output: count(u.output), cacheWrite: count(u.cacheWrite) });
        }
      } else return err(400, "event: limited, ok ou failed");
      audit("report", { machine: machine.id, name: machine.name, label, event: b.event });
      return ok();
    },
  };
}

/** Every organization's own credentials. The org always comes from the caller's session or the migration's owner, never from a request's body. */
export function createOrgAccounts(o: {
  dir?: string;
  key?: string;
  keyFile?: string;
  now?: () => number;
  probeFetch?: typeof fetch;
  /** The one organization that is the hub's operator, whose subscription may work for it. Any other needs an API key. */
  subscriptionOrg?: string;
}) {
  const root = o.dir ? join(o.dir, ".orgs") : undefined;
  const box = root ? credentialBox({ dir: root, key: o.key, keyFile: o.keyFile }) : null;
  const store = (org: string, kind?: ToolKind) =>
    createAccounts(root && box ? { dir: join(root, sha(org), kind ? `.${kind}` : ""), org: { id: org, box, kind, subscription: !kind && Boolean(o.subscriptionOrg) && org === o.subscriptionOrg }, now: o.now, probeFetch: o.probeFetch } : {});
  return {
    of: store as (org: string, kind?: ToolKind) => OrgAccounts,
    /** THE way to a credential for work on an organization's migration: that org's, or why there is none. Never another's, never the operator's. */
    credentialFor: (org: string | undefined, request?: AccountRequest): OrgCredential => (org ? store(org).credential(undefined, request) : { error: "esta migração não tem organização, então nenhuma credencial serve a ela" }),
    /**
     * The same for its tools: the environment of a child that needs the ones in `want`, or everything that is
     * missing. The value is the credential's name, or `true` for "the only one"; with several, `true` is refused.
     * A tool not asked for is taken out of that environment, never left to the machine's.
     *
     * Only the environment: a child can still open the files where `gh`, `vtex-cms` and git keep the machine's logins.
     */
    toolsFor(org: string | undefined, want: Partial<Record<ToolKind, string | true>>): OrgTools {
      if (!org) return { error: "esta migração não tem organização, então nenhuma credencial serve a ela" };
      const got = TOOL_KINDS.flatMap((k) => (want[k] === undefined ? [] : [store(org, k).credential(want[k] === true ? undefined : want[k])]));
      const missing = got.flatMap((c) => ("error" in c ? [c.error] : []));
      if (missing.length) return { error: missing.join("; ") };
      const given: ChildEnv = Object.assign({}, ...got.map((c) => ("env" in c ? c.env : {})));
      const secrets = Object.fromEntries(Object.entries(given).flatMap(([k, v]) => (v && k.endsWith("_TOKEN") ? [[k, v]] : [])));
      return { env: toolsEnv(given), secrets };
    },
    /** The hub's own `git` and `gh` calls for this organization's migration (org-git.ts): its GitHub token, or why there is none. */
    gitFor(org: string | undefined): GitAccess {
      const t = this.toolsFor(org, { github: true });
      return "error" in t ? t : { token: t.secrets.GH_TOKEN as string };
    },
    /** `gitFor` as a scope (`withGitAccess`): asked at each call, with the organization readable without it. */
    gitOf(org: () => string | undefined): OrgGit {
      return Object.assign(() => this.gitFor(org()), { org });
    },
    /**
     * A Claude session the hub starts for an organization outside a page loop (the project form's launch, the
     * general chat). It runs `git` and `gh` itself, so GitHub is required; the CMS and the catalog's store are
     * handed over when the organization has exactly one, and otherwise taken out, never left to the machine's.
     * With the files of the machine's logins out of reach as for the hub's own calls (`isolated`): a `gh` login in
     * its config directory, or a credential helper or `insteadOf` in git's user file, would otherwise still apply.
     */
    sessionTools(org: string | undefined): OrgTools {
      const want: Partial<Record<ToolKind, true>> = { github: true };
      for (const k of ["vtex-cms", "nuvemshop"] as const) if (org && "env" in store(org, k).credential()) want[k] = true;
      const t = this.toolsFor(org, want);
      return "error" in t ? t : { ...t, env: isolated(t.env) };
    },
    /**
     * What a page loop of this organization's migration runs on: the Claude credential, and the tools of each agent
     * (agent-grants.ts). The organization is fixed here, so nothing a dispatch says can reach another's.
     */
    forLoop(org: string | undefined) {
      const credential = (request?: AccountRequest) => this.credentialFor(org, request);
      const tools = (agent: string) => this.toolsFor(org, Object.fromEntries(credentialsOf(agent).map((k) => [k, true as const])));
      return {
        credential,
        tools,
        /** The hub's own `git` and `gh` around the loop: fetch, push, PR and deploy lookups. */
        git: this.gitOf(() => org),
        /**
         * What no page can be finished without: asked before the page is claimed, not as two failed dispatches and a
         * question. An account that is only resting is not missing: the loop starts, and waits for it as for a limit.
         */
        missing: (): string | undefined => [credential(), tools("reviewer")].flatMap((c) => ("error" in c && !("earliestAt" in c && c.earliestAt) ? [c.error] : [])).join("; ") || undefined,
      };
    },
    problem: () => box?.problem() ?? null,
    /** The same box, for the other secrets an organization trusts the hub with (store-source.ts). Null = nothing persisted. */
    box,
  };
}

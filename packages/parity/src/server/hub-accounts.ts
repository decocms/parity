import { execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AccountMeta,
  PLANS,
  type PoolMeta,
  TIERS,
  activeLabel,
  allowanceFor,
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
} from "../../../../hooks/lib/accounts.mjs";
import {
  DEFAULT_WINDOW_MS,
  clearLimit,
  listLabels,
  markLimited,
  readLimits,
  repoint,
  tokenOf,
  tripAccount,
} from "../../../../hooks/lib/token-pool.mjs";

/**
 * The Claude accounts the sandboxes use, kept on the HUB (the hub is the source of truth, one hub
 * serves many machines). Same approach as hub-settings.ts: files in the hub's own state dir, mode
 * 0600, tmp + rename; a token is WRITE-ONLY.
 *
 *   <dir>/<label>          one token per file (the layout hooks/lib/token-pool.mjs reads)
 *   <dir>/.accounts.json   metadata, no secrets (hooks/lib/accounts.mjs documents the format)
 *   <dir>/.limits.json     observed limits, shared by every machine that reports
 *   <dir>/.machines.json   the machines: name, SHA-256 of the credential, last seen, revoked
 *   <dir>/.usage.jsonl     usage reported per account and machine (an estimate's only input)
 *   <dir>/.audit.jsonl     who leased which account, as which role, when (never a token)
 *
 * A token leaves this process in exactly one place: `lease`, answered to a valid machine credential.
 * Nothing else here returns one, and no message built here carries a submitted value.
 */
type Result = { status: number; body: Record<string, unknown> };
interface Machine {
  id: string;
  name: string;
  hash: string;
  createdAt: string;
  lastSeen?: string;
  revokedAt?: string;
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
}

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
export const PROBE_EVERY_MS = 2 * 60_000;
export const LIVE_FRESH_MS = 15 * 60_000;
const PROBE_URL = "https://api.anthropic.com/v1/messages";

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

export function createAccounts(o: { dir?: string; localCredentialFile?: string; now?: () => number; readLocalCredential?: LocalCredentialReader; probeFetch?: typeof fetch }): Accounts {
  const dir = o.dir;
  const now = o.now ?? Date.now;
  const lastSeenWrite = new Map<string, number>();
  const leases = new Map<string, number[]>();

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
  const add = (b: Record<string, unknown>, source: "login" | "token" | "apiKey" | "import", expiresAt?: string): Result => {
    if (!dir) return noDir();
    if (!validLabel(b.label)) return err(400, "label: letras, números, ponto, hífen ou sublinhado (até 40), sem espaços");
    const label = b.label as string;
    if (!validToken(b.token)) return err(400, TOKEN_HINT);
    const isKey = (b.token as string).trim().startsWith(API_PREFIX);
    if (source === "apiKey" && !isKey) return err(400, `token: uma API key começa com ${API_PREFIX}`);
    if (source !== "apiKey" && isKey) return err(400, "token: isso é uma API key; use a aba API key");
    if (tokenFileExists(dir, label)) return err(409, `a conta "${label}" já existe`);
    const meta = readMeta(dir);
    const a = parseMeta(source === "apiKey" ? { ...b, type: "api" } : b, { type: "other", parked: false, roles: [], models: [] });
    if (typeof a === "string") return err(400, a);
    prepare();
    writeToken(dir, label, b.token as string);
    save(meta, label, { ...a, source, addedAt: new Date(now()).toISOString(), ...(expiresAt ? { expiresAt } : {}) });
    if (!activeLabel(dir)) repoint(dir, label);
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
      const source = b.source === undefined ? "token" : b.source;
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
      // A new token for the same label (the old one expired): write-only like the first one.
      if ("token" in b) {
        if (!validToken(b.token)) return err(400, TOKEN_HINT);
        writeToken(dir, label, b.token as string);
        // A replaced credential is a pasted one: an import's expiry no longer applies.
        a.source = (b.token as string).trim().startsWith(API_PREFIX) ? "apiKey" : "token";
        a.expiresAt = undefined;
        // The block and the trips belonged to the old credential: a fixed account re-enters rotation.
        clearLimit(dir, label);
      }
      save(meta, label, a);
      audit("account-updated", { label, fields: Object.keys(b).filter((k) => k !== "token").concat("token" in b ? ["token"] : []) });
      return ok({ label });
    },

    removeAccount(label) {
      if (!dir) return noDir();
      if (!validLabel(label) || !tokenFileExists(dir, label)) return err(404, "conta desconhecida");
      removeToken(dir, label, listLabels(dir).find((l) => l !== label));
      clearLimit(dir, label);
      dropUsage(label);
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
        if (typeof b.marginPct !== "number" || !(b.marginPct >= 0 && b.marginPct <= 100)) return err(400, "marginPct: um número de 0 a 100");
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
      machines.push({ id, name, hash: sha(secret), createdAt: new Date(now()).toISOString(), ...scope });
      writeMachines(machines);
      audit("machine-created", { machine: id, name });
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
      if (meta.accounts[label]?.source === "apiKey") return err(409, "uma API key não tem janela de 5h: não há o que verificar");
      const t = now();
      const prev = readLive()[label];
      // Throttled: a second press inside the window answers with what the first saw.
      if (prev && t - Date.parse(prev.at) < PROBE_EVERY_MS) return ok({ label, cached: true });
      let live: Live;
      try {
        const r = await (o.probeFetch ?? fetch)(PROBE_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenOf(dir, label)}`,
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
      return ok({ label: sel.to, token: tokenOf(dir, sel.to), planType: a?.type ?? "other" });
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

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseMachineRules } from "../hub/machines.ts";
import { parseMachinePrices } from "../timeline/cost.ts";

/**
 * The hub's runtime variables, editable from the cockpit so nobody has to pass a secret on the
 * command line (it sits in `ps` for every user of the host) or restart the hub to set up alerts.
 *
 * Precedence, one rule for every key: CLI flag > env var > this file > nothing. A key the process
 * was GIVEN (flag or env) is read-only here and says where it came from: the file can never
 * override what the process was started with, or the screen would show a value the hub is not using.
 *
 * Five of the keys are credentials (`token`, `adminToken`, `chatBotToken`, `chatSigningSecret` and `notifyUrl`: a webhook URL lets
 * whoever holds it post into the owner's channel). They are write-only: the view says that one is
 * set and where it came from, never what it is, and no message here carries a submitted value.
 */
export const DEFAULT_SETTINGS_FILE = join(homedir(), ".config", "parity", "hub-settings.json");

export const SETTING_KEYS = ["notifyUrl", "publicUrl", "prodUrl", "candUrl", "adminToken", "token", "chatUrl", "chatRoom", "chatBotId", "chatBotToken", "chatSigningSecret", "machinePrices", "machineModes"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
export const SECRET_KEYS: ReadonlySet<SettingKey> = new Set<SettingKey>(["notifyUrl", "adminToken", "token", "chatBotToken", "chatSigningSecret"]);
const URL_KEYS: ReadonlySet<SettingKey> = new Set<SettingKey>(["notifyUrl", "publicUrl", "prodUrl", "candUrl", "chatUrl"]);
const MIN_TOKEN = 8;

export type SettingSource = "flag" | "env" | "file";
export type Given = Partial<Record<SettingKey, { value: string; source: "flag" | "env" }>>;

export interface SettingView {
  key: SettingKey;
  secret: boolean;
  set: boolean;
  source: SettingSource | null;
  /** Given by the process (flag/env): not editable here. */
  locked: boolean;
  /** Only for a key that is not a secret. */
  value?: string;
}

export type SettingsResult = { ok: true; changed: SettingKey[] } | { ok: false; status: number; error: string };

function readFileValues(file: string | undefined): Partial<Record<SettingKey, string>> {
  if (!file) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // Missing is the normal first run; a torn file is no reason to stop the hub from starting.
    return {};
  }
  const out: Partial<Record<SettingKey, string>> = {};
  if (raw && typeof raw === "object") {
    for (const k of SETTING_KEYS) {
      const v = (raw as Record<string, unknown>)[k];
      if (typeof v === "string" && v.trim()) out[k] = v.trim();
    }
  }
  return out;
}

/** tmp + rename, mode 0600 from the first byte: a reader never sees a half-written file, or a world-readable one. */
export function writeSettingsFile(file: string, values: Record<string, string | undefined>): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  // `mode` is masked by the umask and ignored on an existing path: make it exact.
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Why a value is refused. Names the key, never the value. */
function invalid(key: SettingKey, value: string): string | null {
  if (!value.trim()) return `${key}: o valor está vazio (para remover, use "remover")`;
  if (URL_KEYS.has(key)) {
    try {
      const u = new URL(value.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return `${key}: precisa ser uma URL http(s)`;
      // The bot token travels to this host in a header: never in the clear.
      if (key === "chatUrl" && u.protocol !== "https:") return `${key}: precisa ser https`;
    } catch {
      return `${key}: não é uma URL válida`;
    }
    return null;
  }
  // A price per kind of worker, as JSON: refused whole when any entry is wrong (`parseMachinePrices`).
  if (key === "machinePrices") {
    const p = parseMachinePrices(value);
    return "error" in p ? p.error : null;
  }
  // Each machine's mode and maximum (`hub/machines.ts`), as JSON.
  if (key === "machineModes") {
    const p = parseMachineRules(value);
    return "error" in p ? p.error : null;
  }
  if (/\s/.test(value) || value.trim().length < MIN_TOKEN) return `${key}: use ao menos ${MIN_TOKEN} caracteres, sem espaços`;
  return null;
}

export interface Settings {
  /** Where the file lives; absent = nothing is persisted and nothing can be written. */
  file: string | undefined;
  get(key: SettingKey): string | undefined;
  source(key: SettingKey): SettingSource | null;
  view(): SettingView[];
  /** Validate the whole patch, then apply it all or none. */
  apply(patch: { set?: Partial<Record<SettingKey, unknown>>; clear?: unknown }, rules?: { tokenRequired?: boolean; tokenRequiredBy?: "network" | "access" }): SettingsResult;
}

export function createSettings(o: { file?: string; given?: Given }): Settings {
  const given = o.given ?? {};
  let stored = readFileValues(o.file);
  const effective = (k: SettingKey): { value: string; source: SettingSource } | null => {
    const g = given[k];
    if (g?.value.trim()) return { value: g.value.trim(), source: g.source };
    const f = stored[k];
    return f ? { value: f, source: "file" } : null;
  };
  const locked = (k: SettingKey) => !!given[k]?.value.trim();

  return {
    file: o.file,
    get: (k) => effective(k)?.value,
    source: (k) => effective(k)?.source ?? null,
    view: () =>
      SETTING_KEYS.map((key) => {
        const e = effective(key);
        const secret = SECRET_KEYS.has(key);
        return { key, secret, set: !!e, source: e?.source ?? null, locked: locked(key), ...(!secret && e ? { value: e.value } : {}) };
      }),
    apply(patch, rules = {}) {
      if (!o.file) return { ok: false, status: 409, error: "nenhum arquivo de configurações: o hub foi iniciado sem persistência" };
      const set = patch.set && typeof patch.set === "object" ? patch.set : {};
      const clear = Array.isArray(patch.clear) ? patch.clear : [];
      const next = { ...stored };
      const changed = new Set<SettingKey>();
      for (const [k, v] of Object.entries(set)) {
        if (!(SETTING_KEYS as readonly string[]).includes(k)) return { ok: false, status: 400, error: `chave desconhecida: ${k.slice(0, 40)}` };
        const key = k as SettingKey;
        if (locked(key)) return { ok: false, status: 409, error: `${key} foi dado ao processo por ${given[key]?.source}: edite lá, o arquivo não o sobrepõe` };
        if (typeof v !== "string") return { ok: false, status: 400, error: `${key}: o valor precisa ser um texto` };
        const bad = invalid(key, v);
        if (bad) return { ok: false, status: 400, error: bad };
        next[key] = v.trim();
        changed.add(key);
      }
      for (const k of clear) {
        if (typeof k !== "string" || !(SETTING_KEYS as readonly string[]).includes(k)) return { ok: false, status: 400, error: "chave desconhecida em \"remover\"" };
        const key = k as SettingKey;
        if (locked(key)) return { ok: false, status: 409, error: `${key} foi dado ao processo por ${given[key]?.source}: edite lá, o arquivo não o sobrepõe` };
        if (key in set) return { ok: false, status: 400, error: `${key}: definir e remover na mesma chamada` };
        delete next[key];
        changed.add(key);
      }
      if (!changed.size) return { ok: false, status: 400, error: "nada para alterar" };
      // The rules are about what the hub WILL run with, so judge the effective pair, flag/env included.
      const after = (k: SettingKey) => (locked(k) ? given[k]?.value.trim() : next[k]);
      if (after("token") && after("token") === after("adminToken")) {
        return { ok: false, status: 400, error: "o token do admin precisa ser diferente do token do hub, ou não protege nada" };
      }
      if (rules.tokenRequired && !after("token")) {
        return {
          ok: false,
          status: 400,
          error:
            rules.tokenRequiredBy === "access"
              ? "este hub confia no Access (--trust-access): o /mcp continua exigindo o bearer, então não pode ficar sem token"
              : "este hub escuta fora do loopback: não pode ficar sem token",
        };
      }
      try {
        writeSettingsFile(o.file, next);
      } catch (e) {
        return { ok: false, status: 500, error: `não deu para gravar o arquivo de configurações (${(e as NodeJS.ErrnoException).code ?? "erro"})` };
      }
      stored = next;
      return { ok: true, changed: [...changed] };
    },
  };
}

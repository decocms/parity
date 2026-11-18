/**
 * Where the login flow gets an account. Order: env, then the per-host cache, then (unless
 * `login.autoAccount` is false) a disposable one created on the spot.
 *
 * Nothing here is ever printed or put in a report: the account is a secret, and a report.json
 * travels (PR bodies, Studio cards, CI artifacts). `redact` is the one place a string that might
 * carry it is scrubbed; the flow runs every note and error message through it.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TestAccount {
  email: string;
  /** Absent for an access-code-only account: every login goes through the inbox. */
  password?: string;
  source: "env" | "cache" | "created";
  /** Mailbox that receives this account's access codes. Only accounts WE created have one. */
  inbox?: { provider: string; token: string };
}

export type AccountResult =
  | { account: TestAccount }
  | { account: null; reason: string; inconclusive?: true };

export function accountsDir(): string {
  return process.env.PARITY_ACCOUNTS_DIR ?? join(homedir(), ".config", "parity", "accounts");
}
const cachePath = (host: string) => join(accountsDir(), `${host.replace(/[^a-z0-9.-]/gi, "_")}.json`);

export function readCachedAccount(host: string): TestAccount | null {
  try {
    const raw = JSON.parse(readFileSync(cachePath(host), "utf8"));
    if (typeof raw.email !== "string") return null;
    return { ...raw, source: "cache" };
  } catch {
    return null;
  }
}

export function saveAccount(host: string, a: TestAccount): void {
  mkdirSync(accountsDir(), { recursive: true, mode: 0o700 });
  const { source: _s, ...rest } = a;
  writeFileSync(cachePath(host), JSON.stringify(rest), { mode: 0o600 });
  chmodSync(cachePath(host), 0o600); // writeFile's mode is ignored when the file already exists
}

const LOCKOUT_MS = 60 * 60_000;
const lockPath = (host: string) => cachePath(host).replace(/\.json$/, ".lock");

/** After a back-off the store's login is left alone for an hour, across runs. */
export function markLockout(host: string): void {
  mkdirSync(accountsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(lockPath(host), String(Date.now() + LOCKOUT_MS), { mode: 0o600 });
}

/** Epoch ms until which no code may be requested for `host`, or null. */
export function lockedUntil(host: string): number | null {
  try {
    const t = Number(readFileSync(lockPath(host), "utf8"));
    return t > Date.now() ? t : null;
  } catch {
    return null;
  }
}

export function envAccount(env: NodeJS.ProcessEnv = process.env): TestAccount | null {
  const email = env.PARITY_LOGIN_EMAIL;
  const password = env.PARITY_LOGIN_PASSWORD;
  return email && password ? { email, password, source: "env" } : null;
}

/**
 * The store's lockout wording. On a real VTEX store four access-code sends plus one bad validation
 * produced "Você digitou uma senha incorreta 5 vezes. Seu usuário foi bloqueado por uma hora." —
 * counted per email on the code steps too, so every match here means stop, never retry.
 */
export const LOCKOUT_RE =
  /bloquead|blocked|locked|too many|muitas tentativas|limite de tentativas|senha incorreta \d+ vezes|try again later|tente novamente (mais tarde|em)/i;
export const isLockoutText = (t: string) => LOCKOUT_RE.test(t);

/** Scrub the account's email, password and inbox token out of any string headed for a report. */
export function redact(text: string, a: TestAccount | null): string {
  if (!a) return text;
  let out = text;
  for (const secret of [a.email, a.password, a.inbox?.token]) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out;
}

// --- disposable inbox (mail.tm, fallback mail.gw: same API) -------------------------------------

const PROVIDERS = [
  { name: "mail.tm", base: "https://api.mail.tm" },
  { name: "mail.gw", base: "https://api.mail.gw" },
];

export const baseOf = (provider: string) =>
  PROVIDERS.find((p) => p.name === provider)?.base ?? PROVIDERS[0]!.base;

export const MAIL_WAIT_MS = Number(process.env.PARITY_MAIL_WAIT_MS ?? 60_000);

// mail.tm allows ~1 request/minute per client and answers 429 beyond it: that is "wait", not failure.
async function json(url: string, init?: RequestInit, tries = 3): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), ...init });
  if (res.status === 429 && tries > 1) {
    await new Promise((r) => setTimeout(r, MAIL_WAIT_MS));
    return json(url, init, tries - 1);
  }
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
  return res.json();
}

/** Create a throwaway inbox. Tries each provider; throws when none answers. */
export async function createInbox(): Promise<{
  email: string;
  inboxPassword: string;
  provider: string;
  token: string;
}> {
  let lastErr: unknown;
  for (const p of PROVIDERS) {
    try {
      const domains = await json(`${p.base}/domains`);
      const domain = domains["hydra:member"]?.[0]?.domain;
      if (!domain) throw new Error("no domain");
      const rand = Math.random().toString(36).slice(2, 10);
      const email = `parity-${rand}@${domain}`;
      const inboxPassword = `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
      const headers = { "content-type": "application/json" };
      await json(`${p.base}/accounts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ address: email, password: inboxPassword }),
      });
      const tok = await json(`${p.base}/token`, {
        method: "POST",
        headers,
        body: JSON.stringify({ address: email, password: inboxPassword }),
      });
      return { email, inboxPassword, provider: p.name, token: tok.token };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`no disposable-inbox provider answered (${(lastErr as Error)?.message})`);
}

/** The first 4-8 digit code in a mail body that is not part of a longer number. */
export function extractAccessCode(text: string): string | null {
  return text.match(/(?<![\d.])\d{4,8}(?![\d.])/)?.[0] ?? null;
}

/** Poll the inbox for a message newer than `sinceMs` and return the access code in it. */
export async function waitForAccessCode(
  inbox: NonNullable<TestAccount["inbox"]>,
  sinceMs: number,
  timeoutMs = 4 * MAIL_WAIT_MS,
): Promise<string | null> {
  const base = baseOf(inbox.provider);
  const auth = { authorization: `Bearer ${inbox.token}` };
  const deadline = Date.now() + timeoutMs;
  // First look after a short wait (the mail is usually there), then once per MAIL_WAIT_MS.
  await new Promise((r) => setTimeout(r, Math.min(10_000, MAIL_WAIT_MS)));
  while (Date.now() < deadline) {
    try {
      const list = await json(`${base}/messages`, { headers: auth });
      for (const m of list["hydra:member"] ?? []) {
        if (Date.parse(m.createdAt) < sinceMs - 5_000) continue;
        const full = await json(`${base}/messages/${m.id}`, { headers: auth });
        const code = extractAccessCode(`${full.subject ?? ""}\n${full.text ?? ""}`);
        if (code) return code;
      }
    } catch {
      /* transient: keep polling until the deadline */
    }
    await new Promise((r) => setTimeout(r, MAIL_WAIT_MS));
  }
  return null;
}

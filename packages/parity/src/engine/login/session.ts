/**
 * The browser half of the account story: is the session valid, can we log in with an access code,
 * and who creates the account when none exists. Credentials pass through here and out to the page's
 * inputs only; nothing returned from this file contains one.
 */
import type { Page } from "playwright";
import {
  type AccountResult,
  type TestAccount,
  createInbox,
  LOCKOUT_RE,
  envAccount,
  lockedUntil,
  markLockout,
  readCachedAccount,
  saveAccount,
  waitForAccessCode,
} from "./accounts.ts";

/**
 * `true`/`false` from the platform's session endpoint, `undefined` when the store has none (the
 * caller then falls back to the header's account menu). A boolean on purpose: the response carries
 * the account's email and must not travel.
 */
export async function sessionValid(page: Page): Promise<boolean | undefined> {
  return page
    .evaluate(async () => {
      try {
        const r = await fetch("/api/sessions?items=profile.email,profile.isAuthenticated", {
          credentials: "include",
        });
        if (!r.ok) return undefined;
        const j = (await r.json()) as {
          namespaces?: { profile?: { email?: { value?: string }; isAuthenticated?: { value?: string } } };
        };
        const p = j.namespaces?.profile;
        if (!p) return false;
        return p.isAuthenticated?.value === "true" || !!p.email?.value;
      } catch {
        return undefined;
      }
    })
    .catch(() => undefined);
}

const CODE_INPUT =
  "input[autocomplete='one-time-code'], input[name*='code' i], input[name*='token' i], input[name*='accesskey' i], input[inputmode='numeric']";
const CONTINUE_BTN =
  "button:has-text('código'), button:has-text('code'), button:has-text('Continuar'), button:has-text('Continue'), button:has-text('Enviar'), button:has-text('Send'), button[type=submit]";
/** A sign-up form that wants a document or full profile: we stop, we never invent one. */
const DOCUMENT_FIELD =
  "input[name*='cpf' i], input[name*='document' i], input[name*='documento' i], input[placeholder*='CPF' i]";

export type CodeLogin =
  | { ok: true }
  | { ok: false; reason: string; needsDocument?: true; backoff?: true };

/** Auth-API answers worth backing off for: any 4xx (429 included) from a login endpoint. */
function watchAuthErrors(page: Page): { hit: () => number | null; stop: () => void } {
  let bad: number | null = null;
  const on = (res: { url(): string; status(): number }) => {
    if (/vtexid|authentication|\/login/i.test(res.url()) && res.status() >= 400 && res.status() < 500)
      bad = res.status();
  };
  page.on("response", on);
  return { hit: () => bad, stop: () => page.off("response", on) };
}

const lockedOut = (page: Page) =>
  page
    .evaluate((src) => new RegExp(src, "i").test(document.body?.innerText ?? ""), LOCKOUT_RE.source)
    .catch(() => false);

/** Request an access code for `account.email`, read it from the inbox, submit it. */
export async function accessCodeLogin(page: Page, account: TestAccount): Promise<CodeLogin> {
  if (!account.inbox) return { ok: false, reason: "account has no inbox to read an access code from" };
  const email = page.locator("input[type=email], input[name*='email' i]").first();
  if (!(await email.isVisible().catch(() => false)))
    return { ok: false, reason: "no email input on the login page" };
  const watch = watchAuthErrors(page);
  try {
    await email.fill(account.email);
    const since = Date.now();
    await page.locator(CONTINUE_BTN).first().click({ timeout: 5_000 }).catch(() => undefined);
    await page.waitForTimeout(2_000);
    // Back off, never retry: a 4xx or a lockout message after the ONE code request ends the attempt.
    if (watch.hit() !== null || (await lockedOut(page)))
      return {
        ok: false,
        backoff: true,
        reason: `the login backed off the code request (HTTP ${watch.hit() ?? "lockout message"})`,
      };
    if (await page.locator(DOCUMENT_FIELD).first().isVisible().catch(() => false))
      return { ok: false, reason: "the store asks for a document to sign up", needsDocument: true };
    const codeInput = page.locator(CODE_INPUT).first();
    if (!(await codeInput.isVisible({ timeout: 8_000 }).catch(() => false)))
      return { ok: false, reason: "the store did not offer an access-code input" };
    const code = await waitForAccessCode(account.inbox, since);
    if (!code) return { ok: false, reason: "no access code arrived in the inbox" };
    await codeInput.fill(code);
    // A "create password" screen shares the code step: fill the code AND both password fields
    // before the single submit, or the store counts the empty-password validation as a failed try.
    const pwInputs = page.locator("input[type=password]");
    const nPw = await pwInputs.count().catch(() => 0);
    if (nPw > 0) {
      const pw = `Pt-${Math.random().toString(36).slice(2, 10)}-9!`;
      for (let i = 0; i < nPw; i++) await pwInputs.nth(i).fill(pw).catch(() => undefined);
      account.password = pw;
    }
    // Exactly one validation: Enter OR the button, never both.
    const submit = page.locator(CONTINUE_BTN).first();
    if (await submit.isVisible().catch(() => false)) await submit.click({ timeout: 3_000 }).catch(() => undefined);
    else await page.keyboard.press("Enter").catch(() => undefined);
    await page.waitForTimeout(2_500);
    if (watch.hit() !== null || (await lockedOut(page)))
      return {
        ok: false,
        backoff: true,
        reason: `the access code was rejected (HTTP ${watch.hit() ?? "lockout message"}); not retried`,
      };
    if (await page.locator(DOCUMENT_FIELD).first().isVisible().catch(() => false))
      return { ok: false, reason: "the store asks for a document to sign up", needsDocument: true };
    return { ok: true };
  } finally {
    watch.stop();
  }
}

// One account per host per process: prod and cand, mobile and desktop, run in parallel and would
// each create one. ponytail: whoever asks first creates it, on its own page; if that side's login is
// the broken one, both sides see the reason. Prefer-prod ordering is the upgrade.
const inflight = new Map<string, Promise<AccountResult>>();

export function resolveAccount(
  host: string,
  opts: { autoAccount: boolean; page: Page },
): Promise<AccountResult> {
  const env = envAccount();
  if (env) return Promise.resolve({ account: env });
  const cached = readCachedAccount(host);
  if (cached) return Promise.resolve({ account: cached });
  if (!opts.autoAccount)
    return Promise.resolve({
      account: null,
      reason: "no PARITY_LOGIN_EMAIL/PASSWORD, no cached account, login.autoAccount is false",
    });
  let p = inflight.get(host);
  const until = lockedUntil(host);
  if (!p && until) {
    p = Promise.resolve({
      account: null,
      reason: `a previous run was backed off by this store's login; not asking for a code again until ${new Date(until).toISOString()}`,
      inconclusive: true as const,
    });
    inflight.set(host, p);
  }
  if (!p) {
    p = createAccount(host, opts.page);
    inflight.set(host, p);
  }
  return p;
}

async function createAccount(host: string, page: Page): Promise<AccountResult> {
  let inbox: Awaited<ReturnType<typeof createInbox>>;
  try {
    inbox = await createInbox();
  } catch (e) {
    return { account: null, reason: `could not create a disposable inbox: ${(e as Error).message}` };
  }
  const account: TestAccount = {
    email: inbox.email,
    source: "created",
    inbox: { provider: inbox.provider, token: inbox.token },
  };
  const r = await accessCodeLogin(page, account);
  if (!r.ok) {
    if (r.backoff) markLockout(host);
    return {
      account: null,
      reason: r.reason,
      ...(r.needsDocument || r.backoff ? { inconclusive: true as const } : {}),
    };
  }
  if (!(await sessionValid(page))) {
    return { account: null, reason: "the access code was accepted but no session opened" };
  }
  saveAccount(host, account);
  return { account };
}

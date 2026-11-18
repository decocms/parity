import type { Page } from "playwright";

/**
 * "Entrar com email e senha", "E-mail e senha", "Email and password", "Sign in with email and
 * password". Matches the wording, not a store's markup: the IO login app opens on a choice of
 * methods (access code, social, email+password) and mounts NO email/password input until one is
 * picked, so a form lookup on the bare page finds nothing on a login that works.
 */
const EMAIL_PASSWORD_OPTION = /e-?mail\s*(e|and|&|\+|com|y)?\s*(senha|password|contrase)/i;

const INPUTS = "input[type=email], input[type=password]";

export async function hasVisibleLoginInputs(page: Page): Promise<boolean> {
  return page
    .evaluate(
      (sel) =>
        Array.from(document.querySelectorAll(sel)).some((el) => el.getClientRects().length > 0),
      INPUTS,
    )
    .catch(() => false);
}

/**
 * Make the email (+ password) inputs exist: a no-op when they already do, otherwise click the
 * "email and password" option and wait for them. Never submits anything.
 */
export async function openEmailPasswordForm(page: Page): Promise<boolean> {
  if (await hasVisibleLoginInputs(page)) return true;
  const candidates = [
    page.getByRole("button", { name: EMAIL_PASSWORD_OPTION }),
    page.getByRole("link", { name: EMAIL_PASSWORD_OPTION }),
    page.getByRole("tab", { name: EMAIL_PASSWORD_OPTION }),
    page.getByText(EMAIL_PASSWORD_OPTION),
  ];
  for (const loc of candidates) {
    const el = loc.first();
    if (!(await el.isVisible().catch(() => false))) continue;
    await el.click({ timeout: 3_000 }).catch(() => undefined);
    for (let i = 0; i < 6; i++) {
      if (await hasVisibleLoginInputs(page)) return true;
      await page.waitForTimeout(500);
    }
  }
  return hasVisibleLoginInputs(page);
}

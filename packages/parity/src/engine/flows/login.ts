import type { PageCapture, StepCapture } from "../../types/schema.ts";
import { capturePage } from "../collect.ts";
import { type TestAccount, redact } from "../login/accounts.ts";
import { openEmailPasswordForm } from "../login/io-form.ts";
import { type LoginMode, detectLoginMode } from "../login/mode.ts";
import { accessCodeLogin, resolveAccount, sessionValid } from "../login/session.ts";
import type { FlowContext, FlowResult } from "./shared.ts";
import {
  captureInpSnapshot,
  findElement,
  firstVisibleLocator,
  makeSkipStep,
  screenshotPath,
  screenshotStable,
  selFor,
  withCap,
} from "./shared.ts";

/**
 * Login flow. Runs unless `login.enabled === false`, with an account from env, the per-host cache
 * or a disposable one created on the spot (`login.autoAccount !== false`). With no account the
 * steps are `skipped` with the reason, so the check can tell "no account" from "broken login".
 *
 * The side's login MODE (platform vs site-code, see login/mode.ts) is recorded on `open-login`;
 * the check judges by the pair. Credentials: never in a note, a screenshot name or the report;
 * every free-text field goes through `redact`.
 */
export async function flowLogin(ctx: FlowContext): Promise<FlowResult> {
  const pages: PageCapture[] = [];
  const steps: StepCapture[] = [];
  const total = 5;
  const reportStart = (idx: number, name: string) =>
    ctx.onStep?.({ phase: "start", name, index: idx, total });
  const reportEnd = (
    idx: number,
    name: string,
    status: StepCapture["status"],
    durationMs: number,
    note?: string,
  ) => ctx.onStep?.({ phase: "end", name, index: idx, total, status, durationMs, note });

  const enabled = ctx.rc.login?.enabled !== false;
  let acct: TestAccount | null = null;
  let noAccountReason = "login.enabled is false in .parityrc.json";
  let mode: LoginMode = "unknown";
  const safe = (t: string) => redact(t, acct);
  const budget = { remaining: ctx.recoveryBudget ?? 3 };

  const page = await ctx.ctx.newPage();
  try {
    // Step 1: visit-home (always runs so we have a screenshot baseline)
    reportStart(1, "visit-home");
    const homeCap = await capturePage(page, {
      url: ctx.baseUrl,
      side: ctx.side,
      viewport: ctx.viewport,
      screenshotPath: screenshotPath(ctx, "login-1-home"),
    });
    pages.push(homeCap);
    const step1Status: StepCapture["status"] =
      homeCap.status >= 200 && homeCap.status < 400 ? "ok" : "failed";
    steps.push({
      step: 1,
      name: "visit-home",
      side: ctx.side,
      viewport: ctx.viewport,
      status: step1Status,
      durationMs: homeCap.durationMs,
      url: homeCap.finalUrl,
      screenshotPath: homeCap.screenshotPath,
      actionDescription: `Navegou pra home \`${ctx.baseUrl}\``,
    });
    reportEnd(1, "visit-home", step1Status, homeCap.durationMs);

    if (enabled) {
      const host = ctx.accountHost ?? new URL(ctx.baseUrl).host;
      const r = await resolveAccount(host, {
        autoAccount: ctx.rc.login?.autoAccount !== false,
        page,
      });
      acct = r.account;
      if (!r.account) noAccountReason = `no test account: ${r.reason}`;
      // The creation attempt used this page; start the steps from home again.
      if (r.account?.source === "created")
        await page.goto(ctx.baseUrl, { timeout: 20_000 }).catch(() => undefined);
    }
    if (!enabled || !acct) {
      const reason = noAccountReason;
      // The login route can be judged without credentials: a form that opens on prod and a route
      // that cannot open one on cand is a finding whether or not an account exists.
      const probe = enabled ? await detectLoginMode(page, ctx.baseUrl).catch(() => null) : null;
      const probed = !!probe && (probe.formOpen || probe.mode === "broken-proxy");
      if (probed) {
        steps.push({
          step: 2,
          name: "open-login",
          side: ctx.side,
          viewport: ctx.viewport,
          status: probe.formOpen ? "ok" : "failed",
          durationMs: 0,
          url: page.url(),
          screenshotPath: "",
          note: reason,
          actionDescription: probe.formOpen
            ? "Form de login abre (sem enviar nada)"
            : "A rota de login não abre um formulário",
          loginValidation: { stage: "form-loaded", mode: probe.mode },
        });
      }
      for (let i = probed ? 3 : 2; i <= 5; i++) {
        steps.push(
          makeSkipStep(
            i,
            ["open-login", "submit-invalid", "submit-valid", "verify-account-area"][i - 2]!,
            ctx,
            reason,
          ),
        );
      }
      return { pages, steps };
    }

    // Step 2: open-login — click trigger OR navigate to /login
    reportStart(2, "open-login");
    const t2 = Date.now();
    mode = (await detectLoginMode(page, ctx.baseUrl)).mode;
    let emailHit = await findElement(page, ctx, {
      key: "loginEmailInput",
      intent:
        "Encontrar o <input> de email no formulário de login (NÃO confundir com input de newsletter ou cadastro).",
      budget,
      stepName: "login-email-input",
    });
    if (!emailHit && (await openEmailPasswordForm(page)))
      emailHit = await findElement(page, ctx, {
        key: "loginEmailInput",
        intent: "Após escolher 'email e senha', encontrar o <input> de email do form de login.",
        budget,
        stepName: "login-email-after-option",
      });
    if (!emailHit) {
      const triggerHit = await findElement(page, ctx, {
        key: "loginTrigger",
        intent:
          "Encontrar o link/botão 'Entrar' / 'Login' / 'Minha conta' no header que abre o formulário de login.",
        budget,
        stepName: "login-trigger",
      });
      if (triggerHit) {
        await triggerHit.locator.click({ timeout: 5_000 }).catch(() => undefined);
        await page.waitForTimeout(1_500);
        await openEmailPasswordForm(page);
        emailHit = await findElement(page, ctx, {
          key: "loginEmailInput",
          intent: "Após clicar em 'Entrar', encontrar o <input> de email no form de login.",
          budget,
          stepName: "login-email-after-trigger",
        });
      }
    }
    if (!emailHit) {
      // Last resort: navigate to /login
      await page
        .goto(new URL("/login", ctx.baseUrl).toString(), { timeout: 15_000 })
        .catch(() => undefined);
      await page.waitForTimeout(1_000);
      await openEmailPasswordForm(page);
      emailHit = await findElement(page, ctx, {
        key: "loginEmailInput",
        intent: "Em /login, encontrar o <input> de email do formulário.",
        budget,
        stepName: "login-email-on-login-page",
      });
    }
    const passwordHit = emailHit
      ? await findElement(page, ctx, {
          key: "loginPasswordInput",
          intent: "Encontrar o <input> de senha (type='password') no formulário de login.",
          budget,
          stepName: "login-password-input",
        })
      : null;
    // An access-code-only account needs the email field, not a password one.
    const formReady = !!(emailHit && (passwordHit || !acct.password));
    steps.push({
      step: 2,
      name: "open-login",
      side: ctx.side,
      viewport: ctx.viewport,
      status: formReady ? "ok" : "failed",
      durationMs: Date.now() - t2,
      url: page.url(),
      screenshotPath: screenshotPath(ctx, "login-2-form"),
      selectorKey: "loginEmailInput",
      usedSelector: emailHit?.selector,
      actionDescription: formReady
        ? `Form de login carregado (\`${emailHit!.selector}\` + password)`
        : "Form de login não encontrado",
      loginValidation: { stage: "form-loaded", mode, accountSource: acct.source },
    });
    if (formReady) await screenshotStable(page, { path: screenshotPath(ctx, "login-2-form") });
    reportEnd(2, "open-login", formReady ? "ok" : "failed", Date.now() - t2);
    if (!formReady) {
      for (let i = 3; i <= 5; i++) {
        steps.push(
          makeSkipStep(
            i,
            ["submit-invalid", "submit-valid", "verify-account-area"][i - 3]!,
            ctx,
            "form-not-loaded",
          ),
        );
      }
      return { pages, steps };
    }

    // Step 3: submit-invalid — wrong credentials, expect error. Platform login is not our code and
    // every wrong attempt counts toward the store's lockout, so only site-code gets it.
    const skipInvalid = mode === "platform" || !passwordHit;
    if (skipInvalid) {
      steps.push(
        makeSkipStep(
          3,
          "submit-invalid",
          ctx,
          mode === "platform"
            ? "platform login: smoke only, no wrong-password attempt"
            : "no password path offered",
        ),
      );
    }
    reportStart(3, "submit-invalid");
    const t3 = Date.now();
    if (!skipInvalid) {
      await emailHit!.locator
        .fill(`invalid-${Date.now()}@parity-test.invalid`)
        .catch(() => undefined);
      await passwordHit!.locator.fill("wrong-password-on-purpose").catch(() => undefined);
      const submitHit = await findElement(page, ctx, {
        key: "loginSubmit",
        intent:
          "Encontrar o botão de submeter login ('Entrar', 'Login', 'Acessar') dentro do form de login.",
        budget,
        stepName: "login-submit",
      });
      if (submitHit) await submitHit.locator.click({ timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(2_000);
      const errorHit = await findElement(page, ctx, {
        key: "loginErrorMessage",
        intent:
          "Encontrar a mensagem de erro mostrada após login falho — geralmente em [role='alert'] ou perto do form.",
        budget,
        stepName: "login-error-message",
      });
      const errorMsg = errorHit
        ? await withCap(
            errorHit.locator.innerText().catch(() => ""),
            1_500,
            "",
          )
        : "";
      const errorShown =
        !!errorHit || /invalid|inv[aá]lid|incorret|n[aã]o (existe|cadastrad)/i.test(errorMsg);
      steps.push({
        step: 3,
        name: "submit-invalid",
        side: ctx.side,
        viewport: ctx.viewport,
        status: errorShown ? "ok" : "failed",
        durationMs: Date.now() - t3,
        url: page.url(),
        screenshotPath: screenshotPath(ctx, "login-3-invalid"),
        actionDescription: errorShown
          ? `Erro de credencial inválida visível: "${safe(errorMsg).slice(0, 80)}"`
          : "Submit de credencial inválida não mostrou erro",
        loginValidation: {
          stage: "error-shown",
          errorMessage: safe(errorMsg).slice(0, 200) || undefined,
        },
      });
      await screenshotStable(page, { path: screenshotPath(ctx, "login-3-invalid") });
      reportEnd(3, "submit-invalid", errorShown ? "ok" : "failed", Date.now() - t3);
    }

    // Steps 2-3 clicked real elements (open-login trigger, submit-invalid)
    // without navigating away — sample the INP they produced before step 4's
    // successful submit navigates the page and reinstalls the collector.
    await captureInpSnapshot(page, homeCap);

    // Step 4: submit-valid — real credentials, expect redirect to account area
    reportStart(4, "submit-valid");
    const t4 = Date.now();
    let method: "password" | "access-code" = "password";
    let loginNote = "";
    if (acct.password) {
      // Re-find inputs (form may have been re-rendered after error)
      const emailHit2 = await firstVisibleLocator(page, selFor(ctx, "loginEmailInput"));
      const passwordHit2 = await firstVisibleLocator(page, selFor(ctx, "loginPasswordInput"));
      if (emailHit2 && passwordHit2) {
        await emailHit2.locator.fill(acct.email).catch(() => undefined);
        await passwordHit2.locator.fill(acct.password).catch(() => undefined);
        const submitHit2 = await firstVisibleLocator(page, selFor(ctx, "loginSubmit"));
        if (submitHit2) {
          await Promise.all([
            page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined),
            submitHit2.locator.click({ timeout: 5_000 }).catch(() => undefined),
          ]);
          await page.waitForTimeout(2_000);
        }
      }
    } else {
      method = "access-code";
      const r = await accessCodeLogin(page, acct);
      if (!r.ok) loginNote = r.reason;
    }
    const sessionOk = await sessionValid(page);
    // Platform login must hand the shopper back to the site, not leave them on the platform's host.
    const returnedToSite = (() => {
      try {
        return new URL(page.url()).host === new URL(ctx.baseUrl).host;
      } catch {
        return false;
      }
    })();
    if (!returnedToSite) loginNote ||= "login did not return to the site";
    const accountMenuHit = await findElement(page, ctx, {
      key: "accountMenuTrigger",
      intent:
        "Após login bem-sucedido, encontrar o menu de conta logada no header (avatar, 'Olá <nome>', link 'Minha conta').",
      budget,
      stepName: "login-account-menu",
    });
    const loggedIn = returnedToSite && (sessionOk ?? !!accountMenuHit);
    steps.push({
      step: 4,
      name: "submit-valid",
      side: ctx.side,
      viewport: ctx.viewport,
      status: loggedIn ? "ok" : "failed",
      durationMs: Date.now() - t4,
      url: page.url(),
      screenshotPath: screenshotPath(ctx, "login-4-valid"),
      actionDescription: loggedIn
        ? `Login bem-sucedido — accountMenu visível (\`${accountMenuHit!.selector}\`)`
        : `Login com credenciais reais não logou${loginNote ? ` — ${safe(loginNote)}` : " — sessão/accountMenu não detectado"}`,
      loginValidation: {
        stage: loggedIn ? "succeeded" : "submitted",
        mode,
        method,
        accountSource: acct.source,
        ...(sessionOk === undefined ? {} : { sessionValid: sessionOk }),
      },
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "login-4-valid") });
    reportEnd(4, "submit-valid", loggedIn ? "ok" : "failed", Date.now() - t4);
    if (loggedIn && ctx.storageStatePath) {
      // Best-effort: the sweep still has its logged-in context if this write fails.
      await ctx.ctx.storageState({ path: ctx.storageStatePath }).catch(() => undefined);
    }

    // Step 5: verify-account-area — navigate to /account and check page renders
    reportStart(5, "verify-account-area");
    const t5 = Date.now();
    const accountUrlCandidates = ["/account", "/minha-conta", "/account/orders"];
    let accountCap: PageCapture | null = null;
    for (const path of accountUrlCandidates) {
      const cap = await capturePage(page, {
        url: new URL(path, ctx.baseUrl).toString(),
        side: ctx.side,
        viewport: ctx.viewport,
        screenshotPath: screenshotPath(ctx, "login-5-account"),
      });
      if (cap.status >= 200 && cap.status < 400) {
        accountCap = cap;
        break;
      }
    }
    if (accountCap) pages.push(accountCap);
    const step5Status: StepCapture["status"] = accountCap ? "ok" : "failed";
    steps.push({
      step: 5,
      name: "verify-account-area",
      side: ctx.side,
      viewport: ctx.viewport,
      status: step5Status,
      durationMs: Date.now() - t5,
      url: accountCap?.finalUrl ?? page.url(),
      screenshotPath: accountCap?.screenshotPath ?? screenshotPath(ctx, "login-5-account"),
      actionDescription: accountCap
        ? `Área logada acessível em ${accountCap.finalUrl} (HTTP ${accountCap.status})`
        : "Nenhuma URL de account respondeu 2xx — sessão pode não ter persistido",
    });
    reportEnd(5, "verify-account-area", step5Status, Date.now() - t5);
  } finally {
    await page.close().catch(() => undefined);
  }

  return { pages, steps };
}

/**
 * Account-area flow — the logged-in half of a store, which no other flow visits past the first
 * page. Runs in the SAME browser context as the `login` flow, right after it, so the session is
 * already there; when it is not (login skipped or failed), every probe is `inconclusive` and the
 * login check owns the finding.
 *
 * What a shopper would hit: each account page loads and keeps the session (no bounce to the
 * login form), a reload keeps the session, and logging out actually ends it.
 */

import type { PageCapture, StepCapture } from "../../types/schema.ts";
import { capturePage } from "../collect.ts";
import { classifyPath } from "../sitemap-discover.ts";
import type { FlowContext, FlowResult } from "./shared.ts";
import { firstVisibleLocator, screenshotPath, selFor } from "./shared.ts";
import {
  type ProbeOutcome,
  attachPageErrorCollector,
  looksLikeErrorPage,
  probeStep,
  safeGoto,
} from "./sweep-probe.ts";

/** Paths most deco/VTEX stores expose. Store-specific ones come from `rc.sweep.accountPaths`. */
const DEFAULT_ACCOUNT_PATHS = [
  "/account",
  "/account/orders",
  "/account/profile",
  "/account/addresses",
  "/minha-conta",
  "/minha-conta/pedidos",
];

const LOGOUT_SELECTORS = [
  "a:has-text('Sair')",
  "button:has-text('Sair')",
  "a:has-text('Logout')",
  "button:has-text('Logout')",
  "a:has-text('Log out')",
  "a[href*='logout' i]",
  "a[href*='/api/vtexid/pub/logout' i]",
];

function bouncedToLogin(finalUrl: string): boolean {
  try {
    const u = new URL(finalUrl);
    return (
      classifyPath(u.pathname) === "auth" && /login|entrar|signin|auth/i.test(u.pathname + u.search)
    );
  } catch {
    return false;
  }
}

export async function flowAccountArea(ctx: FlowContext): Promise<FlowResult> {
  const pages: PageCapture[] = [];
  const steps: StepCapture[] = [];
  const paths = [...new Set([...DEFAULT_ACCOUNT_PATHS, ...(ctx.rc.sweep?.accountPaths ?? [])])];
  // visit-home + one per path + reload + logout
  const total = paths.length + 3;
  const page = await ctx.ctx.newPage();
  const errors = attachPageErrorCollector(page);
  let index = 0;
  const record = async (name: string, startedAt: number, outcome: ProbeOutcome) => {
    index += 1;
    steps.push(await probeStep({ ctx, page, index, total, name, outcome, startedAt, errors }));
  };

  try {
    // Are we logged in at all? The login flow left the session in this context if it succeeded.
    let t = Date.now();
    ctx.onStep?.({ phase: "start", name: "verify-session", index: 1, total });
    await safeGoto(page, ctx.baseUrl);
    const menu = await firstVisibleLocator(page, selFor(ctx, "accountMenuTrigger"));
    if (!menu) {
      await record("verify-session", t, {
        verdict: "inconclusive",
        summary:
          "Sessão logada não detectada no header — área logada não verificada (login desabilitado, sem credenciais ou falhou)",
      });
      return { pages, steps };
    }
    await record("verify-session", t, {
      verdict: "ok",
      summary: "Sessão logada detectada no header",
    });
    errors.markBaseline();

    let firstOkPath: string | null = null;
    const notFound: string[] = [];
    for (const path of paths) {
      t = Date.now();
      const name = `account${path.replace(/\//g, "-")}`;
      ctx.onStep?.({ phase: "start", name, index: index + 1, total });
      errors.reset();
      const url = new URL(path, ctx.baseUrl).toString();
      const cap = await capturePage(page, {
        url,
        side: ctx.side,
        viewport: ctx.viewport,
        screenshotPath: screenshotPath(ctx, `sweep-${name}`),
        settleMs: 1_000,
      });
      pages.push(cap);
      const repro = ["Fazer login com a conta de teste", `Abrir ${url}`];
      if (cap.status >= 500 || (await looksLikeErrorPage(page))) {
        await record(name, t, {
          verdict: "bug",
          severity: "high",
          summary: `Área logada ${path}: HTTP ${cap.status} / tela de erro`,
          expected: "Página da conta renderiza",
          actual: `HTTP ${cap.status}`,
          reproduction: repro,
          url,
        });
        continue;
      }
      if (cap.status === 404) {
        // Not every store has every default path; a 404 is only worth a line when NO account
        // page answered — otherwise six "não verificado" rows would bury the real gaps.
        notFound.push(path);
        continue;
      }
      if (bouncedToLogin(cap.finalUrl)) {
        await record(name, t, {
          verdict: "bug",
          severity: "high",
          summary: `Área logada ${path}: redirecionou para o login mesmo com sessão ativa`,
          expected: "Página da conta com a sessão atual",
          actual: `Redirect para ${cap.finalUrl}`,
          reproduction: repro,
          url,
          suggestedFix:
            "Conferir se o loader/middleware da rota lê o cookie de sessão (VtexIdclientAutCookie) no servidor e não só no cliente.",
        });
        continue;
      }
      if (errors.novel().length) {
        await record(name, t, {
          verdict: "bug",
          severity: "medium",
          summary: `Área logada ${path}: ${errors.novel().length} erro(s) de runtime`,
          actual: errors.novel()[0],
          reproduction: repro,
          url,
        });
        continue;
      }
      firstOkPath = firstOkPath ?? path;
      await record(name, t, {
        verdict: "ok",
        summary: `Área logada ${path}: HTTP ${cap.status}`,
        url,
      });
    }

    if (!firstOkPath && notFound.length) {
      await record("account-pages", Date.now(), {
        verdict: "inconclusive",
        summary: `Nenhuma página de conta respondeu (404 em ${notFound.join(", ")}) — declare os paths em sweep.accountPaths`,
      });
    }

    // Reload keeps the session?
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: "session-survives-reload", index: index + 1, total });
    if (!firstOkPath) {
      await record("session-survives-reload", t, {
        verdict: "inconclusive",
        summary: "Reload: nenhuma página da conta carregou para testar",
      });
    } else {
      const url = new URL(firstOkPath, ctx.baseUrl).toString();
      await safeGoto(page, url);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => undefined);
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      if (bouncedToLogin(page.url())) {
        await record("session-survives-reload", t, {
          verdict: "bug",
          severity: "high",
          summary: "Sessão perdida ao recarregar a página da conta",
          expected: "Continua logado após F5",
          actual: `Redirect para ${page.url()}`,
          reproduction: ["Fazer login", `Abrir ${url}`, "Recarregar (F5)"],
          url,
        });
      } else {
        await record("session-survives-reload", t, {
          verdict: "ok",
          summary: "Sessão mantida após reload",
          url,
        });
      }
    }

    // Logout ends the session?
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: "logout", index: index + 1, total });
    await safeGoto(page, ctx.baseUrl);
    const menuAgain = await firstVisibleLocator(page, selFor(ctx, "accountMenuTrigger"));
    if (menuAgain) {
      await menuAgain.locator.hover({ timeout: 2_000 }).catch(() => undefined);
      await menuAgain.locator.click({ timeout: 2_000 }).catch(() => undefined);
      await page.waitForTimeout(600);
    }
    const logout = await firstVisibleLocator(page, LOGOUT_SELECTORS);
    if (!logout) {
      await record("logout", t, {
        verdict: "inconclusive",
        summary: "Logout: link/botão 'Sair' não detectado",
      });
    } else {
      await Promise.all([
        page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined),
        logout.locator.click({ timeout: 5_000 }).catch(() => undefined),
      ]);
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      const probeUrl = new URL(firstOkPath ?? "/account", ctx.baseUrl).toString();
      await safeGoto(page, probeUrl);
      const stillLogged =
        !bouncedToLogin(page.url()) &&
        !!(await firstVisibleLocator(page, selFor(ctx, "accountMenuTrigger")));
      if (stillLogged) {
        await record("logout", t, {
          verdict: "bug",
          severity: "high",
          summary: "Logout não encerrou a sessão — área da conta continua acessível",
          expected: "Após 'Sair', páginas da conta redirecionam para o login",
          actual: `${probeUrl} ainda abre logado`,
          reproduction: ["Fazer login", "Clicar em 'Sair'", `Abrir ${probeUrl}`],
          suggestedFix:
            "Limpar o cookie de sessão no servidor (logout do VTEX ID) e invalidar o cache de usuário do cliente.",
        });
      } else {
        await record("logout", t, { verdict: "ok", summary: "Logout encerrou a sessão" });
      }
    }
  } finally {
    await page.close().catch(() => undefined);
  }
  return { pages, steps };
}

import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  readVtexSession,
  refreshSession,
  saveSession,
  sessionAdvice,
  sessionState,
  sessionsFile,
  vtexContentPluginAdvice,
} from "../src/session.ts";

/** A JWT the code only reads — the signature is never checked, so a fake payload is enough. */
function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "ES256" })}.${b64(claims)}.sig`;
}

function home(session?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "parity-session-"));
  if (session) {
    mkdirSync(join(dir, ".config", "configstore"), { recursive: true });
    writeFileSync(join(dir, ".config", "configstore", "vtex.json"), JSON.stringify(session));
  }
  return dir;
}

const NOW = 1_700_000_000_000;
const live = { account: "acme", login: "a@b.c", token: jwt({ exp: NOW / 1000 + 3600 }) };
const dead = { account: "acme", login: "a@b.c", token: jwt({ exp: NOW / 1000 - 60 }) };
const noPath = { PATH: "" } as NodeJS.ProcessEnv;

describe("sessionState", () => {
  it("VTEX_CMS_TOKEN pula a sessao — o caminho de CI nao tem browser", () => {
    const env = { VTEX_CMS_TOKEN: "t" } as NodeJS.ProcessEnv;
    expect(sessionState("acme", env, home(), NOW).status).toBe("env-token");
  });

  it("PARITY_CMS_TOKEN ainda vale — migracoes em andamento exportam o nome antigo", () => {
    const env = { PARITY_CMS_TOKEN: "t" } as NodeJS.ProcessEnv;
    expect(sessionState("acme", env, home(), NOW).status).toBe("env-token");
  });

  it("sem sessao nenhuma esta deslogado — o toolbelt nao e mais pre-requisito", () => {
    expect(sessionState("acme", noPath, home(), NOW).status).toBe("logged-out");
  });

  it("distingue token expirado de ausente — expira em ~1 dia e o 401 e igual", () => {
    expect(sessionState("acme", noPath, home(dead), NOW).status).toBe("expired");
  });

  it("pega conta errada, que tambem responde 401 e parece token quebrado", () => {
    const state = sessionState("outra", noPath, home(live), NOW);
    expect(state.status).toBe("wrong-account");
  });

  it("ok quando a conta bate e o token esta vivo", () => {
    expect(sessionState("acme", noPath, home(live), NOW).status).toBe("ok");
  });

  it("nao exige conta esperada para considerar a sessao valida", () => {
    expect(sessionState(undefined, noPath, home(live), NOW).status).toBe("ok");
  });
});

describe("sessionAdvice", () => {
  it("avisa que o login abre browser — o agente nao consegue completar sozinho", () => {
    const state = sessionState("acme", noPath, home(), NOW);
    expect(state.status).toBe("logged-out");
    expect(sessionAdvice(state, "acme")).toContain("browser");
  });

  it("na conta errada, manda logar na conta certa", () => {
    const advice = sessionAdvice(sessionState("outra", noPath, home(live), NOW), "outra");
    expect(advice).toContain("vtex-cms login outra");
  });
});

describe("sessoes do vtex-cms", () => {
  const tokens = (exp: number, refreshToken: string | null = "rt-1") => ({
    token: jwt({ exp, sub: "dev@example.com" }),
    refreshToken,
    login: "dev@example.com",
  });

  it("a sessao salva pelo login ganha da do toolbelt, por conta", () => {
    const h = home({ ...live, account: "other" });
    saveSession("acme", tokens(NOW / 1000 + 3600), h);
    const s = readVtexSession(h, "acme");
    expect(s?.source).toBe("vtex-cms");
    expect(sessionState("acme", noPath, h, NOW).status).toBe("ok");
    // Another account still falls through to the toolbelt's session.
    expect(readVtexSession(h, "other")?.source).toBe("toolbelt");
  });

  it("arquivo de sessao e 0600 — guarda um refresh token", () => {
    const h = home();
    saveSession("acme", tokens(NOW / 1000 + 3600), h);
    expect(statSync(sessionsFile(h)).mode & 0o777).toBe(0o600);
  });

  it("expirada com refresh token e 'refreshable', sem pedir humano", () => {
    const h = home();
    saveSession("acme", tokens(NOW / 1000 - 60), h);
    const state = sessionState("acme", noPath, h, NOW);
    expect(state.status).toBe("refreshable");
    expect(sessionAdvice(state, "acme")).toBe("");
  });

  it("expirada sem refresh token pede login", () => {
    const h = home();
    saveSession("acme", tokens(NOW / 1000 - 60, null), h);
    expect(sessionState("acme", noPath, h, NOW).status).toBe("expired");
  });

  it("refreshSession grava o token novo E o refresh token rotacionado", async () => {
    const h = home();
    saveSession("acme", tokens(NOW / 1000 - 60, "rt-old"), h);
    const fresh = jwt({ exp: 9_999_999_999, sub: "dev@example.com" });
    const fake: typeof fetch = async (_u, init) => {
      expect((init?.headers as Record<string, string>).cookie).toBe("vid_rt=rt-old");
      const headers = new Headers();
      headers.append("set-cookie", `VtexIdclientAutCookie=${fresh}; Path=/`);
      headers.append("set-cookie", "vid_rt=rt-new; Path=/");
      return new Response(JSON.stringify({ status: "Success" }), { headers });
    };
    const s = await refreshSession("acme", h, fake);
    expect(s.token).toBe(fresh);
    expect(JSON.parse(readFileSync(sessionsFile(h), "utf8")).acme.refreshToken).toBe("rt-new");
  });
});

describe("vtexContentPluginAdvice", () => {
  it("null quando o plugin carrega normalmente", () => {
    expect(vtexContentPluginAdvice(() => Buffer.from(""))).toBeNull();
  });

  it("reconhece o MODULE_NOT_FOUND e sugere o symlink, sem confundir com outra falha", () => {
    const run = () => {
      throw Object.assign(new Error("Command failed"), {
        stderr: "Error: Cannot find module 'vtex'\nRequire stack:\n- .../cli-plugin-content/...",
      });
    };
    const advice = vtexContentPluginAdvice(run);
    expect(advice).toContain("ln -sfn");
    expect(advice).toContain("node_modules/vtex");
  });

  it("null numa falha diferente — nao e o problema que este check resolve", () => {
    const run = () => {
      throw new Error("command not found: vtex");
    };
    expect(vtexContentPluginAdvice(run)).toBeNull();
  });
});

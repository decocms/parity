import { describe, expect, it } from "vitest";
import { oauthLogin, refreshTokens, subjectOf } from "../src/auth.ts";

const jwt = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const TOKEN = jwt({ sub: "dev@example.com", exp: 9_999_999_999 });

/**
 * VTEX ID, faked: records every call and answers like the toolbelt endpoints do. Requests to
 * 127.0.0.1 (the loopback) go to the real network, so the local server is exercised for real.
 */
function vtexId(opts: { adminLogin?: boolean; validateStatus?: number } = {}) {
  const calls: { url: string; body: string }[] = [];
  const real = globalThis.fetch;
  const fake: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return real(input, init);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, body });
    if (url.endsWith("/toolbelt/start")) return new Response(JSON.stringify("state-123"));
    if (url.endsWith("/toolbelt/validate")) {
      return opts.validateStatus
        ? new Response("nope", { status: opts.validateStatus })
        : new Response(JSON.stringify({ token: TOKEN, refresh_token: "rt-1" }));
    }
    if (url.includes("/admin-login/v1/login")) {
      return opts.adminLogin === false
        ? new Response("", { status: 404 })
        : new Response("<script src=vtex.admin-login>");
    }
    throw new Error(`unexpected ${url}`);
  };
  /** The browser: VTEX ID would redirect it to the loopback with a one-time token. */
  const browser =
    (ott: string | null, via: "GET" | "POST" = "GET") =>
    (loginUrl: string) => {
      const start = calls.find((c) => c.url.endsWith("/toolbelt/start"))!;
      const loopback = new URLSearchParams(start.body).get("loopbackUrl")!;
      expect(loginUrl).toContain(
        encodeURIComponent("/api/vtexid/toolbelt/callback?state=state-123"),
      );
      void (via === "GET"
        ? real(`${loopback}${ott ? `?ott=${ott}` : ""}`)
        : real(loopback, {
            method: "POST",
            body: JSON.stringify({ ott }),
            headers: { "content-type": "application/json" },
          }));
    };
  return { calls, fake, browser };
}

describe("oauthLogin — o fluxo do toolbelt, sem o toolbelt", () => {
  it("start → browser volta com ott → validate → tokens, com o refresh token", async () => {
    const { calls, fake, browser } = vtexId();
    const tokens = await oauthLogin("acme", { fetch: fake, open: browser("ott-9") });
    expect(tokens).toEqual({ token: TOKEN, refreshToken: "rt-1", login: "dev@example.com" });

    const start = new URLSearchParams(calls.find((c) => c.url.endsWith("/start"))!.body);
    expect(start.get("loopbackUrl")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/login_callback$/);
    expect(start.get("secretHash")).toMatch(/^[A-Za-z0-9+/]{43}=$/); // sha256, base64
    const validate = new URLSearchParams(calls.find((c) => c.url.endsWith("/validate"))!.body);
    expect(validate.get("state")).toBe("state-123");
    expect(validate.get("ott")).toBe("ott-9");
    // The secret itself only ever goes to validate — start gets its hash.
    expect(validate.get("secret")).toHaveLength(128);
    expect(start.get("secretHash")).not.toBe(validate.get("secret"));
  });

  it("aceita o ott por POST tambem, como o toolbelt", async () => {
    const { fake, browser } = vtexId();
    const tokens = await oauthLogin("acme", { fetch: fake, open: browser("ott-post", "POST") });
    expect(tokens.token).toBe(TOKEN);
  });

  it("conta sem admin-login cai na pagina do auth-server", async () => {
    const { fake, browser } = vtexId({ adminLogin: false });
    let url = "";
    await oauthLogin("acme", {
      fetch: fake,
      open: (u) => {
        url = u;
        browser("ott")(u);
      },
    });
    expect(url).toContain("https://acme.myvtex.com/_v/private/auth-server/v1/login?returnUrl=");
  });

  it("callback sem ott falha, nao fica esperando", async () => {
    const { fake, browser } = vtexId();
    await expect(oauthLogin("acme", { fetch: fake, open: browser(null) })).rejects.toThrow(
      /one-time token/,
    );
  });

  it("validate recusado vira erro com o status", async () => {
    const { fake, browser } = vtexId({ validateStatus: 401 });
    await expect(oauthLogin("acme", { fetch: fake, open: browser("ott") })).rejects.toThrow(
      /validate: HTTP 401/,
    );
  });

  it("ninguem termina o login: timeout em vez de pendurar para sempre", async () => {
    const { fake } = vtexId();
    await expect(
      oauthLogin("acme", { fetch: fake, open: () => {}, timeoutMs: 50 }),
    ).rejects.toThrow(/Timed out/);
  });
});

describe("refreshTokens", () => {
  const answer = (status: string, cookies: string[]) => {
    const headers = new Headers();
    for (const c of cookies) headers.append("set-cookie", c);
    return new Response(JSON.stringify({ status }), { headers });
  };

  it("manda o refresh token no cookie vid_rt e le os dois cookies novos", async () => {
    let sent: RequestInit | undefined;
    const fake: typeof fetch = async (url, init) => {
      sent = init;
      expect(String(url)).toBe("https://acme.myvtex.com/api/vtexid/refreshtoken/admin");
      return answer("Success", [
        `VtexIdclientAutCookie=${TOKEN}; Path=/; HttpOnly`,
        "vid_rt=rt-2; Path=/",
      ]);
    };
    const tokens = await refreshTokens("acme", "rt-1", fake);
    expect((sent?.headers as Record<string, string>).cookie).toBe("vid_rt=rt-1");
    expect(tokens).toEqual({ token: TOKEN, refreshToken: "rt-2", login: "dev@example.com" });
  });

  it("status diferente de Success falha", async () => {
    await expect(refreshTokens("acme", "rt", async () => answer("Expired", []))).rejects.toThrow(
      /refresh failed/,
    );
  });

  it("Success sem os cookies tambem falha — um token vazio nao e sessao", async () => {
    await expect(
      refreshTokens("acme", "rt", async () => answer("Success", ["vid_rt=x"])),
    ).rejects.toThrow(/no session/);
  });
});

describe("subjectOf", () => {
  it("le o sub sem validar a assinatura, e null para lixo", () => {
    expect(subjectOf(TOKEN)).toBe("dev@example.com");
    expect(subjectOf("not-a-jwt")).toBeNull();
  });
});

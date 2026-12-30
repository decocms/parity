import { createHash, randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Studio as an OAuth provider, on loopback: discovery, open client registration, authorize (signs
 * `user` in without a page), token with PKCE and a rotating refresh token, userinfo and the
 * organizations list, in the shapes the public decocms/studio code answers. A refresh token used
 * twice is refused, so a race shows.
 */
export async function fakeStudio(host = "127.0.0.1") {
  const s = {
    url: "",
    user: {
      sub: "user_ana",
      name: "Ana",
      email: "ana@example.com",
      email_verified: true,
    } as Record<string, unknown>,
    orgs: [{ id: "org_example", slug: "acme", name: "Acme", logo: null }] as Array<
      Record<string, unknown>
    >,
    /** `down`: every call fails with a 502. */
    down: false,
    /** What the organizations route answers instead, to test a shape that is not an answer. */
    orgsRaw: undefined as unknown,
    /** Tokens stop working, as when the person revokes the client. */
    revokeAll() {
      access.clear();
      refresh.clear();
    },
    expireAccess: () => access.clear(),
    registrations: 0,
    refreshes: 0,
    tokenCalls: 0,
    orgCalls: 0,
    revoked: [] as string[],
    authorizeParams: null as URLSearchParams | null,
    /** Every secret handed out: none may appear anywhere outside the hub's process. */
    secrets: [] as string[],
    delayMs: 0,
    server: null as unknown as Server,
    close: () =>
      new Promise<void>((done) => {
        s.server.closeAllConnections();
        s.server.close(() => done());
      }),
  };
  const clients = new Map<string, string[]>();
  const codes = new Map<
    string,
    { challenge: string; redirect: string; client: string; user: Record<string, unknown> }
  >();
  const access = new Map<string, Record<string, unknown>>();
  const refresh = new Map<string, Record<string, unknown>>();
  const mint = (kind: string) => {
    const t = `${kind}_${randomBytes(16).toString("hex")}`;
    s.secrets.push(t);
    return t;
  };
  s.server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", s.url);
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (s.down) return json(502, { error: "down" });
    let raw = "";
    for await (const c of req) raw += c;
    const user = access.get(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        return json(200, {
          issuer: s.url,
          authorization_endpoint: `${s.url}/api/auth/oauth2/authorize`,
          token_endpoint: `${s.url}/api/auth/oauth2/token`,
          registration_endpoint: `${s.url}/api/auth/oauth2/register`,
          userinfo_endpoint: `${s.url}/api/auth/oauth2/userinfo`,
          revocation_endpoint: `${s.url}/api/auth/oauth2/revoke`,
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        });
      case "/api/auth/oauth2/register": {
        s.registrations++;
        const id = `client_${s.registrations}`;
        clients.set(id, JSON.parse(raw).redirect_uris);
        return json(201, { client_id: id });
      }
      case "/api/auth/oauth2/authorize": {
        const q = url.searchParams;
        s.authorizeParams = q;
        const redirect = q.get("redirect_uri") ?? "";
        if (
          !clients.get(q.get("client_id") ?? "")?.includes(redirect) ||
          q.get("code_challenge_method") !== "S256"
        )
          return json(400, { error: "invalid_request" });
        const code = mint("code");
        codes.set(code, {
          challenge: q.get("code_challenge") ?? "",
          redirect,
          client: q.get("client_id") ?? "",
          user: s.user,
        });
        const to = new URL(redirect);
        for (const [k, v] of Object.entries({ code, state: q.get("state") ?? "", iss: s.url }))
          to.searchParams.set(k, v);
        return res.writeHead(302, { location: to.href }).end();
      }
      case "/api/auth/oauth2/token": {
        const f = new URLSearchParams(raw);
        s.tokenCalls++;
        let who: Record<string, unknown> | undefined;
        if (f.get("grant_type") === "refresh_token") {
          s.refreshes++;
          const t = f.get("refresh_token") ?? "";
          who = refresh.get(t);
          refresh.delete(t);
        } else {
          const c = codes.get(f.get("code") ?? "");
          codes.delete(f.get("code") ?? "");
          const proof = createHash("sha256")
            .update(f.get("code_verifier") ?? "")
            .digest("base64url");
          if (
            c &&
            c.challenge === proof &&
            c.redirect === f.get("redirect_uri") &&
            c.client === f.get("client_id")
          )
            who = c.user;
        }
        if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
        if (!who) return json(400, { error: "invalid_grant", error_description: `refused ${raw}` });
        const a = mint("access");
        const r = mint("refresh");
        access.set(a, who);
        refresh.set(r, who);
        return json(200, {
          access_token: a,
          refresh_token: r,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      case "/api/auth/oauth2/userinfo":
        return user ? json(200, user) : json(401, { error: "invalid_token" });
      case "/api/auth/oauth2/revoke":
        s.revoked.push(new URLSearchParams(raw).get("token") ?? "");
        return json(200, {});
      case "/api/_me/organizations":
        s.orgCalls++;
        if (!user) return json(401, { error: "Unauthorized" });
        return json(200, s.orgsRaw ?? { organizations: s.orgs });
    }
    return json(404, { error: "not found" });
  });
  await new Promise<void>((ready) => s.server.listen(0, "127.0.0.1", ready));
  s.url = `http://${host}:${(s.server.address() as AddressInfo).port}`;
  return s;
}

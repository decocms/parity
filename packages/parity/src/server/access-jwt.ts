import { createPublicKey, createVerify, type JsonWebKey } from "node:crypto";

/**
 * Cloudflare Access puts a signed JWT in `Cf-Access-Jwt-Assertion` on every request it lets
 * through. The header alone proves nothing: the hub also listens on the LAN, where anyone can
 * send it. So it is trusted only after the signature (team JWKS), `aud` (this Access app),
 * `iss` and `exp` all check out.
 */
export interface AccessConfig {
  /** Team name: `<team>.cloudflareaccess.com`. */
  team: string;
  /** The Access application's AUD tag. */
  aud: string;
  /** Test seam: returns the team's JWKS (default: fetch the certs endpoint). */
  jwks?: () => Promise<{ keys: Array<JsonWebKey & { kid?: string }> }>;
}

const b64 = (s: string) => Buffer.from(s, "base64url");

export function accessVerifier(cfg: AccessConfig): (jwt: string | undefined) => Promise<boolean> {
  const iss = `https://${cfg.team}.cloudflareaccess.com`;
  let cache: { at: number; keys: Array<JsonWebKey & { kid?: string }> } | null = null;
  const keys = async (refresh: boolean) => {
    // ponytail: refetch at most once an hour, or once per unknown `kid` (key rotation).
    if (!cache || refresh || Date.now() - cache.at > 3_600_000) {
      const doc = cfg.jwks
        ? await cfg.jwks()
        : ((await (await fetch(`${iss}/cdn-cgi/access/certs`)).json()) as { keys: never[] });
      cache = { at: Date.now(), keys: doc.keys };
    }
    return cache.keys;
  };
  return async (jwt) => {
    try {
      const [h, p, s] = (jwt ?? "").split(".");
      if (!h || !p || !s) return false;
      const head = JSON.parse(b64(h).toString());
      if (head.alg !== "RS256") return false;
      let jwk = (await keys(false)).find((k) => k.kid === head.kid);
      jwk ??= (await keys(true)).find((k) => k.kid === head.kid);
      if (!jwk) return false;
      const ok = createVerify("RSA-SHA256")
        .update(`${h}.${p}`)
        .verify(createPublicKey({ key: jwk, format: "jwk" }), b64(s));
      if (!ok) return false;
      const c = JSON.parse(b64(p).toString());
      const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
      return (
        c.iss === iss &&
        aud.includes(cfg.aud) &&
        typeof c.exp === "number" &&
        c.exp * 1000 > Date.now()
      );
    } catch {
      return false;
    }
  };
}

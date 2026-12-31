import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { IDENTITY_HEADERS } from "./hub-compare.ts";
import type { SignIn } from "./hub-sign-in.ts";
import { HUB_COOKIE, cookieOf, safeEq, send } from "./hub-util.ts";

/**
 * The admin's browser on the hub's own machine, without a typed token: `parity hub` prints an address that works
 * once, and opening it signs that browser in.
 *
 * The agents run on this machine too, so what the browser gets comes in two halves, and a write needs both:
 *  - an HttpOnly cookie, which no script can read. But a cookie ignores the port: the browser also sends it to
 *    every other server on this host, a preview that an agent wrote included.
 *  - a key the app keeps in `localStorage`, which belongs to one origin (the port counts) but any script of that
 *    origin can read. It travels in `x-parity-admin`, where the admin token does.
 * The compared sites' scripts must then not run on this origin: hub.ts moves them to another one (`live`).
 *
 * Everything is in this process's memory: a restart ends it.
 */
export const LOCAL_ADMIN_PATH = "/admin/enter";
const TTL_MS = 10 * 60_000;
const random = () => randomBytes(32).toString("base64url");

/** Only a literal address: `localhost` can resolve to `::1`, where another program may listen on the same port. */
export const canSignInLocally = (host: string) => host === "127.0.0.1" || host === "::1";

/** @param origin the hub's own address, known once it listens. */
export function createLocalAdmin(origin: () => string, now: () => number = Date.now) {
  let secret: string | null = random();
  let until = now() + TTL_MS;
  let session: { cookie: string; key: string; seat: symbol } | null = null;
  const cookieName = () => `${HUB_COOKIE}_admin_${new URL(origin()).port || 80}`;

  /** Asked at the address the hub listens on, by nobody in between: a tunnel or a proxy reaches a loopback socket too. */
  const direct = (req: IncomingMessage) => req.headers.host === new URL(origin()).host && !Object.keys(req.headers).some((h) => IDENTITY_HEADERS.test(h));

  /** The request comes with this browser's cookie, and not from a page of another port (same site, so `Strict` lets it through). */
  const held = (req: IncomingMessage) => {
    const from = req.headers["sec-fetch-site"];
    const c = session && direct(req) && (from === undefined || from === "same-origin" || from === "none") ? cookieOf(req, cookieName()) : null;
    return c !== null && session !== null && safeEq(c, session.cookie);
  };

  return {
    address: () => `${origin()}${LOCAL_ADMIN_PATH}?once=${secret}`,
    /** A new address, for a browser that was closed or came late: a restart would stop the run loops. Who enters last is the admin. */
    renew(): string {
      secret = random();
      until = now() + TTL_MS;
      return this.address();
    },
    /** A browser was signed in: from here on this origin has something for a compared site's script to steal. */
    live: () => session !== null,
    held,
    /** Whether `req` may do what the admin does. A write says where it comes from; one that does not is refused. */
    may: (req: IncomingMessage) =>
      held(req) &&
      session !== null &&
      safeEq(String(req.headers["x-parity-admin"] ?? ""), session.key) &&
      (req.method === "GET" || req.method === "HEAD" || req.headers.origin === origin()),
    /** The one-time address. `extra`: cookies that go with the session. */
    enter(req: IncomingMessage, res: ServerResponse, url: URL, extra: string[] = []) {
      const quiet = { "referrer-policy": "no-referrer" };
      if (req.method !== "GET") return send(res, 405, "GET only", "text/plain", { allow: "GET", ...quiet });
      const ok = direct(req) && secret !== null && now() < until && safeEq(url.searchParams.get("once") ?? "", secret);
      if (!ok) return send(res, 403, "this address does not work: it opens once, for 10 minutes, in a browser on the hub's own machine. The terminal of `parity hub` says how to get a new one.", "text/plain", quiet);
      secret = null;
      session = { cookie: random(), key: random(), seat: Symbol() };
      return void res
        .writeHead(302, {
          // The spent secret leaves the address. The key goes in the fragment, which no server and no Referer sees;
          // the app takes it from there at once. Not from a route: whoever got the cookie could ask for it first.
          location: `/#admin=${session.key}`,
          "set-cookie": [...extra, `${cookieName()}=${session.cookie}; HttpOnly; SameSite=Strict; Path=/`],
          // A compared site may have run on this origin before: its service worker would outlive it.
          "clear-site-data": '"storage"',
          "cache-control": "no-store",
          ...quiet,
        })
        .end();
    },
    /** The session as the panes' origin asks for it (hub-compare.ts). There is no person and no organization here. */
    panes: {
      hold: (req) => (session && held(req) ? { key: "admin", seat: session.seat } : null),
      held: async (h) => (session && h.seat === session.seat ? ({ person: {}, session: {} } as never) : null),
      follow: () => {},
    } satisfies Pick<SignIn, "hold" | "held" | "follow">,
  };
}

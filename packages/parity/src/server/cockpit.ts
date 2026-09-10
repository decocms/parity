import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type CockpitContext, cockpitApi } from "./cockpit-api.ts";
import { COCKPIT_HTML } from "./cockpit-html.ts";
import { type ServerHandle, proxyRequest } from "./proxy-server.ts";

/**
 * The cockpit server: three views over artifacts already on disk.
 *
 * Bound to 127.0.0.1 and unauthenticated, because it reads a client's repo and
 * proxies arbitrary URLs with `X-Frame-Options` stripped. That combination is
 * fine on a loopback socket for the person running the migration and is not
 * something to expose; `--host` exists but says so.
 */
export async function startCockpit(
  ctx: CockpitContext,
  opts: { port?: number; host?: string } = {},
): Promise<ServerHandle> {
  const server = createServer((req, res) => {
    handle(req, res, ctx).catch((err) => {
      try {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: (err as Error).message }));
      } catch {
        /* response already sent */
      }
    });
  });

  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => ready());
  });

  const addr = server.address() as AddressInfo | string | null;
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const host = opts.host ?? "127.0.0.1";
  return {
    port,
    url: `http://${host}:${port}/`,
    close: () =>
      new Promise<void>((done) => {
        try {
          server.closeAllConnections?.();
          server.closeIdleConnections?.();
        } catch {
          /* older node */
        }
        server.close(() => done());
        setTimeout(() => done(), 1_000);
      }),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: CockpitContext,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://placeholder");
  const path = decodeURIComponent(url.pathname);

  const api = cockpitApi(path, url.searchParams, ctx);
  if (api) {
    res.statusCode = api.status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    // The views re-fetch on every tab switch and read live files; a cached
    // board is worse than a slow one.
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(api.body));
    return;
  }

  // Same proxy the report's side-by-side tab uses — one implementation of
  // "strip X-Frame-Options and CSP", not two.
  if (path === "/proxy") {
    const target = url.searchParams.get("url");
    if (!target) {
      res.statusCode = 400;
      res.end("missing ?url=");
      return;
    }
    return proxyRequest(req, res, target, {
      forceMobile: url.searchParams.get("viewport") === "mobile",
    });
  }

  if (path === "/" || path === "/index.html") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(COCKPIT_HTML);
    return;
  }

  res.statusCode = 404;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: `no route ${path}` }));
}

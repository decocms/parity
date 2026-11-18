import { existsSync, readFileSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".zip": "application/zip",
  ".har": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
};

/**
 * Headers stripped from proxied responses so iframes can render arbitrary sites.
 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "content-encoding", // body is already decoded by fetch()
  "content-length", // recomputed by Node
  "transfer-encoding",
  "strict-transport-security",
  "frame-options",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  // Drop client-injected origin/referer so target site doesn't see localhost
  "referer",
  "origin",
]);

/** What `scrollTo` pages reported, newest last. Module-level: one process
 *  drives one Simulator at a time (`parity ios` holds a lock). */
export const scrollBeacons: Array<{ ok: boolean; selector: string; rect: string | null }> = [];

export interface ServerHandle {
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startProxyServer(
  runDir: string,
  opts: { port?: number; host?: string } = {},
): Promise<ServerHandle> {
  const absRunDir = resolve(runDir);
  if (!existsSync(absRunDir)) {
    throw new Error(`Run directory not found: ${runDir}`);
  }

  const server = createServer((req, res) => {
    handleRequest(req, res, absRunDir).catch((err) => {
      try {
        res.statusCode = 500;
        res.end(`internal error: ${(err as Error).message}`);
      } catch {
        /* response already sent */
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo | string | null;
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const host = opts.host ?? "127.0.0.1";
  return {
    port,
    url: `http://${host}:${port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        // Drop keep-alive / in-flight connections immediately so close() resolves
        // instead of waiting for browsers to release their iframe sockets.
        try {
          server.closeAllConnections?.();
          server.closeIdleConnections?.();
        } catch {
          /* older node */
        }
        server.close(() => resolve());
        // Safety net: if close() doesn't resolve within 1s, force exit anyway
        setTimeout(() => resolve(), 1000);
      }),
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runDir: string,
): Promise<void> {
  const reqUrl = new URL(req.url ?? "/", "http://placeholder");
  const path = decodeURIComponent(reqUrl.pathname);

  // Proxy endpoint: /proxy?url=<encoded>&viewport=mobile|desktop
  // The viewport hint forces a mobile UA outbound + injects a 375-wide
  // viewport meta tag so the cand iframe renders in the correct breakpoint
  // even when the prod and cand origins differ. Issue #70.
  if (path === "/proxy") {
    const target = reqUrl.searchParams.get("url");
    if (!target) {
      res.statusCode = 400;
      res.end("missing ?url=");
      return;
    }
    const viewport = reqUrl.searchParams.get("viewport");
    const forceMobile = viewport === "mobile";
    return proxyRequest(req, res, target, {
      forceMobile,
      scrollTo: reqUrl.searchParams.get("scrollTo") ?? undefined,
    });
  }

  // The scrollTo shim reports whether it found its element — a tool that can
  // only take screenshots (the iOS Simulator) must not compare two page
  // bottoms as if they were the component.
  if (path === "/__parity/scrolled") {
    scrollBeacons.push({
      ok: reqUrl.searchParams.get("ok") === "1",
      selector: reqUrl.searchParams.get("sel") ?? "",
      rect: reqUrl.searchParams.get("rect"),
    });
    res.statusCode = 204;
    res.end();
    return;
  }

  // Health
  if (path === "/__parity/health") {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Root → report.html
  if (path === "/" || path === "/index.html") {
    return serveStatic(res, runDir, "/report.html");
  }

  // Static file under the run directory
  return serveStatic(res, runDir, path);
}

function serveStatic(res: ServerResponse, runDir: string, path: string): void {
  // Prevent path traversal: resolved path must stay within runDir
  const safePath = normalize(path).replace(/^[/\\]+/, "");
  const filePath = resolve(runDir, safePath);
  if (!filePath.startsWith(runDir + sep) && filePath !== runDir) {
    res.statusCode = 403;
    res.end("forbidden");
    return;
  }
  if (!existsSync(filePath)) {
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  const st = statSync(filePath);
  if (st.isDirectory()) {
    res.statusCode = 403;
    res.end("directory listing forbidden");
    return;
  }
  const ext = extname(filePath).toLowerCase();
  res.statusCode = 200;
  res.setHeader("content-type", MIME[ext] ?? "application/octet-stream");
  res.setHeader("cache-control", "no-store");
  res.end(readFileSync(filePath));
}

/**
 * Exported so the cockpit can reuse the one place that knows how to strip
 * `X-Frame-Options`/CSP and rewrite a mobile UA. Two implementations of that
 * would diverge, and the symptom is an iframe that renders on one screen and
 * not the other.
 */
export async function proxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  targetUrl: string,
  opts: {
    forceMobile?: boolean;
    scrollTo?: string;
    /** Refuse targets (and redirect destinations) whose host fails this. The local cockpit
     *  proxies anything; a server on a LAN port must not (SSRF into the network behind it). */
    allowHost?: (host: string) => boolean;
    /** Path prefix of the route this is served under (`/m/<id>`): the page's shim sends its calls back through it. */
    proxyBase?: string;
  } = {},
): Promise<void> {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    res.statusCode = 400;
    res.end("invalid url");
    return;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    res.statusCode = 400;
    res.end("unsupported protocol");
    return;
  }

  if (opts.allowHost && !opts.allowHost(target.host)) {
    res.statusCode = 403;
    res.end("host not allowed");
    return;
  }

  // Previews listen on 127.0.0.1 only; Node resolves `localhost` to ::1 first and the fetch fails.
  if (target.hostname === "localhost") target.hostname = "127.0.0.1";

  // Build outbound headers from incoming, minus hop-by-hop and origin/referer
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue;
    if (STRIPPED_REQUEST_HEADERS.has(k.toLowerCase())) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  // Force a realistic UA so sites don't return bare error pages. When the
  // caller asked for `viewport=mobile`, send a mobile UA + the client-hint
  // header that signals mobile — most sites branch on this for SSR.
  if (opts.forceMobile) {
    headers["user-agent"] =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    headers["sec-ch-ua-mobile"] = "?1";
    headers["sec-ch-ua-platform"] = '"iOS"';
  } else {
    headers["user-agent"] =
      headers["user-agent"] ??
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
  }
  headers.host = target.host;

  // Bodies are forwarded: the origin shim routes the page's own API calls
  // (GraphQL, session, cart — mostly POST) through here.
  const method = req.method ?? "GET";
  let reqBody: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const buf = Buffer.concat(chunks);
    reqBody = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  }

  let upstream: Response;
  try {
    upstream = await fetch(target.toString(), {
      method,
      headers,
      body: reqBody,
      redirect: "follow",
    });
  } catch (err) {
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    const refused = /ECONNREFUSED|fetch failed/i.test(
      `${(err as Error).message} ${(err as { cause?: { code?: string } }).cause?.code ?? ""}`,
    );
    res.end(
      refused && target.hostname === "127.0.0.1"
        ? "Este preview não está rodando agora (a porta não responde). Escolha outro em “Ver site” ou atualize."
        : `upstream fetch failed: ${(err as Error).message}`,
    );
    return;
  }

  // A redirect can leave the allowed hosts; the fetch already happened, but its body must not be relayed.
  if (opts.allowHost) {
    let landed = target.host;
    try {
      landed = new URL(upstream.url).host;
    } catch {
      /* keep the requested host */
    }
    if (!opts.allowHost(landed)) {
      res.statusCode = 403;
      res.end("redirected to a host that is not allowed");
      return;
    }
  }

  // Copy response status + headers minus the ones that block iframes
  res.statusCode = upstream.status;
  upstream.headers.forEach((value, key) => {
    const lk = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lk)) return;
    if (lk === "set-cookie") return; // avoid leaking cookies through proxy
    try {
      res.setHeader(key, value);
    } catch {
      /* invalid header name from upstream, skip */
    }
  });
  res.setHeader("cache-control", "no-store");

  // If HTML, inject base tag so relative URLs resolve to the target origin
  // (not our proxy). When forceMobile is set, also inject (or override) the
  // viewport meta so the layout actually renders at the mobile breakpoint.
  // Issue #70.
  const contentType = upstream.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    const buf = await upstream.text();
    const baseTag = `<base href="${escapeAttr(target.toString())}">${originShim(target, opts.proxyBase ?? "")}${
      opts.scrollTo ? scrollToShim(opts.scrollTo) : ""
    }`;
    let html = buf;
    if (opts.forceMobile) {
      const viewportMeta = `<meta name="viewport" content="width=375, initial-scale=1">`;
      // Strip any existing viewport meta so ours wins; then inject our own.
      html = html.replace(/<meta\s+[^>]*name=["']viewport["'][^>]*>/gi, "");
      html = html.includes("<head>")
        ? html.replace("<head>", `<head>${viewportMeta}`)
        : html.includes("<html")
          ? html.replace(/<html([^>]*)>/i, `<html$1><head>${viewportMeta}</head>`)
          : `${viewportMeta}${html}`;
    }
    const out = html.includes("<head>")
      ? html.replace("<head>", `<head>${baseTag}`)
      : html.includes("<html")
        ? html.replace(/<html([^>]*)>/i, `<html$1><head>${baseTag}</head>`)
        : `${baseTag}${html}`;
    res.end(out);
    return;
  }

  // Binary / non-html: stream as-is
  const body = upstream.body;
  if (!body) {
    res.end();
    return;
  }
  try {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
  } catch {
    /* tolerated */
  }
  res.end();
}

/**
 * `<base>` fixes relative URLs in markup, not the page's idea of where it
 * lives. A client runtime that builds URLs from its canonical origin (VTEX IO's
 * render-runtime does) calls `history.replaceState("https://prod/…")`, which
 * throws a SecurityError in a document served from 127.0.0.1 — and that throw
 * unmounts the whole app: the SSR paint flashes, then the frame goes white.
 * Dropping the URL keeps the state push harmless; the frame's address bar is
 * never shown anyway. The site's calls to its own origin — relative ones
 * resolve against `<base>`, others are built from `location.origin` — are sent
 * back through this proxy: straight to the real origin they fail CORS, and a
 * Next.js router answers a failed `/_next/data` fetch with a hard navigation
 * to the real site, dropping the frame out of the proxy.
 * A clicked link re-enters the proxy (keeping `viewport`) rather than loading
 * the real site in the frame, which would be cross-origin again — and the
 * cockpit's synced scroll/annotate would go dead on that pane without a word.
 * Client-side router navigations are untouched; they stay in this document.
 *
 * First, though, the frame's own URL is rewritten from `/proxy?url=…` to the
 * target's path. Left alone, a client router compares `location` with the
 * route it was rendered for, sees `/proxy`, and hard-navigates to it — resolved
 * against `<base>`, i.e. the real site, which bounces a FastStore preview to its
 * password page. Same origin, so the browser allows it; the cost is that a
 * reload of the frame lands on the cockpit, which re-sets `src` anyway.
 */
function originShim(target: URL, proxyBase = ""): string {
  const o = JSON.stringify(target.origin);
  const pb = proxyBase.replace(/[^\w/-]/g, "");
  const here = JSON.stringify(target.pathname + target.search + target.hash);
  return `<script>(function(){var O=${o},L=location.origin,V=new URLSearchParams(location.search).get("viewport");
try{history.replaceState(history.state,"",L+${here})}catch(e){}function x(u){try{return new URL(u,document.baseURI).origin!==L}catch(e){return false}}
["pushState","replaceState"].forEach(function(k){var f=history[k];history[k]=function(s,t,u){return u!=null&&x(u)?f.call(this,s,t):f.apply(this,arguments)}});
function r(u){try{if(/^(data|blob):/.test(u))return u;var p=new URL(u,document.baseURI);if(p.origin===L&&p.pathname!=="${pb}/proxy")p=new URL(p.pathname+p.search,O);return p.origin===O?L+"${pb}/proxy?url="+encodeURIComponent(p.href):u}catch(e){return u}}
var F=window.fetch;if(F)window.fetch=function(i,n){return F.call(this,typeof i==="string"||i instanceof URL?r(String(i)):i,n)};
var X=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=r(String(u));return X.apply(this,arguments)};
document.addEventListener("click",function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey)return;var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a||a.target==="_blank")return;var h=a.href;if(!/^https?:/.test(h)||h.split("#")[0]===document.baseURI.split("#")[0])return;e.preventDefault();location.href="${pb}/proxy?url="+encodeURIComponent(h)+(V?"&viewport="+V:"")})})()</script>`;
}

/**
 * `scrollTo=<selector>`: once loaded, walk the page down (lazy sections — a
 * VTEX footer — do not exist until scrolled to), then centre and outline the
 * element. For tools that can load a URL but cannot script the page, like the
 * iOS Simulator's Safari driven by `parity ios`. Gives up after 15s.
 */
function scrollToShim(selector: string): string {
  const sel = JSON.stringify(selector).replace(/</g, "\\u003c");
  return `<script>addEventListener("load",function(){var S=${sel},t0=Date.now(),y=0;function f(){var e=null;try{e=document.querySelector(S)}catch(x){return}function b(ok,r){try{navigator.sendBeacon(location.origin+"/__parity/scrolled?ok="+ok+"&sel="+encodeURIComponent(S)+(r?"&rect="+[r.left,r.top,r.width,r.height,devicePixelRatio].map(Math.round).join(","):""))}catch(x){}}if(e){var r=e.getBoundingClientRect();scrollTo(0,scrollY+r.top-Math.max(0,(innerHeight-r.height)/2));e.style.outline="3px solid #A595FF";e.style.outlineOffset="-2px";setTimeout(function(){b(1,e.getBoundingClientRect())},300);return}if(Date.now()-t0>15000){scrollTo(0,0);b(0);return}y+=innerHeight*0.8;scrollTo(0,y);setTimeout(f,250)}setTimeout(f,500)})</script>`;
}

function escapeAttr(s: string): string {
  return s.replace(/"/g, "&quot;").replace(/&/g, "&amp;");
}

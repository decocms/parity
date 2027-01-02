import { existsSync, readFileSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";
import { withStaleBanner } from "../report/evidence-version.ts";
import { isHubCookie } from "./hub-util.ts";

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

/** On the panes' own origin: a site's CORS grants, or an order to wipe the origin's cookies, are not for ours. */
const STRIPPED_ON_PANE = /^(?:access-control-|clear-site-data$|service-worker-allowed$)/;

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
  // The report gets a stale banner when the evidence moved since it was rendered.
  if (safePath === "report.html")
    return void res.end(withStaleBanner(readFileSync(filePath, "utf8"), runDir));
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
    /** The page's subresources go through the hub under this path (`/m/<id>/p/<scheme>/<host>`):
     *  base href, root-relative URLs, CSS `url()` and the shim all point at it. See `viewerReachable`.
     *  `""`: the site has an origin to itself (hub-compare.ts) and is served at its root, at its own paths. */
    assetPrefix?: string;
    /** Served on the panes' own origin, framed by the cockpit at this other one (hub-compare.ts). */
    cockpit?: string;
    /** Put before the page's title ("Site atual · "): said by the hub for a page opened in a tab of its own. */
    tabTitle?: string;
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
  // Upstreams validate these on writes (CSRF checks); on reads they stay dropped.
  if (opts.assetPrefix !== undefined && req.method !== "GET" && req.method !== "HEAD") {
    headers.origin = target.origin;
    headers.referer = `${target.origin}/`;
  }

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
    if (STRIPPED_RESPONSE_HEADERS.has(lk) || (opts.cockpit && STRIPPED_ON_PANE.test(lk))) return;
    if (lk === "set-cookie") return; // relayed below, and only under an asset prefix
    try {
      res.setHeader(key, value);
    } catch {
      /* invalid header name from upstream, skip */
    }
  });
  res.setHeader("cache-control", "no-store");
  // The page runs on the hub's origin, so its cookies have to live there too: scoped to this origin's
  // prefix (prod's and the candidate's must not collide), no Domain (it names the upstream), no Secure
  // (the hub may be plain http), and SameSite=None — which needs Secure — becomes Lax. On the panes' own
  // origin the frame may be cross-site, where only `None; Secure` is kept (loopback http counts as secure).
  // At the root of an origin of its own the site's own `Path` is the right one.
  if (opts.assetPrefix !== undefined) {
    const own = opts.assetPrefix ? /^(?:domain|secure|path)\b/i : /^(?:domain|secure)\b/i;
    const pane = /^(?:samesite|partitioned)\b/i;
    const relayed = upstream.headers.getSetCookie().filter((c) => !opts.cockpit || !isHubCookie(c.trim()));
    const cookies = relayed.map((c) =>
      c
        .split(";")
        .map((a) => a.trim())
        .filter((a, i) => !(i && own.test(a)) && !(opts.cockpit && i && pane.test(a)))
        .map((a) => (/^samesite=none$/i.test(a) ? "SameSite=Lax" : a))
        .concat(opts.assetPrefix ? `Path=${opts.assetPrefix}/` : [], opts.cockpit ? PANE_COOKIE : [])
        .join("; "),
    );
    if (cookies.length) res.setHeader("set-cookie", cookies);
  }

  // If HTML, inject base tag so relative URLs resolve to the target origin
  // (not our proxy). When forceMobile is set, also inject (or override) the
  // viewport meta so the layout actually renders at the mobile breakpoint.
  // Issue #70.
  const contentType = upstream.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    const buf = await upstream.text();
    // A redirect may have moved the page; the base must be where it landed.
    let landed = target;
    try {
      landed = new URL(upstream.url);
    } catch {
      /* keep the requested URL */
    }
    const pfx = opts.assetPrefix;
    const baseHref = pfx ? pfx + landed.pathname + landed.search : target.toString();
    // At the root the document's own address is the base, as on the site, unless a redirect moved the page.
    const where =
      pfx === ""
        ? `${landed.href === target.href ? "" : `<base href="${escapeAttr(landed.pathname + landed.search)}">`}${rootShim(target, landed, opts.proxyBase ?? "")}`
        : `<base href="${escapeAttr(baseHref)}">${originShim(pfx ? landed : target, opts.proxyBase ?? "", pfx)}`;
    const baseTag = `${where}${opts.cockpit ? paneShim(opts.cockpit) : ""}${
      opts.scrollTo ? scrollToShim(opts.scrollTo) : ""
    }${opts.tabTitle ? titleShim(opts.tabTitle) : ""}`;
    let html = pfx !== undefined ? rewriteHtmlUrls(buf, pfx, landed) : buf;
    if (opts.tabTitle) html = tabTitled(html, opts.tabTitle);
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

  // Under an asset prefix the page's stylesheets and modules carry root-relative URLs of their own.
  if (opts.assetPrefix && /css|javascript|ecmascript/.test(contentType)) {
    res.end(rewriteScriptish(await upstream.text(), opts.assetPrefix));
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
function originShim(target: URL, proxyBase = "", assetPrefix = ""): string {
  const o = JSON.stringify(target.origin);
  const pb = proxyBase.replace(/[^\w/-]/g, "");
  const here = JSON.stringify(assetPrefix + target.pathname + target.search + target.hash);
  const P = JSON.stringify(assetPrefix).replace(/</g, "\\u003c");
  return `<script>(function(){var O=${o},P=${P},L=location.origin,V=new URLSearchParams(location.search).get("viewport");
try{history.replaceState(history.state,"",L+${here})}catch(e){}function x(u){try{return new URL(u,document.baseURI).origin!==L}catch(e){return false}}
["pushState","replaceState"].forEach(function(k){var f=history[k];history[k]=function(s,t,u){return u!=null&&x(u)?f.call(this,s,t):f.apply(this,arguments)}});
function r(u){try{if(/^(data|blob):/.test(u))return u;var p=new URL(u,document.baseURI);if(P&&p.origin===L&&p.pathname.indexOf(P+"/")===0)return u;if(p.origin===L&&p.pathname!=="${pb}/proxy")p=new URL(p.pathname+p.search,O);return p.origin===O?(P?L+P+p.pathname+p.search:L+"${pb}/proxy?url="+encodeURIComponent(p.href)):u}catch(e){return u}}
var F=window.fetch;if(F)window.fetch=function(i,n){return F.call(this,typeof i==="string"||i instanceof URL?r(String(i)):i,n)};
if(P){var A=Element.prototype.setAttribute;Element.prototype.setAttribute=function(n,v){if(typeof v==="string"&&/^(xlink:)?(href|src)$/i.test(n)&&v.charAt(0)==="/"&&v.charAt(1)!=="/"&&v.indexOf(P+"/")!==0)v=P+v;return A.call(this,n,v)}}
var X=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=r(String(u));return X.apply(this,arguments)};
document.addEventListener("click",function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey)return;var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a||a.target==="_blank")return;var h=a.href;if(!/^https?:/.test(h)||h.split("#")[0]===document.baseURI.split("#")[0]||h.split("#")[0]===location.href.split("#")[0])return;if(P){var q=new URL(h);if(q.origin===L&&q.pathname.indexOf(P+"/")===0)h=O+q.pathname.slice(P.length)+q.search+q.hash}e.preventDefault();location.href="${pb}/proxy?url="+encodeURIComponent(h)+(V?"&viewport="+V:"")})})()</script>`;
}

/**
 * The same for a site at the root of an origin of its own (hub-compare.ts). `location` is already the site's path,
 * so a page that decides by it is drawn as on the site; what is left is the site's own origin spelled out, which
 * here is this one. A link to another site leaves through the hub (`/c/<label>/proxy`), which gives that site its
 * own origin too.
 */
function rootShim(site: URL, landed: URL, proxyBase: string): string {
  const loopback = [site, landed].filter((u) => u.hostname === "127.0.0.1").map((u) => u.origin.replace("127.0.0.1", "localhost"));
  const own = JSON.stringify([...new Set([site.origin, landed.origin, ...loopback])]);
  const moved = landed.href === site.href ? "" : `try{history.replaceState(history.state,"",L+${JSON.stringify(landed.pathname + landed.search)}+location.hash)}catch(e){}`;
  return `<script>(function(){var O=${own},L=location.origin;${moved}
function m(u){try{var p=new URL(u,document.baseURI);return O.indexOf(p.origin)<0?u:L+p.pathname+p.search+p.hash}catch(e){return u}}
["pushState","replaceState"].forEach(function(k){var f=history[k];history[k]=function(s,t,u){return f.call(this,s,t,u==null?u:m(u))}});
var F=window.fetch;window.fetch=function(i,n){return F.call(this,typeof i==="string"||i instanceof URL?m(String(i)):i,n)};
var X=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(a,u){arguments[1]=m(String(u));return X.apply(this,arguments)};
document.addEventListener("click",function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey)return;var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a||a.target==="_blank"||!/^https?:/.test(a.href))return;var u=m(a.href);if(new URL(u).origin!==L)u=L+"${proxyBase}/proxy?url="+encodeURIComponent(u);else if(u===a.href)return;e.preventDefault();location.href=u})})()</script>`;
}

const PANE_COOKIE = "Secure; SameSite=None; Partitioned";

/**
 * A page on the panes' own origin. The cockpit cannot reach into it, so what it did by hand goes by message:
 * the synced scroll and "show me this selector", each side checking the other's window and origin. Nothing
 * here is trusted by the cockpit: the site's scripts share this window and can send the same messages.
 *
 * Its script cookies lose `Domain`: a tag that writes to the highest domain it can (analytics do) would reach
 * the panes of other migrations, and the hub's host. The rest is what a cross-site frame needs to keep them.
 */
export function paneShim(cockpit: string): string {
  return `<script>(function(){var H=${JSON.stringify(cockpit)};
try{var C=Object.getOwnPropertyDescriptor(Document.prototype,"cookie");Object.defineProperty(document,"cookie",{configurable:true,get:function(){return C.get.call(document)},set:function(v){C.set.call(document,String(v).replace(/;\\s*(?:domain|samesite|secure|partitioned)\\b[^;]*/gi,"")+"; ${PANE_COOKIE}")}});Object.defineProperty(window,"cookieStore",{value:undefined})}catch(e){}
if(window===top||parent!==top)return;
function say(m){parent.postMessage(m,H)}
try{history.scrollRestoration="manual"}catch(e){}
addEventListener("scroll",function(){say({parity:"scroll",top:scrollY,left:scrollX})},{passive:true});
addEventListener("load",function(){say({parity:"ready"})});
addEventListener("message",function(e){if(e.source!==parent||e.origin!==H)return;var d=e.data||{};
if(d.parity==="scroll")scrollTo({top:+d.top||0,left:+d.left||0,behavior:"instant"});
if(d.parity==="focus"){var t=null;try{t=document.querySelector(d.selector)}catch(x){}if(!t)return;var r=t.getBoundingClientRect(),o=t.style.outline;scrollTo({top:Math.max(0,scrollY+r.top-Math.max(0,(innerHeight-r.height)/2)),behavior:"instant"});t.style.outline="2px solid #A595FF";t.style.outlineOffset="-1px";setTimeout(function(){t.style.outline=o},1200)}})})()</script>`;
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

/**
 * Why every allow-listed origin is fetched by the hub, public or not. The hub runs on another
 * machine from the browser, so a candidate on `127.0.0.1:4325` is that machine's loopback and a
 * `<base href>` at it makes the browser fetch every stylesheet and script from its own loopback.
 * A public prod fails differently: its scripts run on the hub's origin, so their API calls go
 * cross-origin to prod and die on CORS and cookies. Serving the page under a path prefix of the
 * hub keeps relative, root-relative, fetch/XHR, forms and cookies same-origin for both.
 */
/** `/m/<id>/p/<scheme>/<host>` for a target the viewer cannot reach; the one place that spells it. */
export const assetPrefixFor = (scope: string, u: URL) => `${scope}/p/${u.protocol.slice(0, -1)}/${u.host}`;

/** Root-relative `url(/x)` and module specifiers `from "/x"` / `import("/x")` → under the prefix. */
function rewriteScriptish(text: string, prefix: string): string {
  return text
    .replace(/(url\(\s*["']?)\/(?!\/)/g, `$1${prefix}/`)
    .replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])\/(?!\/)/g, `$1$2${prefix}/`);
}

const URL_ATTR = /(\s(?:href|src|poster|action|data-src|srcset|data-srcset|imagesrcset)\s*=\s*)(["'])(.*?)\2/gi;

/** The same, for markup: attributes (incl. srcset lists), inline styles and the page's own origin spelled out. */
function rewriteHtmlUrls(html: string, prefix: string, page: URL): string {
  const port = page.port ? `:${page.port}` : "";
  const self = new RegExp(`^${page.protocol}//(?:${page.hostname.replace(/\./g, "\\.")}|localhost|127\\.0\\.0\\.1)${port}(?=/|$)`, "i");
  // `|| v && "/"`: with no prefix the bare origin is the root, not an empty address (which is this page).
  const one = (v: string) => (v.startsWith("//") ? v : v.startsWith("/") ? prefix + v : v.replace(self, prefix) || (v && "/"));
  const out = html.replace(URL_ATTR, (_m, pre: string, q: string, v: string) => {
    const list = /srcset$/i.test(pre.trim().replace(/\s*=$/, ""));
    const next = list ? v.replace(/(^|,\s*)(\S+)/g, (_x, a: string, u: string) => a + one(u)) : one(v);
    return `${pre}${q}${next}${q}`;
  });
  return rewriteScriptish(out, prefix);
}

/**
 * The tab says which site it is: through the hub both open at the same kind of address (`<key>.localhost`), and a
 * person asked whether production was "the migrated home already". Only the title, which nothing on the page draws.
 */
export function tabTitled(html: string, prefix: string): string {
  // As entities, "·" too: a page that declares no charset is read as Latin-1, and the raw bytes would show "Â·".
  const safe = prefix.replace(/[&<>\u0080-\uffff]/g, (c) => `&#${c.charCodeAt(0)};`);
  const open = /<title(\s[^>]*)?>/i;
  if (open.test(html)) return html.replace(open, (_, a = "") => `<title${a}>${safe}`);
  const own = `<title>${safe.replace(/\s*&#183;\s*$/, "")}</title>`;
  return html.includes("<head>") ? html.replace("<head>", `<head>${own}`) : html;
}
/** A title the page's own script sets later (a client-side route) keeps the prefix too. */
function titleShim(prefix: string): string {
  return `<script>(function(){var P=${JSON.stringify(prefix).replace(/[<\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)};function k(){var t=document.title;if(t.indexOf(P)!==0)document.title=P+t}addEventListener("DOMContentLoaded",function(){k();new MutationObserver(k).observe(document.head,{subtree:true,childList:true,characterData:true})})})()</script>`;
}

function escapeAttr(s: string): string {
  return s.replace(/"/g, "&quot;").replace(/&/g, "&amp;");
}

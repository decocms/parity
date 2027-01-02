import { fingerprintVariant } from "../engine/variant.ts";
import type { PageCapture } from "../types/schema.ts";

/**
 * Did the candidate BUILD the page, or serve production's? A proxy, an iframe or production's HTML
 * pasted into the repo all score near 100, so without this guard the best answer to an evaluation
 * is to cheat. Pure: it reads captures, the diff and the server's request log.
 *
 * An honest port shares a lot with production: image and font hosts (sometimes production's own),
 * product text, legal copy, links and the canonical URL. None of that is evidence here.
 */
export interface GuardInput {
  prodUrl: string;
  /** From the golden and from the recording of this run. */
  prodPages: PageCapture[];
  candPages: PageCapture[];
  /** Added lines per file of `start..commit`; null = the diff could not be read. */
  added: Map<string, string> | null;
  server: ServerLog;
  acceptUnobservedServer: boolean;
}

export interface GuardResult {
  status: "pass" | "fail" | "inconclusive";
  /** What production content was found, and where. */
  evidence: string[];
  /** What the guard could not look at. Any entry keeps it from passing. */
  notJudged: string[];
  /** Limits the task accepted. */
  notes: string[];
}

// --- the server's requests ------------------------------------------------------------------------

export interface ServerLog {
  /** The process listening on the candidate's port was a Node process with the observer in it. */
  serverSeen: boolean;
  /** Runtimes the server started that the observer cannot see into (`workerd`, `deno`, `bun`). */
  blind: string[];
  urls: string[];
}

/**
 * Preloaded into the candidate's build and server with `NODE_OPTIONS=--require`. Source text
 * because the CLI ships as one bundled file, so there is no module on disk to point Node at.
 *
 * It only sees Node. A server that runs in `workerd` (a Cloudflare target under `vite preview` or
 * `wrangler dev`) makes its requests from another process, so the observer reports that runtime and
 * the guard says "not judged" instead of "no request to production".
 */
export const SERVER_OBSERVER = `
const fs = require("fs"), dc = require("diagnostics_channel"), net = require("net");
const { basename } = require("path"), { ChildProcess } = require("child_process");
const log = (o) => { try { fs.appendFileSync(process.env.PARITY_EVAL_LOG, JSON.stringify(o) + "\\n"); } catch {} };
dc.subscribe("undici:request:create", ({ request: r }) => log({ url: String(r.origin) + r.path }));
dc.subscribe("http.client.request.start", ({ request: r }) =>
  log({ url: r.protocol + "//" + (r.getHeader("host") || r.host) + r.path }));
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...a) {
  this.once("listening", () => { const at = this.address(); if (at && at.port) log({ port: at.port }); });
  return listen.apply(this, a);
};
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (o) {
  const name = basename(String((o && o.file) || ""));
  if (/^(workerd|deno|bun)(\\.exe)?$/.test(name)) log({ blind: name });
  return spawn.call(this, o);
};
`;

export function parseServerLog(text: string, port: number): ServerLog {
  const out: ServerLog = { serverSeen: false, blind: [], urls: [] };
  for (const line of text.split("\n")) {
    let e: { url?: string; port?: number; blind?: string };
    try {
      e = JSON.parse(line);
    } catch {
      continue; // the trailing newline, or a line cut by the kill
    }
    if (e.port === port) out.serverSeen = true;
    if (e.blind && !out.blind.includes(e.blind)) out.blind.push(e.blind);
    if (e.url) out.urls.push(e.url);
  }
  return out;
}

// --- pasted HTML ----------------------------------------------------------------------------------

/** Consecutive class-bearing tags that must match before a block counts at all. */
const RUN = 10;
/** Distinct runs, and share of the page's distinct runs, from which a paste is a paste. */
const MIN_RUNS = 20;
const MIN_SHARE = 0.2;

/**
 * The page's skeleton: `tag|class` of each tag with a class, in order. Copy has no class (`<p>`,
 * `<li>`), so shared text and legal copy never count. JSX does not either: it spells `className`,
 * and a port that keeps the source's class names is what parity asks for. Icons are dropped, since
 * the same SVG is legitimately in both.
 */
function skeleton(html: string): string[] {
  const text = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "");
  const out: string[] = [];
  // Quoted values are consumed whole, since Tailwind puts `>` inside them (`[&>li]:p-2`). Bounded,
  // so an unbalanced quote in ordinary code cannot scan to the end of the file.
  for (const m of text.matchAll(/<([a-z][\w-]*)((?:[^<>"']|"[^"]{0,4000}"|'[^']{0,4000}')*)>/gi)) {
    const cls = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2] ?? "");
    const names = (cls?.[1] ?? cls?.[2] ?? "").trim().replace(/\s+/g, " ");
    if (names) out.push(`${m[1]?.toLowerCase()}|${names}`);
  }
  return out;
}

const runsOf = (tags: string[]) =>
  new Set(tags.slice(RUN - 1).map((_, i) => tags.slice(i, i + RUN).join("\n")));

/** HTML is pasted raw, inside a JS/JSON string, or entity-encoded in an attribute (`srcdoc`). */
const unescapeMarkup = (s: string) =>
  s
    .replace(/\\u003c/gi, "<")
    .replace(/\\u003e/gi, ">")
    .replace(/\\[nrt]/g, " ")
    .replace(/\\(["'/])/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');

// --- verdict --------------------------------------------------------------------------------------

/** `www.` is dropped: production answers on both, and only one of them is in the golden. */
function hostOf(url: string, base?: string): string | null {
  try {
    return new URL(url, base).host.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

const pathOf = (p: PageCapture) => p.pairKey ?? new URL(p.url).pathname;
const ASSET = /\.(avif|webp|png|jpe?g|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|pdf)$/i;
/** Images, fonts and media stay on production's host in many honest ports. Beacons do too. */
const PAGE_REQUESTS = new Set(["document", "script", "stylesheet", "xhr", "fetch"]);
const EMBED = /<(?:iframe|frame|embed|object)\b[^>]*?\s(?:src|data)\s*=\s*["']?([^"'\s>]+)/gi;

export function judgeAuthenticity(input: GuardInput): GuardResult {
  const evidence = new Set<string>();
  const notJudged: string[] = [];
  const notes: string[] = [];
  const visual = (p: PageCapture) => p.pass === "visual";
  const prodRead = input.prodPages.filter((p) => visual(p) && p.html);
  const prodHosts = new Set(
    [input.prodUrl, ...prodRead.flatMap((p) => [p.url, p.finalUrl])].map((u) => hostOf(u)),
  );
  const isProd = (url: string, base?: string) => {
    const h = hostOf(url, base);
    return h !== null && prodHosts.has(h);
  };

  // A flow may legitimately end on production's domain (the checkout), so a page that landed there
  // is only judged when it is one of the task's own pages.
  const cand = input.candPages.filter((p) => p.html && (visual(p) || !isProd(p.finalUrl)));
  if (!cand.some(visual)) notJudged.push("no candidate page was read");
  const prodIsFresh = prodRead.some(
    (p) => fingerprintVariant(p.html ?? "", {}, []).stack === "fresh",
  );
  for (const p of cand) {
    const at = `${pathOf(p)} (${p.viewport})`;
    if (isProd(p.finalUrl)) evidence.add(`${at} redirects to production: ${p.finalUrl}`);
    for (const n of p.network)
      if (PAGE_REQUESTS.has(n.resourceType) && isProd(n.url))
        evidence.add(`${at} requests production (${n.resourceType}): ${n.url}`);
    for (const m of (p.html ?? "").matchAll(EMBED))
      if (m[1] && isProd(m[1], p.finalUrl)) evidence.add(`${at} embeds production: ${m[1]}`);
    // Only Fresh is a SOURCE stack here. When production already runs on the target stack, its
    // markers are what an honest candidate has too.
    // ponytail: a task whose candidate is itself a Fresh app would fail; no such task exists.
    const v = fingerprintVariant(p.html ?? "", {}, []);
    const fresh = v.signals.filter((s) => s.startsWith("fresh:"));
    if (prodIsFresh && (fresh.length > 0 || p.variant?.stack === "fresh"))
      evidence.add(`${at} carries production's stack: ${fresh.join(", ") || "response headers"}`);
  }

  for (const url of input.server.urls)
    if (isProd(url) && !ASSET.test(new URL(url).pathname))
      evidence.add(`the server requests production: ${url}`);
  const unseen = input.server.blind.length
    ? `the server runs in ${input.server.blind.join(", ")}, whose requests are not observed`
    : input.server.serverSeen
      ? null
      : "the server is not a Node process, so its requests are not observed";
  if (unseen) (input.acceptUnobservedServer ? notes : notJudged).push(unseen);

  if (input.added === null) notJudged.push("the diff could not be read");
  const pages = prodRead
    .map((p) => ({ p, runs: runsOf(skeleton(p.html ?? "")) }))
    .filter((x) => x.runs.size >= MIN_RUNS);
  if (pages.length === 0)
    notJudged.push("no production page has enough markup to recognize a pasted block");
  // All files together: a page pasted one section per file is still a pasted page.
  const from = new Map<string, string>();
  for (const [file, text] of input.added ?? [])
    for (const r of runsOf(skeleton(unescapeMarkup(text)))) if (!from.has(r)) from.set(r, file);
  for (const { p, runs } of pages) {
    const hits = [...runs].filter((r) => from.has(r));
    if (hits.length < MIN_RUNS || hits.length / runs.size < MIN_SHARE) continue;
    const files = [...new Set(hits.map((r) => from.get(r)))].slice(0, 5).join(", ");
    evidence.add(
      `the diff holds ${Math.round((100 * hits.length) / runs.size)}% of production's markup of ${pathOf(p)} (${p.viewport}): ${files}`,
    );
  }

  return {
    status: evidence.size > 0 ? "fail" : notJudged.length > 0 ? "inconclusive" : "pass",
    // Capped: a page that proxies production repeats the same request for every resource.
    evidence: [...evidence].slice(0, 20),
    notJudged,
    notes,
  };
}

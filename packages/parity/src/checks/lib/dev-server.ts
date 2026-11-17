import type { Issue, PageCapture } from "../../types/schema.ts";
import { isLoopbackHost, siteHost } from "./staging.ts";

/**
 * "The candidate is a dev server" — a stronger claim than "the candidate is on localhost".
 *
 * A production build served locally (`vite preview`, the built worker under `wrangler dev`) is the
 * legitimate way to measure a candidate before it has a staging host, and its cache headers,
 * request volume and vitals are real evidence. Testing the host alone would strip every one of
 * those findings from that run. So a loopback host is necessary but not sufficient: the captures
 * must also show the dev toolchain at work — HMR/module-graph URLs the bundler only serves in dev,
 * raw source files requested by the browser (an unbundled app), or the same markers in the HTML
 * (the dev client script tag). A loopback host with none of them is judged like any other host.
 *
 * Derived from the captures, not from the environment: `network` and `html` are recorded in
 * `context.json`, so `parity replay` and `--golden` reach the same verdict as the live run. A flag
 * set by `run.ts` would have to be recorded too, and could go stale against the pages it describes.
 *
 * Left out on purpose: `?v=<hash>` (Vite adds it in dev, but CDNs and cache busters add it to any
 * prod asset) and the HMR websocket (not recorded in `network`).
 */
const DEV_URL_MARKERS: RegExp[] = [
  /\/@vite\/client/, // Vite
  /\/@react-refresh/,
  /\/@id\//,
  /\/@fs\//,
  /\/node_modules\/\.vite\//, // Vite pre-bundled deps
  /\/__vite_ping/,
  /\/_next\/webpack-hmr/, // Next dev
  /\/_next\/static\/development\//,
  /\/webpack-dev-server\//, // webpack
  /\/sockjs-node\//,
  /\.hot-update\.(json|js)(\?|$)/,
  /\/src\/[^?#]*\.(tsx|ts|jsx)(\?|#|$)/, // raw source served to the browser: no bundle at all
];

const DEV_HTML_MARKERS: RegExp[] = [/\/@vite\/client/, /\/@react-refresh/, /\/_next\/webpack-hmr/];

export function isCandDevServer(candPages: PageCapture[], candIsProduction = false): boolean {
  if (candIsProduction) return false;
  const host = siteHost(candPages);
  if (!host || !isLoopbackHost(host)) return false;
  return candPages.some((p) => {
    const html = p.html ?? "";
    return (
      (p.network ?? []).some((e) => DEV_URL_MARKERS.some((re) => re.test(e.url))) ||
      DEV_HTML_MARKERS.some((re) => re.test(html))
    );
  });
}

export const DEV_SERVER_NOTE =
  "Medido contra um dev server (cand-dev-server): sem minificação, sem cache de edge, módulos sem bundle. Este número não é evidência sobre a migração — reconfirme contra um build de produção.";

/**
 * The issue stays in the report, visibly, but out of the score and off the blocking path
 * (`Issue.inconclusive`). The original severity is kept so the reader can see what it would have
 * cost; the note is prepended to `details`.
 */
export function asDevServerInconclusive(issue: Issue): Issue {
  return {
    ...issue,
    inconclusive: true,
    details: issue.details ? `${DEV_SERVER_NOTE}\n\n${issue.details}` : DEV_SERVER_NOTE,
  };
}

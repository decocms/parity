import { detectPlatform } from "../learned/platform.ts";
import { classifyLiveStack } from "../migrate/sources/classify.ts";

/**
 * `parity intake detect` — what the wizard can pre-fill from a URL. No new
 * heuristics: the stack verdict is `classifyLiveStack`, the commerce platform is
 * `detectPlatform`, and "already deco on TanStack" uses the same `$_TSR` marker
 * as `engine/variant.ts`. The two name probes (VTEX account, deco site) read
 * public asset hosts and are best effort: absent means "not visible", never "none".
 */
type DetectedPlatform =
  | "vtex-io"
  | "deco-fresh"
  | "deco-tanstack"
  | "faststore"
  | "shopify"
  | "other";

export interface Detection {
  prodUrl: string;
  platform: DetectedPlatform;
  /** Commerce backend, from `classifyLiveStack` (falls back to `detectPlatform`). */
  commerce: string;
  vtexAccount?: string;
  decoSite?: string;
  htmx: boolean;
  evidence: string[];
  /** Playbook path under skills/ — only for a frontend that has one. */
  suggestedSource?: string;
  /** Registered target id; absent when the site is already on one (nothing to migrate to). */
  suggestedTarget?: string;
  note?: string;
}

const SOURCE_PLAYBOOK: Partial<Record<DetectedPlatform, string>> = {
  "vtex-io": "skills/source-vtex-io/SKILL.md",
  "deco-fresh": "skills/source-deco-fresh/SKILL.md",
  faststore: "skills/source-faststore-v4/SKILL.md",
};

const first = (re: RegExp, text: string) => re.exec(text)?.[1]?.toLowerCase();

/** Pure: HTML + headers in, verdict out (the network part is `detectUrl`). */
export function detectFromPage(
  url: string,
  html: string,
  headers: Record<string, string> = {},
): Detection {
  const s = classifyLiveStack(html);
  const evidence = [...s.evidence];
  let platform: DetectedPlatform = "other";
  if (s.frontend === "vtex-io") platform = "vtex-io";
  else if (s.frontend === "faststore") platform = "faststore";
  else if (s.frontend === "deco-fresh") platform = "deco-fresh";
  else if (
    /\$_TSR/.test(html) &&
    (s.commerce !== "unknown" || /deco/i.test(html + JSON.stringify(headers)))
  ) {
    platform = "deco-tanstack";
    evidence.push("$_TSR");
  } else if (s.commerce === "shopify" || detectPlatform({ url, html, headers }) === "shopify")
    platform = "shopify";

  const vtexAccount =
    first(/\/\/([a-z0-9-]+)\.vtexassets\.com/i, html) ??
    first(/\/\/([a-z0-9-]+)\.vtexcommercestable\.com\.br/i, html) ??
    first(/\/\/([a-z0-9-]+)\.myvtex\.com/i, html) ??
    (headers["x-vtex-account"] || undefined);
  const decoSite =
    first(/\/\/([a-z0-9-]+)\.deco\.site\b/i, html) ??
    first(/assets\.decocache\.com\/([a-z0-9-]+)\//i, html) ??
    first(/deco-sites\/([a-z0-9-]+)\b/i, html);

  const out: Detection = {
    prodUrl: url,
    platform,
    commerce: s.commerce !== "unknown" ? s.commerce : detectPlatform({ url, html, headers }),
    htmx: s.htmx,
    evidence,
  };
  if (vtexAccount) out.vtexAccount = vtexAccount;
  if (decoSite && (platform === "deco-fresh" || platform === "deco-tanstack"))
    out.decoSite = decoSite;
  const playbook = SOURCE_PLAYBOOK[platform];
  if (playbook) out.suggestedSource = playbook;
  if (platform === "deco-tanstack")
    out.note = "Already on the target stack: nothing to migrate to.";
  else out.suggestedTarget = "tanstack-deco";
  return out;
}

export async function detectUrl(url: string, fetchFn: typeof fetch = fetch): Promise<Detection> {
  const res = await fetchFn(url, {
    redirect: "follow",
    headers: { "user-agent": "Mozilla/5.0 (compatible; parity-intake)" },
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });
  return detectFromPage(res.url || url, await res.text(), headers);
}

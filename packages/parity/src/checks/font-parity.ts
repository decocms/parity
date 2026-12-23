import * as cheerio from "cheerio";
import type { CheckResult, Issue, NetworkEntry, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";

/**
 * Font parity. A migration can declare the right family in CSS
 * (`--font-sans: 'Lato'`) but ship no `@font-face`/`@import`, so the browser
 * silently falls back to `system-ui`. Screenshots barely move (visual score
 * stayed 92 on portal-davinci) but the brand breaks. We can't read the computed
 * style here (captures don't store it), but the fallback has a reliable
 * fingerprint: prod loads custom font files and the candidate loads none.
 */
export function fontParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];

  const prodHome = pickHome(ctx.prodPages);
  const candHome = pickHome(ctx.candPages);
  if (!prodHome || !candHome) {
    return {
      name: "font-parity",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "Falta captura de home em um dos lados — comparação de fontes desabilitada",
      issues: [],
    };
  }

  const prodAll = fontFiles(prodHome);
  const candAll = fontFiles(candHome);
  // A font host either side's site loads from is the site's own (its asset CDN,
  // Google Fonts from its CSS). A host only one side touches and that isn't
  // same-site with that page is a widget: acme.com's prod domain runs a
  // third-party widget that pulls its own `0ecabae3741772cf-s.woff2`, which made
  // an identical deco site read as "cand loads fewer fonts (2 vs 4)".
  const sharedHosts = new Set(
    prodAll.map((f) => f.host).filter((h) => candAll.some((c) => c.host === h)),
  );
  const prodFonts = summarize(prodAll, prodHome, sharedHosts);
  const candFonts = summarize(candAll, candHome, sharedHosts);

  // prod pulls real web fonts, cand pulls none → silent fallback to system font.
  // Counted over every font file, third-party included: a prod whose own fonts
  // sit on a CDN we fail to recognise must not hide the fallback this exists for.
  if (prodAll.length > 0 && candAll.length === 0) {
    const declared = declaredFamilies(candHome);
    issues.push({
      id: "font:no-font-loaded",
      severity: "high",
      category: "visual",
      check: "font-parity",
      summary: `prod carrega ${prodAll.length} arquivo(s) de fonte, candidato carrega 0 — provável fallback para fonte de sistema${declared ? ` (CSS declara ${declared})` : ""}`,
      details: `prod fonts:\n${
        prodAll
          .slice(0, 5)
          .map((f) => f.url)
          .join("\n") || "—"
      }\n\nDica: falta @font-face/@import para a família declarada. Verifique o app.css.`,
    });
  } else if (prodFonts.total > candFonts.total) {
    // Still a count, not a name match: a re-platform renames font files
    // (`lato-700.woff2` → `Lato-Bold.woff2`), so a missing name alone is not a
    // missing weight. The names only go in the details, to point at a suspect.
    const missing = prodFonts.faces.filter((f) => !candFonts.faces.includes(f));
    issues.push({
      id: "font:fewer-fonts",
      severity: "medium",
      category: "visual",
      check: "font-parity",
      summary: `Candidato carrega menos fontes que o prod (${candFonts.total} vs ${prodFonts.total}) — pode faltar um peso/estilo`,
      details: missing.length ? `Só em prod: ${missing.join(", ")}` : undefined,
    });
  }

  const faces = compareFaces(prodHome, candHome);
  issues.push(...faces.issues);

  const status: CheckResult["status"] = issues.some((i) => i.severity === "high")
    ? "fail"
    : issues.length > 0
      ? "warn"
      : "pass";
  return {
    name: "font-parity",
    status,
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${issues.length} issue(s) de fonte (prod=${prodFonts.total} cand=${candFonts.total} arquivos do próprio site; ${faces.compared} face(s) renderizada(s) comparada(s))`,
    // Additive: third-party fonts are shown, never counted. `facesCompared` 0 means the faces were
    // not judged (a side has no probe), which is not the same as "same face".
    data: {
      thirdPartyFonts: { prod: prodFonts.thirdParty, cand: candFonts.thirdParty },
      facesCompared: faces.compared,
    },
    issues,
  };
}

/**
 * The face each side RENDERS with, per role (heading / body / button), from the computed stack
 * resolved to the first family the browser could use (`engine/font-faces-probe.ts`). The files above
 * cannot answer this: one file can load and not be in use, and the same face can arrive from a
 * different URL on each side. Compared by resolved family name only, case-insensitively: a face that
 * differs only in how it was delivered is the same face.
 */
function compareFaces(prod: PageCapture, cand: PageCapture): { compared: number; issues: Issue[] } {
  const issues: Issue[] = [];
  let compared = 0;
  const pe = prod.fontFaces?.elements;
  const ce = cand.fontFaces?.elements;
  // A side that was not probed cannot be judged; never "same face".
  if (!pe || !ce) return { compared, issues };
  const kind = { web: "web font", system: "system font", generic: "generic fallback" } as const;
  for (const p of pe) {
    const c = ce.find((e) => e.role === p.role);
    if (!c) continue;
    compared++;
    if (p.face.family.toLowerCase() === c.face.family.toLowerCase()) continue;
    issues.push({
      id: `font:face-differs:${p.role}`,
      severity: p.role === "button" ? "medium" : "high",
      category: "visual",
      check: "font-parity",
      summary: `${p.role} <${p.tag}> "${p.text}" renders ${p.face.family} (${kind[p.face.kind]}) on prod and ${c.face.family} (${kind[c.face.kind]}) on cand`,
      details: `declared stack, prod: ${p.declared}\ndeclared stack, cand: ${c.declared}\nweight prod ${p.weight} / cand ${c.weight}\nweb fonts loaded on cand: ${cand.fontFaces?.loadedFamilies.join(", ") || "none"}\nA font file loading is not the face being used: check the @font-face family name and the font-family stack.`,
      page: prod.url,
    });
  }
  return { compared, issues };
}

const FONT_HOST_RE = /fonts\.(googleapis|gstatic)\.com|use\.typekit|fonts\.bunny/i;
// The storefront's own asset CDNs: a VTEX prod serves its brand fonts from
// vteximg/vtexassets, never from the store's domain, and cand rarely shares it.
// ponytail: fixed list; extend when a platform's own CDN reads as third-party.
const PLATFORM_ASSET_RE =
  /vteximg\.com|vtexassets\.com|vtexcommercestable|decoims\.com|decocache\.com|deco\.cx|cdn\.shopify\.com|myshopify\.com/i;
const FONT_EXT_RE = /\.(woff2?|ttf|otf|eot)(\?|$)/i;

interface FontFile {
  url: string;
  host: string;
  /** File name minus extension and build hash — `BrandSerif-Book.3f9a1c.woff2` → `brandserif-book`. */
  face: string;
}

function fontFiles(page: PageCapture): FontFile[] {
  const seen = new Map<string, FontFile>();
  for (const n of page.network as NetworkEntry[]) {
    if (!(n.resourceType === "font" || FONT_EXT_RE.test(n.url) || FONT_HOST_RE.test(n.url)))
      continue;
    try {
      const u = new URL(n.url);
      // The stylesheet from fonts.googleapis.com is a font *request*, not a file.
      if (!FONT_EXT_RE.test(u.pathname) && n.resourceType !== "font") continue;
      const file = (u.pathname.split("/").pop() ?? "").toLowerCase().replace(/\.[a-z0-9]+$/, "");
      const unhashed = file.replace(/[.-][a-f0-9]{6,}(?=$|[.-])/g, "");
      // A purely hashed name (`0ecabae3741772cf-s`) strips to nothing useful.
      const face = unhashed.replace(/[^a-z]/g, "").length >= 3 ? unhashed : file;
      // Keyed by URL: a preload plus the real fetch is one file, not two.
      seen.set(`${u.host}${u.pathname}`, { url: n.url, host: u.host, face });
    } catch {
      /* unparseable URL — not countable */
    }
  }
  return [...seen.values()];
}

function summarize(
  files: FontFile[],
  page: PageCapture,
  sharedHosts: Set<string>,
): { total: number; faces: string[]; thirdParty: string[] } {
  let site = "";
  try {
    site = siteOf(new URL(page.finalUrl || page.url).hostname);
  } catch {
    /* no page host → only shared/font-CDN hosts count */
  }
  const own = files.filter(
    (f) =>
      sharedHosts.has(f.host) ||
      FONT_HOST_RE.test(f.host) ||
      PLATFORM_ASSET_RE.test(f.host) ||
      siteOf(f.host) === site,
  );
  return {
    total: own.length,
    faces: [...new Set(own.map((f) => f.face))],
    thirdParty: files.filter((f) => !own.includes(f)).map((f) => f.url),
  };
}

/** Last two labels, three for `.com.br`-style suffixes — a heuristic, not a public-suffix list. */
function siteOf(host: string): string {
  const parts = host.split(".");
  const n =
    parts.length >= 3 && (parts.at(-2)?.length ?? 0) <= 3 && (parts.at(-1)?.length ?? 0) === 2
      ? 3
      : 2;
  return parts.slice(-n).join(".");
}

/** Best-effort read of the declared font-family from inline CSS / `--font-*` vars. */
function declaredFamilies(page: PageCapture): string | null {
  try {
    const $ = cheerio.load(page.html ?? "");
    const css = $("style").text();
    const m = css.match(/--font-[\w-]*:\s*([^;}]+)/) || css.match(/font-family:\s*([^;}]+)/);
    return m?.[1] ? m[1].trim().replace(/["']/g, "") : null;
  } catch {
    return null;
  }
}

function pickHome(pages: PageCapture[]): PageCapture | undefined {
  return pages.find((p) => {
    try {
      const path = new URL(p.url).pathname;
      return path === "/" || path === "";
    } catch {
      return false;
    }
  });
}

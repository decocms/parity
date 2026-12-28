import AxeBuilder from "@axe-core/playwright";
import type { Page } from "playwright";
import type { Issue } from "../types/schema.ts";
import { launchBrowser, newContext } from "./browser.ts";
import { withBrowserDeadline } from "./probe-deadline.ts";
import { classifyPath } from "./sitemap-discover.ts";

/**
 * WCAG A/AA violations (axe-core) on the templates a shopper goes through: home, a listing, a
 * product. Deterministic facts — a missing label is missing — so the CLI files them and the agent
 * does not have to. One issue per rule, across pages: "64% of images without alt" on twenty pages
 * is one fix in one component.
 */

export interface A11yPageResult {
  path: string;
  violations: {
    id: string;
    impact?: string | null;
    help: string;
    helpUrl: string;
    tags: string[];
    nodes: { target: unknown[] }[];
  }[];
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function scan(page: Page, url: string): Promise<A11yPageResult | null> {
  const res = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
    .catch(() => null);
  if (!res || res.status() >= 400) return null;
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(1_000);
  const out = await new AxeBuilder({ page })
    .withTags(TAGS)
    .analyze()
    .catch(() => null);
  if (!out) return null;
  return { path: new URL(page.url()).pathname, violations: out.violations };
}

/** Scan the home, `listingPath` and the first product linked from it. */
export async function probeA11y(
  url: string,
  listingPath?: string,
  opts: { deadlineMs?: number } = {},
): Promise<A11yPageResult[]> {
  const browser = await launchBrowser({ headless: true });
  const out: A11yPageResult[] = [];
  try {
    return await withBrowserDeadline(browser, { label: "a11y", ms: opts.deadlineMs }, async () => {
      const ctx = await newContext(browser, { viewport: "desktop" });
      const page = await ctx.newPage();
      try {
        for (const target of [url, listingPath ? new URL(listingPath, url).toString() : null]) {
          if (!target) continue;
          const r = await scan(page, target);
          if (r) out.push(r);
        }
        // The product: first PDP link on the listing (or the home) the shopper would click.
        const pdp = await page
          .evaluate(() =>
            Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).map(
              (a) => a.pathname,
            ),
          )
          .then((paths) => paths.find((p) => classifyPath(p) === "pdp"))
          .catch(() => undefined);
        if (pdp) {
          const r = await scan(page, new URL(pdp, url).toString());
          if (r) out.push(r);
        }
      } finally {
        await ctx.close().catch(() => undefined);
      }
      return out;
    });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

const SEVERITY: Record<string, Issue["severity"]> = {
  critical: "high",
  serious: "medium",
  moderate: "low",
  minor: "low",
};

/** axe results → one issue per rule across pages. Pure, exported for the test. */
export function a11yIssues(results: A11yPageResult[]): Issue[] {
  const byRule = new Map<
    string,
    { v: A11yPageResult["violations"][number]; pages: string[]; nodes: number; targets: string[] }
  >();
  for (const r of results)
    for (const v of r.violations) {
      const g = byRule.get(v.id) ?? { v, pages: [], nodes: 0, targets: [] };
      g.pages.push(r.path);
      g.nodes += v.nodes.length;
      for (const n of v.nodes.slice(0, 3)) g.targets.push(String(n.target.join(" ")));
      byRule.set(v.id, g);
    }
  return [...byRule.values()].map(({ v, pages, nodes, targets }) => ({
    id: `sweep:a11y:${v.id}`,
    severity: SEVERITY[v.impact ?? ""] ?? "low",
    category: "a11y" as const,
    check: "a11y-axe",
    ...(pages.length === 1 ? { page: pages[0] } : {}),
    summary: `[desktop] Acessibilidade: ${v.help} (${nodes} elemento(s), ${pages.length} página(s))`,
    details: [
      `Regra axe \`${v.id}\` (${v.impact ?? "?"}; ${v.tags.filter((t) => t.startsWith("wcag")).join(", ")}). ${v.helpUrl}`,
      `Páginas: ${pages.join(", ")}`,
      "Exemplos:",
      ...[...new Set(targets)].slice(0, 5).map((t) => `- \`${t}\``),
    ].join("\n"),
    reproduction: `1. Abrir ${pages[0]} e rodar axe DevTools (ou \`npx @axe-core/cli <url> --tags ${TAGS.join(",")}\`).\n2. Ver a regra \`${v.id}\`.`,
  }));
}

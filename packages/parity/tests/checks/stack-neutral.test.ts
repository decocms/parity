import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { runAuditForPage } from "../../src/audit/index.ts";
import { cartRevealModeDivergence } from "../../src/checks/cart-reveal-mode.ts";
import {
  STACK_CAUSES,
  provesDecoTanstack,
  retiredCauseOf,
} from "../../src/checks/lib/stack-causes.ts";
import { ssrNoJs } from "../../src/checks/ssr-no-js.ts";
import { applyAcceptedFindings } from "../../src/diff/expected-divergence.ts";
import type { CheckResult, FlowCapture, Issue, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const src = join(import.meta.dirname, "../../src");

/** Everything a check, a report or a generic flow can print. `cli.ts` is scanned for labels only. */
const DIRS = ["audit", "checks", "diff", "engine", "qa", "report"];
const COMMANDS = ["benchmark", "cache-gap", "css-trace", "journey"].map((c) => `commands/${c}.ts`);

const STACK =
  /tanstack|preact|tailwind|cloudflare|faststore|shopify|vtex|\bdeco\b|registerSections|neverDefer|LoadingFallback|useDevice|orderForm|setAsyncRenderingConfig|src\/setup\.ts|app\.css/i;
/** Apart and case-sensitive: "fresh" is also an English word, and an enum value. */
const FRESH = /\bFresh\b/;
const LABEL = /\bFresh\b|\bTanStack\b|VTEX session/;

/**
 * What may name a stack, one reason per entry; `text` is matched against the string itself, so a new
 * sentence in an allowed file still fails. "(e)" entries are platform signals (selectors, hosts,
 * headers, routes) that slice (e) of #916 moves behind an adapter; "(c)" are agent prompts.
 */
const ALLOWED: Array<[file: string, text: RegExp, why: string]> = [
  ["checks/lib/stack-causes.ts", /./, "printed only on proof of the stack, else only matched"],
  ["audit/console.ts", /^Causas comuns no Deco/, "printed only on proof of the stack"],
  ["checks/serverfn-hover-flood.ts", /^tanstack$/, "enum value: the detected stack"],
  ["checks/cart-interactions-flow.ts", /Probe VTEX/, "the probe runs on a detected VTEX store"],
  ["checks/lib/step-names.ts", /^Probe VTEX/, "the probe runs on a detected VTEX store"],
  ["checks/lazy-sections.ts", /deco v8|O v8 não tem/, "printed when the page proves deco v8"],
  ["checks/lazy-sections.ts", /deco\/render ou _loader/, "(e) lazy section routes"],
  [
    "checks/network-summary.ts",
    /deco-section-gone|^Deco section/,
    "(e) x-deco-section header; the text is part of the card's identity",
  ],
  ["checks/html-structural.ts", /^html-structural:deco-missing/, "issue id: a contract"],
  [
    "checks/tolerances.ts",
    /deco markers|VTEX edge defaults/,
    "why a threshold has its value; not a finding",
  ],
  ["diff/cache-probe.ts", /^x-deco-/, "(e) cache headers"],
  ["diff/cache.ts", /^vtex(assets|img)$/, "(e) first-party asset hosts"],
  ["engine/carousel-stabilizer.ts", /most common in Deco sites/, "a comment inside a page script"],
  ["engine/collect.ts", /^x-deco-section$/, "(e) section header"],
  ["engine/flows/account-area.ts", /vtexid\/pub\/logout/, "(e) logout selector"],
  ["engine/flows/cart-helpers.ts", /^\.vtex-/, "(e) cart selectors"],
  [
    "engine/flows/cart-interactions.ts",
    /^vtex(-fs)?$|VTEX/,
    "the seller-code probe, gated on a detected VTEX store",
  ],
  ["engine/flows/checkout.ts", /^#cart-to-orderform$|^\.vtex-/, "(e) checkout selectors"],
  ["engine/flows/shared.ts", /^\.vtex-/, "(e) product selectors"],
  ["engine/flows/simple.ts", /^\[data-deco=/, "(e) product card selector"],
  ["engine/flows/spa-navigation.ts", /data-deco-section|^x-deco-section$/, "(e) section markers"],
  ["engine/login/mode.ts", /^x-vtex$/, "(e) platform login header"],
  ["engine/selectors.ts", /^\[data-deco=|^\.vtex-/, "(e) default selectors"],
  ["engine/variant.ts", /./, "the detector itself: it names the stack it found on the page"],
  ["qa/profiles.ts", /^(fresh-to-tanstack|io-to-faststore)$/, "profile ids: a contract"],
  [
    "qa/profiles.ts",
    /^(deco Fresh to|VTEX IO \(or|deco TanStack major)/,
    "titles of the stack pairs the owner picks with --kind",
  ],
  ["report/deck-html.ts", /powered by deco/, "the vendor's name, not a stack"],
  ["report/html-template.ts", /deco site family/, "a comment about the palette"],
  ["report/prompt-builder.ts", /./, "(c) agent prompt"],
  ["report/visual-prompt-builder.ts", /registerSections/, "(c) agent prompt"],
  [
    "commands/cache-gap.ts",
    /^\.deco$|\/deco\/(meta|invoke)/,
    "(e) deco's own routes; v8 is named only when --cand-major says so",
  ],
  ["cli.ts", /^Fresh sessions to open/, "the English word"],
  ["cli.ts", /^Are @tanstack/, "help of `deps`, a command for that stack"],
  ["cli.ts", /deco TanStack (major|site)/, "help of `intake`, which detects that stack"],
];

/** Every string of a file, template pieces included. Imports and regexes are never printed. */
function strings(file: string, text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) return;
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n))
      out.push(n.text.trim());
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return out;
}
const named = (file: string, text: string) =>
  strings(file, text).filter((s) =>
    file === "cli.ts" ? LABEL.test(s) : STACK.test(s) || FRESH.test(s),
  );

describe("a generic check or report names no stack (#916)", () => {
  const files = [
    ...DIRS.flatMap((d) =>
      readdirSync(join(src, d), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `${d}/${f.replaceAll("\\", "/")}`),
    ),
    ...COMMANDS,
    "cli.ts",
  ];

  it("outside the allowlist", () => {
    // Floors: the scan saw the tree, and it read strings in it.
    expect(files.length).toBeGreaterThan(180);
    for (const d of DIRS)
      expect(files.filter((f) => f.startsWith(`${d}/`)).length, d).toBeGreaterThan(4);
    const found = files.flatMap((file) =>
      named(file, readFileSync(join(src, file), "utf8")).map((text) => ({ file, text })),
    );
    expect(found.length).toBeGreaterThan(40);

    const allows = (a: (typeof ALLOWED)[number], f: { file: string; text: string }) =>
      a[0] === f.file && a[1].test(f.text);
    expect(found.filter((f) => !ALLOWED.some((a) => allows(a, f)))).toEqual([]);
    // An entry that allows nothing any more is removed, not kept.
    expect(ALLOWED.filter((a) => !found.some((f) => allows(a, f)))).toEqual([]);
  });

  it("sees the shapes it exists for, and not the English word", () => {
    const seen = (code: string, file = "checks/a.ts") => named(file, code).length;
    expect(seen("const a = `prod (Fresh): ${url}`;")).toBe(1);
    expect(seen("const a = `${url} is TanStack`;")).toBe(1);
    expect(seen('const a = "Usually missing from registerSections()";')).toBe(1);
    expect(seen('program.option("--cand <url>", "e.g. TanStack")', "cli.ts")).toBe(1);
    expect(seen('import x from "./deco.ts"; // Fresh\nconst a = "a fresh context";')).toBe(0);
  });
});

describe("a hint stays only where the page proves the stack", () => {
  const tanstack = { variant: { stack: "tanstack" as const, signals: ["tanstack:$_TSR"] } };
  const decoHtml = '<section data-manifest-key="a"></section>';
  const deco: Partial<PageCapture> = { ...tanstack, html: decoHtml };

  it("needs both markers, and not v8", () => {
    expect(provesDecoTanstack({}, [makePageCapture(deco)])).toBe(true);
    expect(provesDecoTanstack({}, [])).toBe(false);
    expect(provesDecoTanstack({}, [makePageCapture(tanstack)])).toBe(false);
    expect(provesDecoTanstack({}, [makePageCapture({ html: decoHtml })])).toBe(false);
    expect(provesDecoTanstack({ candMajor: 8 }, [makePageCapture(deco)])).toBe(false);
    const v8 = `<meta name="deco:page" data-deco-page>${decoHtml}`;
    expect(provesDecoTanstack({}, [makePageCapture({ ...tanstack, html: v8 })])).toBe(false);
  });

  it("ssr-no-js", async () => {
    const mock = mockFetch((url) => ({
      status: 200,
      body: url.includes("cand") ? "<p>x</p>" : `<p>${"texto ".repeat(200)}</p>`,
    }));
    try {
      const details = async (over: Partial<PageCapture>) =>
        (
          await ssrNoJs(
            makeContext({
              prodPages: [makePageCapture()],
              candPages: [
                makePageCapture({ side: "cand", finalUrl: "https://cand.example.com/", ...over }),
              ],
            }),
          )
        ).issues[0]?.details;
      expect(await details({})).toBe("Todo o conteúdo carrega client-side.");
      expect(await details(deco)).toContain("neverDefer");
    } finally {
      mock.restore();
    }
  });

  it("the hydration entry of an audit", () => {
    const details = (over: Partial<PageCapture>) =>
      runAuditForPage(
        makePageCapture({
          console: [{ type: "error", text: "Minified React error #418" }],
          ...over,
        }),
      ).issues.find((i) => i.check === "audit-console")?.details;
    expect(details({})).toContain("Hydration mismatch");
    expect(details({})).not.toMatch(STACK);
    expect(details(deco)).toContain("useDevice()");
  });
});

describe("a finding accepted on a sentence that left it stays accepted", () => {
  const accept = (issue: Issue, match: string) =>
    applyAcceptedFindings(
      [
        {
          name: issue.check,
          status: "warn",
          severity: "high",
          durationMs: 0,
          summary: "",
          issues: [issue],
        } as CheckResult,
      ],
      [{ id: issue.id, match, note: "decided" }],
    ).accepted;

  it("the real check, no longer printing the cause", () => {
    const flow = (side: "prod" | "cand", mode: string) =>
      ({
        flow: "purchase-journey",
        side,
        viewport: "mobile",
        pages: [],
        steps: [{ name: "open-minicart", status: "ok", cartRevealMode: mode }],
      }) as unknown as FlowCapture;
    const [issue] = cartRevealModeDivergence(
      makeContext({
        prodFlows: [flow("prod", "click-drawer")],
        candFlows: [flow("cand", "click-navigate-cart")],
      }),
    ).issues;
    expect(issue?.details).not.toContain("data-toggle");
    expect(accept(issue!, "data-toggle / aria-haspopup")).toBe(1);
  });

  const ids = Object.entries(STACK_CAUSES);
  it("every sentence, on its own finding only", () => {
    expect(ids.length).toBe(8);
    for (const [prefix, cause] of ids) {
      const issue = {
        // The SPA sentence belongs to one of its check's findings, not to the whole prefix.
        id: `${prefix}/::mobile${prefix === "spa-navigation:" ? ":verify-section-parity:cand" : ""}`,
        severity: "high",
        category: "visual",
        check: "x",
        summary: "s",
      } as Issue;
      const words = cause.split("\n")[0]!.slice(0, 40);
      expect(accept({ ...issue }, words), prefix).toBe(1);
      expect(accept({ ...issue, id: "other" }, words), prefix).toBe(0);
    }
    expect(retiredCauseOf({ id: "other" })).toBe("");
  });

  it("a rule on the SPA sentence does not hide a hydration finding of the same check", () => {
    const accept = (id: string, rule: object) =>
      applyAcceptedFindings(
        [
          {
            name: "spa-navigation-flow",
            status: "fail",
            severity: "high",
            durationMs: 0,
            summary: "",
            issues: [{ id, check: "spa-navigation-flow", severity: "high", summary: "s" }],
          } as unknown as CheckResult,
        ],
        [{ check: "spa-navigation-flow", match: "site-globals", note: "decided", ...rule }],
      ).accepted;
    const section = "spa-navigation:mobile:verify-section-parity:cand";
    expect(accept("spa-navigation:mobile:navigate-via-spa:hydration:cand", {})).toBe(0);
    expect(accept(section, { id: section })).toBe(1);
  });
});

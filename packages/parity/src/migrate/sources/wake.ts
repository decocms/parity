import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  findTokenFiles,
  MAX_PAGES,
  MAX_PROPS_CHARS,
  MAX_SECTIONS_PER_PAGE,
  type SourceComponentDetail,
  type SourcePageComposition,
  type SourceProject,
} from "./project.ts";
import type { Source, SourceComponent, SourceInventory } from "./types.ts";
import { walkFiles } from "./walk.ts";

/**
 * Wake (fbits) storefront theme — Scriban templates that Wake renders on its
 * own servers. The repo layout is fixed by Wake's theme CLI:
 *
 *   Pages/**\/*.html       one template per route type (home, product, search,
 *                         hotsite, checkout/*, account/*, login/*)
 *   Queries/**\/*.graphql  the Storefront API query each page renders from
 *   Components/**\/*.html  partials, invoked BY FILE BASENAME from any template:
 *                         `{{ banners_carousel values: section.values }}`
 *                         renders `Components/<any dir>/banners_carousel.html`
 *   Snippets/*.html       partials the browser fetches through the storefront
 *                         SDK (`client.snippet.render`) — minicart, autocomplete…
 *   Configs/settings.json theme settings; on themes that use Wake's site editor
 *                         it also carries the CMS schema (`components_registry`)
 *                         and a copy of the per-route content (`layout`)
 *
 * There is no import graph to read: a component reaches another by naming it
 * at the start of a Scriban statement. `scribanCalls` recovers that graph,
 * restricted to names that exist as files, which is what keeps it from
 * mistaking a bare variable output (`{{ title }}`) for a call.
 */

interface WakeRegistryEntry {
  component: string;
  description?: string;
  scope?: string;
  props?: unknown;
}

interface WakeLayoutSection {
  component?: unknown;
  values?: unknown;
}

interface WakeSettings {
  components_registry?: unknown;
  layout?: unknown;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The four directories are what Wake's CLI scaffolds and what its upload
 * requires; no other storefront stack ships `Configs/settings.json` next to
 * `Pages/` and `Queries/`. Content is not checked — a theme that has never
 * used the site editor has no registry and is still a Wake theme.
 */
function isWakeTheme(repoDir: string): boolean {
  return (
    existsSync(join(repoDir, "Configs", "settings.json")) &&
    isDir(join(repoDir, "Pages")) &&
    isDir(join(repoDir, "Components")) &&
    isDir(join(repoDir, "Queries"))
  );
}

/**
 * Wake's admin writes `settings.json` with a UTF-8 BOM, which `JSON.parse`
 * rejects. A theme with an unreadable settings file still has templates worth
 * inventorying, so this does not throw, but it MUST say so: the registry is the
 * CMS schema and `layout` is the page content, and without a note a corrupt
 * file reads as "a theme that never used the site editor".
 */
function readSettings(repoDir: string): { settings: WakeSettings; note: string | null } {
  try {
    const raw = readFileSync(join(repoDir, "Configs", "settings.json"), "utf8").replace(/^﻿/, "");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return { settings: parsed as WakeSettings, note: null };
    }
    return { settings: {}, note: unreadableSettingsNote("not a JSON object") };
  } catch (err) {
    return { settings: {}, note: unreadableSettingsNote((err as Error).message) };
  }
}

function unreadableSettingsNote(reason: string): string {
  return `Configs/settings.json unreadable: ${reason}; site-editor schema and pages not read.`;
}

function readRegistry(settings: WakeSettings): WakeRegistryEntry[] {
  if (!Array.isArray(settings.components_registry)) return [];
  return settings.components_registry.filter(
    (e): e is WakeRegistryEntry =>
      typeof e === "object" && e !== null && typeof (e as WakeRegistryEntry).component === "string",
  );
}

/**
 * The site editor's own dispatch boilerplate: it reads the saved layout and
 * switches on `section.component`. The target's CMS replaces it, so it is not a
 * component to port — listing it would put a row in the plan nobody can close.
 */
const SITE_EDITOR_PLUMBING = new Set(["site_editor", "site_editor_components"]);

/** Scriban keywords that open a statement and are never a component call. */
const SCRIBAN_KEYWORDS = new Set([
  "if",
  "else",
  "end",
  "for",
  "in",
  "while",
  "case",
  "when",
  "capture",
  "func",
  "ret",
  "break",
  "continue",
  "with",
  "wrap",
  "tablerow",
  "include",
  "import",
  "readonly",
]);

/**
 * Names called at the start of a Scriban statement, in first-seen order.
 *
 * A call is an identifier followed by nothing, a named argument (`values:`) or
 * a positional literal. An identifier followed by `=`, `.`, `[`, `(`, `|` or an
 * operator is an assignment or an expression, not a call. Statements split on
 * newlines and `;` inside a `{{ … }}` block, so a call inside a multi-line code
 * block is seen too. The caller still intersects the result with the component
 * files on disk: a bare `{{ title }}` passes this filter and is only dropped
 * because there is no `title.html`.
 */
export function scribanCalls(source: string): string[] {
  const out = new Set<string>();
  for (const block of source.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const body = (block[1] ?? "").replace(/^[-~]/, "").replace(/[-~]$/, "");
    for (const raw of body.split(/[\n;]/)) {
      const stmt = raw.trim();
      if (!stmt || stmt.startsWith("#")) continue;
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(stmt);
      if (!m) continue;
      const [, name = "", rest = ""] = m;
      if (SCRIBAN_KEYWORDS.has(name)) continue;
      const next = rest.trimStart();
      if (next === "" || /^[A-Za-z_"'0-9]/.test(next)) out.add(name);
    }
  }
  return [...out];
}

/**
 * Component basename → repo-relative file. On a collision the shallowest path
 * wins: themes keep e-mail partials in a subfolder (`Components/emails/header.html`)
 * next to the storefront's `Components/header.html`, and alphabetical order
 * would hand the storefront header's row to the e-mail one.
 */
function componentFiles(repoDir: string): Map<string, string> {
  const depth = (rel: string) => rel.split("/").length;
  const byName = new Map<string, string>();
  for (const rel of walkFiles(join(repoDir, "Components"), [".html"])) {
    const name = basename(rel, ".html");
    const current = byName.get(name);
    if (!current || depth(rel) < depth(current)) byName.set(name, rel);
  }
  return new Map([...byName].map(([name, rel]) => [name, `Components/${rel}`]));
}

/**
 * A file that cannot be read yields `""` (the call graph just lacks its edges)
 * and, when the caller passes `failures`, is recorded. Dropping it silently
 * would understate `totals.components` with nothing to show a row was lost.
 */
function readText(repoDir: string, rel: string, failures?: string[]): string {
  try {
    return readFileSync(join(repoDir, rel), "utf8");
  } catch (err) {
    failures?.push(`${rel}: ${(err as Error).message}`);
    return "";
  }
}

/** Local components a template calls, as repo-relative files. */
function localCalls(source: string, files: Map<string, string>): string[] {
  return scribanCalls(source)
    .filter((name) => files.has(name) && !SITE_EDITOR_PLUMBING.has(name))
    .map((name) => files.get(name) as string);
}

/**
 * Checkout, account and login are Wake-hosted flows in the same theme. A
 * headless target usually keeps them on Wake (proxied) rather than rebuilding
 * them, which is a decision for the user — the inventory keeps their rows and
 * a note says which templates they are.
 */
const HOSTED_FLOW_DIRS = ["checkout", "account", "login"];

/**
 * Exact names only: `\b` does not split Scriban's snake_case, and a prefix
 * match would make `header_checkout` (checkout pages only) global.
 */
const GLOBAL_HINT = /^(header|footer|navbar|menu|mini_?cart)$/i;

function inventory(repoDir: string): SourceInventory {
  const { settings, note: settingsNote } = readSettings(repoDir);
  const registry = readRegistry(settings);
  const files = componentFiles(repoDir);
  const pages = walkFiles(join(repoDir, "Pages"), [".html"]);

  // How many page templates call each component. A component every storefront
  // page renders (header, footer, the asset/meta shell) is global; the hosted
  // checkout/account/login templates are left out of the denominator because
  // they carry their own shell (`header_checkout`).
  const storefrontPages = pages.filter((p) => !HOSTED_FLOW_DIRS.includes(p.split("/")[0] ?? ""));
  const callers = new Map<string, number>();
  const calledFromPages = new Set<string>();
  // A template that cannot be read contributes no calls, so the components only
  // it reached would silently be missing rows. Recorded, like an unreadable
  // component file, and noted below.
  const unreadablePages: string[] = [];
  for (const page of pages) {
    const isStorefront = storefrontPages.includes(page);
    for (const name of scribanCalls(readText(repoDir, `Pages/${page}`, unreadablePages))) {
      if (!files.has(name) || SITE_EDITOR_PLUMBING.has(name)) continue;
      calledFromPages.add(name);
      if (isStorefront) callers.set(name, (callers.get(name) ?? 0) + 1);
    }
  }
  const half = Math.max(2, Math.ceil(storefrontPages.length / 2));
  const isGlobal = (name: string) => GLOBAL_HINT.test(name) || (callers.get(name) ?? 0) >= half;

  const components: SourceComponent[] = [];
  const seen = new Set<string>();

  // Registry entries first: they are the CMS units, the closest Wake gets to a
  // deco section, and their scope is declared rather than guessed.
  for (const entry of registry) {
    if (seen.has(entry.component)) continue;
    seen.add(entry.component);
    components.push({
      name: entry.component,
      file: files.get(entry.component) ?? null,
      role: "section",
      scope: entry.scope === "global" ? "global" : "page",
    });
  }
  // Then what the page templates call directly: header, footer, the PDP and
  // PLP building blocks. Partials reached only through another component show
  // up as that component's imports in source-project.json, not as rows.
  for (const name of [...calledFromPages].sort()) {
    if (seen.has(name)) continue;
    seen.add(name);
    components.push({
      name,
      file: files.get(name) ?? null,
      role: "component",
      scope: isGlobal(name) ? "global" : "page",
    });
  }
  // Snippets are UI the browser fetches after load. Nothing in the page
  // templates names them, so without rows they would vanish from the plan.
  for (const rel of walkFiles(join(repoDir, "Snippets"), [".html"])) {
    const name = basename(rel, ".html");
    if (seen.has(name)) continue;
    seen.add(name);
    components.push({ name, file: `Snippets/${rel}`, role: "component", scope: "page" });
  }

  const queries = walkFiles(join(repoDir, "Queries"), [".graphql"]);
  const hosted = pages.filter((p) => HOSTED_FLOW_DIRS.includes(p.split("/")[0] ?? ""));
  const notes: string[] = [
    "Source: Wake storefront theme (Scriban templates rendered by Wake). A component is called by its file basename: `{{ banner values: v }}` renders Components/**/banner.html.",
    `${pages.length} page template(s) under Pages/, ${queries.length} Storefront API GraphQL quer(ies) under Queries/ — the target's Wake commerce loaders replace the queries; read them for which fields each page needs.`,
  ];
  if (settingsNote) notes.push(settingsNote);
  if (unreadablePages.length > 0) {
    notes.push(
      `${unreadablePages.length} page template(s) could not be read; components only they call may be missing: ${unreadablePages.join("; ")}.`,
    );
  }
  if (registry.length > 0) {
    notes.push(
      `${registry.length} site-editor component(s) in Configs/settings.json components_registry — their \`props\` IS the CMS schema. Translate it, do not redesign it.`,
    );
  }
  if (hosted.length > 0) {
    notes.push(
      `${hosted.length} template(s) are Wake-hosted checkout/account/login flows (${hosted.join(", ")}). Decide whether the target proxies them to Wake or rebuilds them before porting their components.`,
    );
  }
  if (existsSync(join(repoDir, "Assets", "JS"))) {
    notes.push(
      "Has Assets/JS — vanilla scripts carry the interactions (minicart, variant pickers, filters). Each becomes component state on the target.",
    );
  }
  return { components, notes };
}

/** The registry `props` object, pretty-printed and capped like a deco `Props` block. */
function registryPropsBlock(entry: WakeRegistryEntry | undefined): {
  block: string | null;
  truncated: boolean;
} {
  if (!entry || entry.props === undefined) return { block: null, truncated: false };
  const block = JSON.stringify(entry.props, null, 2);
  return block.length > MAX_PROPS_CHARS
    ? { block: block.slice(0, MAX_PROPS_CHARS), truncated: true }
    : { block, truncated: false };
}

/**
 * The site editor keys content by URL path without the leading slash, and uses
 * `home` for `/` and `global` for the sections rendered on every page.
 */
function layoutPath(key: string): string {
  if (key === "home") return "/";
  if (key === "global") return "*";
  return `/${key.replace(/^\/+/, "")}`;
}

function readLayoutPages(settings: WakeSettings): {
  pages: SourcePageComposition[];
  total: number;
} {
  const layout = settings.layout;
  if (typeof layout !== "object" || layout === null || Array.isArray(layout)) {
    return { pages: [], total: 0 };
  }
  const entries = Object.entries(layout as Record<string, unknown>);
  const pages: SourcePageComposition[] = [];
  for (const [key, value] of entries) {
    if (pages.length >= MAX_PAGES) break;
    const raw = (value as { sections?: unknown } | null)?.sections;
    if (!Array.isArray(raw)) continue;
    const sections: SourcePageComposition["sections"] = [];
    for (const s of raw as WakeLayoutSection[]) {
      if (sections.length >= MAX_SECTIONS_PER_PAGE) break;
      if (typeof s !== "object" || s === null) continue;
      const type = typeof s.component === "string" ? s.component : "(unknown)";
      // Keys only, as for deco decofiles: the values are the merchant's content.
      const values = s.values;
      const propKeys =
        typeof values === "object" && values !== null && !Array.isArray(values)
          ? Object.keys(values)
          : [];
      sections.push({ type, propKeys });
    }
    pages.push({
      path: layoutPath(key),
      name: key,
      file: "Configs/settings.json",
      sections,
      sectionsTruncated: raw.length > sections.length,
    });
  }
  return { pages, total: entries.length };
}

/**
 * The Wake counterpart of `readSourceProject`. The deco reader looks for a
 * TypeScript `Props` export and ES imports, neither of which exists in a
 * Scriban theme; here the schema is the registry entry and the imports are the
 * components a template calls.
 */
function readProject(
  repoDir: string,
  components: Array<{ name: string; file: string | null }>,
): SourceProject {
  const { settings, note: settingsNote } = readSettings(repoDir);
  const registry = new Map(readRegistry(settings).map((e) => [e.component, e]));
  const files = componentFiles(repoDir);

  const detail: Record<string, SourceComponentDetail> = {};
  const unreadable: string[] = [];
  for (const c of components) {
    if (!c.file) continue;
    const source = readText(repoDir, c.file, unreadable);
    if (!source) continue;
    const props = registryPropsBlock(registry.get(c.name));
    detail[c.name] = {
      file: c.file,
      propsBlock: props.block,
      propsTruncated: props.truncated,
      imports: localCalls(source, files).filter((f) => f !== c.file),
      // Wake's own template functions are not files in the theme and there is
      // no package graph; nothing here would tell the porter more than the
      // template text does.
      externalImports: [],
    };
  }

  const tokenFiles = findTokenFiles(repoDir);
  const { pages, total: pageTotal } = readLayoutPages(settings);

  const notes: string[] = [];
  if (settingsNote) notes.push(settingsNote);
  if (unreadable.length > 0) {
    notes.push(
      `${unreadable.length} component file(s) could not be read and have no detail: ${unreadable.join("; ")}.`,
    );
  }
  if (tokenFiles.length > 0) {
    notes.push(
      `Design tokens live in ${tokenFiles.join(", ")} — translate these rather than the theme elected from the capture.`,
    );
  }
  if (pageTotal > 0) {
    notes.push(
      `${pageTotal} site-editor route(s) in Configs/settings.json layout. This is the theme's development copy: the site-editor boilerplate renders the layout saved in the Wake admin, which can be newer — take content VALUES from the live capture.`,
    );
  }
  if (pageTotal > pages.length) {
    notes.push(
      `Only the first ${pages.length} routes are recorded (cap) — absence here is not proof.`,
    );
  }
  const withProps = Object.values(detail).filter((d) => d.propsBlock).length;
  if (withProps > 0) {
    notes.push(
      `${withProps} component(s) carry a site-editor schema (propsBlock is the registry \`props\`, as JSON). Translate it, do not redesign it.`,
    );
  }

  return {
    components: detail,
    tokenFiles,
    pages,
    totals: { components: Object.keys(detail).length, pages: pageTotal },
    notes,
  };
}

export const wake: Source = {
  kind: "wake",
  label: "Wake (Scriban theme)",
  detect: isWakeTheme,
  inventory,
  readProject,
  playbook: `## Source: Wake storefront theme (Scriban)
Wake renders this theme server-side. \`Pages/<route>.html\` is a Scriban template
fed by \`Queries/<route>.graphql\` (Wake Storefront API); the target keeps the same
commerce backend through its Wake integration (\`@decocms/apps-wake\` on
tanstack-deco), so port the FIELDS each query selects, not the query plumbing.
Components are called by file basename (\`{{ spot product: p }}\` →
\`Components/**/spot.html\`); \`source-project.json\` lists each one's callees as
\`imports\`. Scriban → JSX: \`{{ if }}…{{ end }}\` → conditionals, \`{{ for }}\` →
\`.map\`, pipes (\`| string.upcase\`, \`| array.size\`) → plain expressions.
**Site editor:** \`Configs/settings.json\` \`components_registry\` is the CMS schema
(each entry's \`props\`, with Wake's \`{value, style, class}\` field shape) and its
\`layout\` is a development copy of the per-route content — production reads the
copy saved in the Wake admin, so values come from the live capture.
**Client side:** \`Assets/JS/*.js\` are vanilla scripts bound to the server markup,
and \`Snippets/*.html\` are partials those scripts fetch via
\`client.snippet.render\` (with \`Queries/SnippetQueries/*.graphql\`). Each pair is
one interactive component on the target.
**Checkout, account, login** (\`Pages/checkout|account|login\`,
\`Components/ssr-components\`) are Wake-hosted flows. Do not port them by default:
ask whether the target proxies them to Wake or rebuilds them, and say which.
Tailwind classes in the templates are real — reuse them (\`tailwind.config.js\` is
v3; the target may be v4).`,
};

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceProject } from "./project.ts";
import type { Source, SourceComponent, SourceInventory } from "./types.ts";

/**
 * Figma as the source: a `.fig` imported by `parity design import` into
 * `<target>/.parity/design/`. There is no source code, so everything comes from
 * `index.json`, which the import wrote (pages, components, instance names per
 * frame, token counts). Reading that file instead of decoding the `.fig` keeps
 * the adapter sync like every other source — the decode already happened once.
 */
const REL = join(".parity", "design");

interface DesignIndex {
  pages: Array<{ id: string; name?: string; frames: Array<{ id: string; name?: string; width?: number; height?: number }> }>;
  components: Array<{ id: string; name: string; set?: string }>;
  instances?: Record<string, string[]>;
  tokens?: { styles: number; variables: number };
}

/** `repoDir` is the target repo (holds `.parity/`) or the `.parity` dir itself. */
function designDir(repoDir: string): string | null {
  for (const d of [join(repoDir, REL), join(repoDir, "design")])
    if (existsSync(join(d, "source.fig"))) return d;
  return null;
}

function readIndex(repoDir: string): DesignIndex | null {
  const d = designDir(repoDir);
  if (!d) return null;
  try {
    return JSON.parse(readFileSync(join(d, "index.json"), "utf8")) as DesignIndex;
  } catch {
    return null;
  }
}

/** Frames the intake picked (`source.design.frames`), when it picked any. */
function selectedFrames(repoDir: string): Set<string> | null {
  const d = designDir(repoDir);
  if (!d) return null;
  for (const f of [join(d, "..", "intake.json"), join(d, "..", "migration.json")]) {
    try {
      const frames = JSON.parse(readFileSync(f, "utf8"))?.source?.design?.frames;
      if (Array.isArray(frames) && frames.length) return new Set(frames.map(String));
    } catch {
      // absent or unreadable: fall through to the next file / the heuristic
    }
  }
  return null;
}

// A design file holds far more top-level frames than screens: drafts, QA boards,
// annotations, loose components. Without an explicit pick, a screen is a frame as
// wide as a real viewport. Measured on a real file: 1467 top-level frames → the
// screens were the 1440- and 395-wide ones. Over-inclusion floods the plan with
// pages nobody will build; a missed screen is one `source.design.frames` entry away.
const SCREEN_WIDTHS = [320, 360, 375, 390, 393, 395, 412, 414, 428, 430, 768, 834, 1024, 1280, 1366, 1440, 1536, 1600, 1680, 1920];
export const isScreen = (w?: number) => w !== undefined && SCREEN_WIDTHS.some((s) => Math.abs(w - s) <= 2);

const GLOBAL = /header|footer|nav|menu|banner-?top|cookie/i;
/** Role from the layer name; the design has no code to say more. */
const roleOf = (name: string) => (/^(page|screen|template)\b/i.test(name) ? "route" : "component");

/** A page path from a frame name: `Home` -> `/`, `Product Page` -> `/product-page`. */
// Frames are usually named "<viewport>/<route>/<state>" ("desktop/products/all",
// "mobile/products/all"): the same screen once per viewport. The viewport prefix is
// not part of the route, so both frames land on one page.
const VIEWPORT_PREFIX = /^(desktop|mobile|tablet|web|app|dsk|mob)[\s/_-]+/i;
const pathOf = (name: string) => {
  const route = name.trim().replace(VIEWPORT_PREFIX, "");
  if (/^(home|index|homepage)$/i.test(route)) return "/";
  const slug = route
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .split("/")
    .map((seg) => seg.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join("/");
  return `/${slug}`;
};

// Working pages of a design file (drafts, QA boards, archives, prototypes) hold
// full-width frames that are not screens to build. Named in the languages design
// teams here use; an explicit `source.design.frames` pick overrides it.
const WORK_PAGE = /draft|rascunho|borrador|\bqa\b|arquivo|archive|old|antigo|prot[oó]tipo|prototype|playground|sandbox|\bwip\b|cover|capa|^-+$/i;

function inventory(repoDir: string): SourceInventory {
  const idx = readIndex(repoDir);
  if (!idx) return { components: [], notes: ["No readable .parity/design/index.json — run `parity design import`."] };
  // Variants fold into their set: one row per thing a migration ports.
  const variants = new Map<string, number>();
  for (const c of idx.components) variants.set(c.set ?? c.name, (variants.get(c.set ?? c.name) ?? 0) + 1);
  const components: SourceComponent[] = [...variants.keys()].map((name) => ({
    name,
    file: null,
    role: roleOf(name),
    scope: GLOBAL.test(name) ? "global" : "page",
  }));
  const frames = idx.pages.reduce((n, p) => n + p.frames.length, 0);
  const multi = [...variants].filter(([, n]) => n > 1).map(([k, n]) => `${k} (${n} variants)`);
  return {
    components,
    notes: [
      `Figma file: ${idx.pages.length} page(s), ${frames} frame(s), ${components.length} component(s)${idx.tokens ? `, ${idx.tokens.styles} style(s), ${idx.tokens.variables} variable(s)` : ""}.`,
      ...(multi.length ? [`Component sets: ${multi.join(", ")}.`] : []),
      "The design node is the oracle: `parity design inspect <node>` gives the values Figma draws.",
    ],
  };
}

function readProject(repoDir: string, components: Array<{ name: string; file: string | null }>): SourceProject {
  const idx = readIndex(repoDir);
  const names = new Set(components.map((c) => c.name));
  // The library lives on canvas pages too: a top-level component or a component-set frame is not a page.
  const isLibrary = new Set((idx?.components ?? []).map((c) => c.id));
  const picked = selectedFrames(repoDir);
  const candidates = (idx?.pages ?? [])
    .filter((p) => picked || !WORK_PAGE.test(p.name ?? ""))
    .flatMap((p) => p.frames)
    .filter((f) => !isLibrary.has(f.id) && !names.has(f.name ?? ""));
  // Left out = frames that could have been screens (library frames never were).
  const all = (idx?.pages ?? []).flatMap((p) => p.frames).filter((f) => !isLibrary.has(f.id) && !names.has(f.name ?? "")).length;
  // The intake lists frame ids or names (its schema says both): a name matches every frame so named.
  const screens = candidates.filter((f) =>
    picked ? picked.has(f.id) || (f.name !== undefined && picked.has(f.name)) : isScreen(f.width),
  );
  // One page per route: the first frame names it, later viewports/states of the same
  // route add their instances to it (the page is built once, measured per viewport).
  const byPath = new Map<string, { frame: (typeof screens)[number]; used: Set<string> }>();
  for (const f of screens) {
    const path = pathOf(f.name ?? f.id);
    const entry = byPath.get(path) ?? { frame: f, used: new Set<string>() };
    for (const u of idx?.instances?.[f.id] ?? []) entry.used.add(u);
    byPath.set(path, entry);
  }
  const frames = [...byPath.values()];
  const excluded = all - screens.length;
  return {
    components: {},
    tokenFiles: idx?.tokens && idx.tokens.styles + idx.tokens.variables > 0 ? [join(REL, "source.fig")] : [],
    pages: frames.map(({ frame: f, used: usedSet }) => {
      const used = [...usedSet];
      return {
        path: pathOf(f.name ?? f.id),
        name: f.name ?? f.id,
        file: `${REL}/source.fig#${f.id}`,
        // Instance layers are named after their component unless the designer renamed them.
        sections: used.map((type) => ({ type, propKeys: [] })),
        sectionsTruncated: false,
      };
    }),
    totals: { components: names.size, pages: frames.length },
    notes: idx
      ? [
          `figma: ${screens.length} screen frame(s) read as ${frames.length} page(s) (viewports of one route merge); node ids are in each page's file field.`,
          ...(excluded
            ? [
                picked
                  ? `figma: ${excluded} frame(s) left out — not in source.design.frames.`
                  : `figma: ${excluded} frame(s) left out — on working pages (drafts, QA, archive…) or not viewport-wide. Pick frames explicitly in source.design.frames to include any.`,
              ]
            : []),
          ...(idx.tokens ? [`figma tokens: ${idx.tokens.styles} style(s), ${idx.tokens.variables} variable(s) — run \`parity design tokens\`.`] : []),
        ]
      : ["figma: no readable index.json."],
  };
}

export const figma: Source = {
  kind: "figma",
  label: "Figma file (.fig)",
  // Only a `.parity` dir pointed at directly (`--source <target>/.parity`). A repo holding
  // `.parity/design/source.fig` is a migration TARGET staging its design: detecting it would make
  // the source hunt (`find.ts`, +5 for a detected kind) suggest the migration's own target as its
  // source. `--source-kind figma` still reads a target repo through inventory/readProject.
  detect: (dir) => existsSync(join(dir, "design", "source.fig")),
  inventory,
  readProject,
  playbook: `## Source: Figma
The design is the specification; there is no source code and no live site to
scrape. Read it with \`parity design\` (pages, inspect, tokens, render). The
values Figma draws (\`parity design inspect <node>\`) win over any screenshot.
Playbook: skills/source-figma/SKILL.md.`,
};

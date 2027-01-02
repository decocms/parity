/**
 * The author's own check of what it ported or fixed (#1078 gap 6), as the brief gives it: the exact commands, filled
 * in here from the plan row, its pages and what the capture saw, so the prompt carries no list of rules to pick from.
 *
 * A real run's rejections were mostly what one look of the author's own would have shown (a meta tag, a product page
 * that crashed on mobile), while whole-page comparison was noise (page heights differ for reasons that are not the
 * PR's). So the check is about the component (`heatmap --selector` against the recording) and about every page it is
 * on loading at all, bounded to two corrections. It approves nothing: QA's verdict is the only approval, and an
 * author's green is never copied into it.
 */
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type PlanComponent, key } from "../migrate/plan.ts";
import type { InteractionHint, MigrationBundle } from "../types/migrate.ts";
import { readJson } from "./data.ts";
import { slugOf } from "./worker.ts";

export interface SelfCheckInput {
  agent: "porter" | "fixer";
  /** `selfCheck` in migration.json is not false. */
  on: boolean;
  /** The task's preview, reserved by the hub (`preview-run.ts`). */
  preview?: { url: string; key: string };
  planDir: string;
  goldenDir?: string;
  /** Production's recording is being made now (`goldenPending`): nothing is measured until it is in. */
  recording?: boolean;
  prodUrl?: string;
  component: string;
  /** Prod's selector of the component, from the plan. */
  selector?: string | null;
  /** The pages the component is on, with their kind. */
  pages: Array<{ path: string; kind?: string }>;
  /** What the capture saw of its interactive elements. */
  interactions?: InteractionHint[];
  /** How many of production's openings (a drawer, a minicart) are placed on this row: recorded open. */
  opens?: number;
  /**
   * The target's `/__parity/bench` route, from the commit the task starts at (`repo-digest.ts`): null = it has none,
   * and `parity bench` could not mount the component there. Undefined = not known, and the line stays.
   */
  benchRoute?: string | null;
}

/** A global component is on every page: these many are loaded, the rest are QA's page-level judgement. */
const MAX_PAGES = 6;
/** The commerce affordances that open a panel over the page (`learned/repo.ts`). */
const OVERLAY_KEYS = new Set(["minicartTrigger", "searchTrigger"]);

const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const at = (base: string, path: string) => new URL(path, base).href;

/** What the hub photographs when the task ends (`component-shot.ts`), whether the check runs or not. */
const PICTURE = [
  "## The picture of your component",
  'When your task ends with a commit, the hub photographs your component at that commit, mobile and desktop, beside production\'s from the recording, and keeps it on the card. Name it in your PARITY_RESULT: `"component": {"selector": "<your component\'s root on your side, one element>", "page": "<a path that renders it; the bench route when no page does yet>"}`. Without it the hub looks for it by name, then photographs the whole page and says it was not found.',
].join("\n");

export function selfCheckBrief(o: SelfCheckInput): string {
  return `${checkBrief(o)}\n\n${PICTURE}`;
}

function checkBrief(o: SelfCheckInput): string {
  const result = (why: string) =>
    `Put \`"selfCheck": {"measured": false, "why": "${why}"}\` in your PARITY_RESULT. Never call it passed.`;
  if (!o.on)
    return [
      "## Self check: off",
      "This run measures ports without it, to compare. Do not run it.",
      result("off for this run"),
    ].join("\n");
  // Not "no recording": live production in its place would be judged by another ruler than every gate after it.
  if (o.recording && !o.goldenDir)
    return [
      "## Self check: not yet",
      "Production is being recorded right now, and your component is measured against that recording, never against live production. Hand over without the check: the page's own gate measures it once the recording is in.",
      result("not yet: production is being recorded"),
    ].join("\n");
  // A row that is only an opening (a minicart made a row of its own) has no selector at load: its open state is
  // what there is to measure.
  if (!o.preview || !o.goldenDir || !o.prodUrl || (!o.selector && !o.opens))
    return [
      "## Self check: not measured",
      `Nothing here can measure your work: ${
        !o.preview
          ? "the hub serves no preview of your branch"
          : !o.goldenDir
            ? "no recording of production exists"
            : !o.prodUrl
              ? "no production URL is recorded"
              : "the plan has no selector for this component"
      }. Hand over without it.`,
      result("not measured: nothing to measure on"),
    ].join("\n");
  const { url: cand, key } = o.preview;
  const first = o.pages[0]?.path ?? "/";
  const pages = o.pages.slice(0, MAX_PAGES);
  // A folder of its own: what a brief names goes along to a joined computer, and the one all ports shared grew past what
  // a task may carry, so from then on that computer was given no port at all.
  const out = `${o.planDir}/qa/self-check/${slugOf(o.component)}`;
  const root = "'<your component's root on your side>'";
  const lines = [
    "## Self check: measure what you changed, then hand over",
    `Your preview: ${cand} (\`cand_url\`). It serves one commit, built for production. After each commit, run:`,
    `    parity preview up --dir ${o.planDir} --key ${q(key)}`,
    "It rebuilds that URL at your HEAD and answers `serving:` with the commit it serves. Exit 1 = your commit does not build or start: the log's end is printed, and it is yours to fix. With the machine full it waits for a place by itself: run it alone, never in a loop. Exit 2 = nothing is served, and it says what to do.",
    "",
    ...(o.selector
      ? [
          "1. Your component, mobile and desktop, production from the recording:",
          `    parity heatmap --golden ${o.goldenDir} --prod ${at(o.prodUrl, first)} --cand ${at(cand, first)} --selector ${q(o.selector)} --cand-selector ${root} --out-dir ${out}`,
          "   Its findings are your work list: each names the element, the property, production's value and yours. `[placement]` is your component's own box (x, width) against production's. `[placement, not judged]` is a shift from what sits above it, or a neighbour's margin: name it, leave it. A finding under `prodVaries.setAside` lies wholly inside a region where production differs from itself (another image or text of a banner that rotates): it is not yours, so do not correct it; name it in `remaining`.",
        ]
      : ["1. It has no element at load (it only shows when opened): step 3 measures it."]),
    `2. Every page it is on loads, mobile and desktop: no error status, no new console error, no blank page${o.pages.length > MAX_PAGES ? ` (the first ${MAX_PAGES} of ${o.pages.length}; QA judges the rest)` : ""}:`,
    ...pages.map(
      (p) =>
        `    parity probe --cand ${cand} --golden ${o.goldenDir} --page ${q(p.path)} --console --text`,
    ),
    ...(o.opens
      ? [
          `3. What opens from it, OPEN (${o.opens} opening(s) of production recorded open): the same trigger on your side, then its links in order, its levels, its box tree and how it closes:`,
          `    parity open-states compare --dir ${o.planDir} --cand ${cand} --only ${q(o.component)}`,
          "   A closed drawer on both sides says nothing. Exit 2 with `[cand]` = yours does not open (or has no trigger like production's): that is the first thing to fix, never a pass.",
        ]
      : []),
  ];
  const more = toolsFor(o, cand, first, root);
  if (more.length)
    lines.push(
      "",
      "Also, because this component calls for it (each answers one question):",
      ...more,
    );
  lines.push(
    "",
    "Fix what these name, at most two corrections, then hand over. Not pixel perfection: a difference that belongs to another component, to the page's height or to content that varies is named and left.",
    "Put what you measured in your PARITY_RESULT:",
    '`"selfCheck": {"measured": true, "verdict": "identical|differs|inconclusive", "corrections": <0-2>, "remaining": ["<each difference left, and why it is not this component\'s>"], "pages": [{"path": "<path>", "loads": true}]}`',
    "Each answer's first word is its result. From heatmap, `same` is `identical`, `different` is `differs`, `could not judge` and `error` (the page or the tool failed) are `inconclusive`, never a pass. Your check approves nothing: QA judges again on its own.",
  );
  return lines.join("\n");
}

/** The few commands that apply to THIS component, chosen by what the plan and the capture say about it. */
function toolsFor(o: SelfCheckInput, cand: string, first: string, root: string): string[] {
  const prod = o.prodUrl as string;
  const out: string[] = [];
  // Which element is it on each side, when the heatmap matches nothing on yours or more than one.
  out.push(
    `- Which element is it on each side: \`parity locate --golden ${o.goldenDir} --cand ${at(cand, first)} --label ${q(o.component)} --plan-dir ${o.planDir}\``,
  );
  const live = o.interactions ?? [];
  if (o.selector && live.some((i) => i.hasHoverRule || i.hasFocusRule || i.animation))
    out.push(
      `- Hover, focus and motion (prod has them on its elements; reads prod live): \`parity states --prod ${at(prod, first)} --cand ${at(cand, first)} --prod-selector ${q(o.selector as string)} --cand-selector ${root}\``,
    );
  const trigger = live.find((i) => i.e2eKey && OVERLAY_KEYS.has(i.e2eKey));
  if (trigger)
    out.push(
      `- Opening its panel must not move the page (prod's trigger is \`${trigger.selector}\`): \`parity overlay --url ${at(cand, first)} --trigger '<your trigger>'\``,
    );
  for (const kind of ["plp", "pdp"]) {
    const page = o.pages.find((p) => p.kind === kind);
    if (page)
      out.push(
        `- The ${kind === "plp" ? "listing" : "product page"}'s structure (cards, prices, facets / variants, buy button; reads prod live): \`parity inventory --kind ${kind} --cand ${cand} --prod ${prod} --page ${q(page.path)}\``,
      );
  }
  if (o.agent === "porter" && o.selector && o.benchRoute !== null)
    out.push(
      `- When no page of yours renders it yet (heatmap: 0 matches on your side), measure it alone, through the target's \`/__parity/bench\` route (skills/knowledge/parity/bench-harness.md): \`parity bench --component ${q(o.component)} --cand ${cand} --prod ${at(prod, first)} --prod-selector ${q(o.selector as string)}\``,
    );
  return out;
}

/** The component's entry of the newest capture that has it, in a file of its own: the bundle is megabytes. */
export function captureOf(
  dir: string,
  row: PlanComponent,
): { file: string; interactions: InteractionHint[] } | null {
  const runs = join(dir, "migrate");
  const names = [row.name, row.liveName ?? row.name].map(key);
  const dirs = [dir, ...(existsSync(runs) ? readdirSync(runs).map((d) => join(runs, d)) : [])];
  const found = dirs
    .flatMap((at) => {
      const bundle = readJson<MigrationBundle>(join(at, "manifest.json"));
      const seen = bundle?.components?.filter((c) => !c.synthetic) ?? [];
      // The bundle has no names of its own: the plan took each row's selector from it.
      const entry =
        seen.find((c) => row.selector && c.selector === row.selector) ??
        seen.find((c) => names.includes(key(c.role)));
      return bundle && entry ? [{ at, entry, when: String(bundle.timestamp) }] : [];
    })
    .sort((a, b) => a.when.localeCompare(b.when))
    .at(-1);
  if (!found) return null;
  const file = join(dir, "briefs", `port-${slugOf(row.name)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  const part = capturePart(found.at, found.entry, join(dir, "briefs", `port-${slugOf(row.name)}`));
  writeFileSync(file, JSON.stringify({ ...found.entry, paths_are_under: part }, null, 2));
  return { file, interactions: found.entry.interactions ?? [] };
}

/**
 * The component's part of a capture, in a folder of its own: each file its entry names under the capture, linked at
 * the same relative path, and the manifest's few fields a reader of the entry takes (`port-facts.ts`). The brief
 * names this folder and not the capture's: a task for a joined computer ships every file under a folder its brief
 * names (`shipBrief`), and the capture of a large store is ~90 MB of every component's pictures, sent again with each
 * task. Made anew each time and swapped in whole, so it never holds another capture's files; its manifest says it
 * is a part, so nothing reads it as the capture.
 */
function capturePart(at: string, entry: object, to: string): string {
  const root = resolve(at);
  const names = new Set<string>();
  // Every string of the entry that is a file under the capture, whatever field holds it: a field added later
  // still ships. An absolute one is shipped on its own already, a relative one only through this folder.
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v.length > 1024 || /[\n<]/.test(v) || isAbsolute(v)) return;
      const p = resolve(root, v);
      if (p.startsWith(root + sep) && statSync(p, { throwIfNoEntry: false })?.isFile())
        names.add(relative(root, p));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(entry);
  const tmp = `${to}.${process.pid}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  for (const n of names) {
    mkdirSync(dirname(join(tmp, n)), { recursive: true });
    try {
      linkSync(join(root, n), join(tmp, n));
    } catch {
      copyFileSync(join(root, n), join(tmp, n));
    }
  }
  const bundle = readJson<Partial<MigrationBundle>>(join(root, "manifest.json"));
  mkdirSync(tmp, { recursive: true });
  writeFileSync(
    join(tmp, "manifest.json"),
    JSON.stringify({
      part: `one component's files of the capture taken ${bundle?.timestamp ?? "at an unknown time"} (${names.size}), not the capture: its other components, pages and theme are not here`,
      ...{ url: bundle?.url, timestamp: bundle?.timestamp },
      ...{ viewport: bundle?.viewport, viewports: bundle?.viewports },
    }),
  );
  rmSync(to, { recursive: true, force: true });
  renameSync(tmp, to);
  return to;
}

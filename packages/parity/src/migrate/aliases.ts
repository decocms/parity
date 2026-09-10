/**
 * Label aliases derived from the plan.
 *
 * The diff tools pair nodes by structural path first and by a unique label
 * second (see `../diff/box-tree.ts`). The label pass is the one that works
 * across two different stacks, because the wrappers never agree but the
 * component identity usually survives — except that the two sides spell that
 * identity differently:
 *
 *   prod (deco)      data-manifest-key="site/sections/Hero/HeroBannerV2.tsx"
 *                    data-section="Hero/HeroBannerV2.tsx"
 *   cand (FastStore)  data-fs-section="HeroSlideshow"
 *
 * Nothing in the markup connects those three strings. `migration-plan.json`
 * does: the row's `name` is the cand-side component and its `file` is the
 * source path. So the plan the migration already commits is exactly the
 * translation table the diff was missing, and reading it turns a page of
 * `only in prod` / `only in cand` noise into paired nodes with numeric deltas.
 *
 * Every spelling maps to one canonical id (the plan's `name`). A spelling that
 * two rows both claim is dropped: a wrong pairing produces a confidently wrong
 * delta table, which is worse than an honest unpaired node.
 */

import type { MigrationPlan } from "./plan.ts";
import { loadPlan } from "./plan.ts";

/** Spelling → canonical component id. Absent key means "use the label as-is". */
export type LabelAliases = Map<string, string>;

/**
 * Path segments that carry no identity — they are where a framework puts
 * components, not which component this is. Stripped so `site/sections/X.tsx`
 * and `X.tsx` are the same spelling.
 */
const DIR_NOISE = new Set(["site", "src", "app", "components", "sections", "islands", "blocks"]);

/**
 * Every way a component's source file gets written into markup: the path as
 * given, with the framework directories stripped, the last two segments (deco
 * `data-section` values are usually `Dir/File.tsx`), the basename, and the
 * basename without its extension.
 */
function fileSpellings(file: string): string[] {
  const clean = file.replace(/^\.?\//, "");
  const segs = clean.split("/").filter(Boolean);
  const meaningful = segs.filter((s, i) => i === segs.length - 1 || !DIR_NOISE.has(s));
  const base = segs[segs.length - 1] ?? "";
  const stem = base.replace(/\.[jt]sx?$/, "");
  const out = [clean, meaningful.join("/"), base, stem];
  if (meaningful.length > 1) out.push(meaningful.slice(-2).join("/"));
  return out.filter(Boolean);
}

/**
 * Build the table. Both sides' spellings point at the plan's `name`, so a prod
 * label and a cand label that mean the same component canonicalise equal
 * without either side knowing about the other.
 */
export function buildLabelAliases(plan: MigrationPlan): LabelAliases {
  const claims = new Map<string, Set<string>>();
  const claim = (spelling: string, canonical: string) => {
    if (!spelling || spelling === canonical) return;
    const set = claims.get(spelling) ?? new Set<string>();
    set.add(canonical);
    claims.set(spelling, set);
  };

  for (const c of plan.components) {
    if (!c.name) continue;
    if (c.file) for (const s of fileSpellings(c.file)) claim(s, c.name);
    if (c.selector) claim(c.selector.replace(/^\[data-[a-z-]+=["']?|["']?\]$/g, ""), c.name);
  }

  const out: LabelAliases = new Map();
  for (const [spelling, canonicals] of claims) {
    const only = canonicals.size === 1 ? [...canonicals][0] : undefined;
    if (only) out.set(spelling, only);
  }
  return out;
}

/** Resolve one label. Unknown labels pass through unchanged. */
export function canonicalLabel(aliases: LabelAliases | undefined, label: string): string {
  return aliases?.get(label) ?? label;
}

/**
 * Load the table from a run dir. Returns an empty map (not null) when there is
 * no plan, so callers never branch: no plan means no aliases means the label
 * pass behaves exactly as it did before `--plan-dir` existed.
 */
export function loadLabelAliases(dir: string): { aliases: LabelAliases; plan: MigrationPlan | null } {
  const plan = loadPlan(dir);
  return { aliases: plan ? buildLabelAliases(plan) : new Map(), plan };
}

/**
 * What a command should say about `--plan-dir`. Shared so all three commands
 * report the table identically: silence would leave the reader unable to tell a
 * loaded table from a missing one, and the whole point of the table is that it
 * changes which nodes paired.
 */
export function resolveAliases(planDir?: string): { aliases: LabelAliases; note: string | null } {
  if (!planDir) return { aliases: new Map(), note: null };
  const { aliases, plan } = loadLabelAliases(planDir);
  if (!plan) {
    return { aliases, note: `no migration-plan.json in ${planDir} — label pairing unchanged` };
  }
  return {
    aliases,
    note: `plan aliases: ${aliases.size} spelling${aliases.size === 1 ? "" : "s"} from ${plan.components.length} component rows`,
  };
}

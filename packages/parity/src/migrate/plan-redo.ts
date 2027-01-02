/**
 * Redo the plan of a running migration from what is on disk (`parity plan redo`, the hub's "Refazer o plano").
 *
 * The plan on record may have been made before its rows came from the store's declared sections (or by the
 * detector, on a page the capture could not read). This rebuilds the rows from the recording of production, which
 * keeps each page's DOM and box tree at every viewport, or from a capture that read the declared sections, and
 * MERGES them into the plan on record. No visit to the store: when neither is on disk it says so and writes nothing.
 *
 * What the merge keeps, and why:
 *   - Every decision: a row `done`, `as-is`, `upgrade`, `skipped`, verified, with a reference or a note stays, under
 *     its own name (`mergePlanDecisions`). A declared row that has the name of a decided one takes its decision.
 *   - Pages keep their status, navigation, lease, board card and what closed them; only their rows change.
 *   - A guessed row nobody ported goes one of two ways. Its element inside a declared row's (a menu inside the
 *     header) is folded into that row (`foldedFrom`). With no section behind it, it stays as `vanished` with its
 *     reason, so the next reader sees what left and why instead of a row that silently disappeared.
 *     When that row is `done` by the run and no QA passed it, it goes back to `pending`: it was written without the
 *     folded part, and a finished row hiding work nobody did is how a store ships without its submenus.
 *   - Refused while an agent holds a page or the porting loop runs: their work is written against the rows on disk.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { emitEvent } from "../events.ts";
import { alive, withWriteLock } from "../hub/dir-lock.ts";
import { type LoadedRecording, loadCheckContext } from "../storage/capture-store.ts";
import type { MigratedPage } from "../types/migrate.ts";
import {
  type DeclaredPageInput,
  type PageCoverage,
  declaredPlan,
  pageCoverage,
} from "./declared-plan.ts";
import { declaredFromRecording } from "./declared-read.ts";
import { applyOpenStates } from "./open-states-plan.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  isExpired,
  key,
  loadPlan,
  mergePlanDecisions,
  savePlan,
  withDeclared,
} from "./plan.ts";
import { recordRowCaptures } from "./row-captures.ts";

/** What a redo would do, or did. */
export interface PlanRedo {
  /** Where the sections were read. */
  from: "recording" | "capture";
  /** Rows the plan on record did not have. */
  added: string[];
  /** Rows of the plan on record that stay (the decided ones among them keep their decision). */
  kept: string[];
  /** Guessed rows nobody ported that no section backs: they stay as `vanished`, with this reason. */
  removed: Array<{ name: string; reason: string }>;
  /** Guessed rows whose element is inside a declared row's: they are that row now. */
  folded: Array<{ name: string; into: string }>;
  /** Ported rows that are work again: what was folded into them was never written (`folded` says what). */
  reopened: string[];
  /** Plan pages read, and the ones that could not be (their rows stay as they were). */
  pages: { read: number; unread: Array<{ path: string; why: string }> };
  counts: {
    /** Declared sections over the pages read (distinct ids), and section instances. */
    sections: number;
    instances: number;
    rows: { before: number; after: number };
    /** Rows per page read: the least, the median, the most. */
    perPage: { before: [number, number, number]; after: [number, number, number] };
  };
  /** Per page read: how much of it the plan on record holds, and how much the redone plan holds. */
  coverage: Array<{ path: string; before: PageCoverage | null; after: PageCoverage | null }>;
  /** Set when an agent works: the redo is shown and not written. */
  blocked?: string;
  written: boolean;
  /**
   * Written from the recording: each declared row's capture at every recorded viewport (`row-captures.ts`), rows
   * given one, and viewports the recording could not place.
   */
  captures?: { written: number; skipped: number };
}

export type PlanRedoResult = PlanRedo | { unavailable: string };

/** An agent holding a page of the plan, or the porting loop: what the redo would pull rows from under. */
export function agentsAtWork(
  dir: string,
  plan: MigrationPlan | null,
  now = Date.now(),
): string | null {
  const held = (plan?.pages ?? []).filter((p) => p.claim && !isExpired(p.claim, now));
  if (held.length)
    return `${held.length} page(s) held by an agent (${held
      .slice(0, 3)
      .map((p) => p.path)
      .join(", ")})`;
  try {
    const lock = JSON.parse(readFileSync(join(dir, "porting.lock"), "utf8")) as {
      pid?: number;
      pst?: string;
    };
    if (lock.pid && alive(lock.pid, lock.pst || undefined)) return "the porting loop is running";
  } catch {
    // No lock, or one nobody can read: no loop holds it.
  }
  return null;
}

/** The capture dirs under `migrate/`, newest plan first: where a capture that read the declared sections is. */
function captureDeclared(
  dir: string,
  plan: MigrationPlan,
): { pages: DeclaredPageInput[]; unread: Array<{ path: string; why: string }> } | null {
  let host: string;
  try {
    host = new URL(plan.url).host;
  } catch {
    return null;
  }
  const file = join(dir, "migrate", host, "capture.json");
  if (!existsSync(file)) return null;
  let pages: MigratedPage[];
  try {
    pages = (JSON.parse(readFileSync(file, "utf8")) as { pages?: MigratedPage[] }).pages ?? [];
  } catch {
    return null;
  }
  const out: DeclaredPageInput[] = [];
  const unread: Array<{ path: string; why: string }> = [];
  for (const p of plan.pages) {
    const c = pages.find((x) => x.path === p.path);
    if (c?.declared?.length) out.push({ path: p.path, kind: p.kind, views: c.declared });
    else
      unread.push({
        path: p.path,
        why: c ? "its capture read no declared section" : "not in the capture",
      });
  }
  return out.length ? { pages: out, unread } : null;
}

/** Where a redo would read the sections from, or null when nothing on disk has them (no redo can be offered). */
export function redoSource(dir: string): PlanRedo["from"] | null {
  if (existsSync(join(dir, "golden", "context.json"))) return "recording";
  const plan = loadPlan(dir);
  return plan && captureDeclared(dir, plan) ? "capture" : null;
}

const spread = (xs: number[]): [number, number, number] => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? [s[0] as number, s[s.length >> 1] as number, s.at(-1) as number] : [0, 0, 0];
};

/** The rows of a plan page: its own, and the global ones every page has. */
const rowsOfPage = (plan: MigrationPlan, path: string): PlanComponent[] => {
  const page = plan.pages.find((p) => p.path === path);
  const own = new Set((page?.components ?? []).map(key));
  return plan.components.filter((c) => c.scope === "global" || own.has(key(c.name)));
};

interface Computed {
  redo: Omit<PlanRedo, "written" | "blocked">;
  plan: MigrationPlan;
}

function compute(
  previous: MigrationPlan,
  reading: { pages: DeclaredPageInput[]; unread: Array<{ path: string; why: string }> },
  from: PlanRedo["from"],
  at: string,
): Computed {
  const dp = declaredPlan(reading.pages);
  const fresh = withDeclared(structuredClone(previous), dp);
  const merged = mergePlanDecisions(fresh, structuredClone(previous));
  const plan = merged.plan;
  const had = new Set(previous.components.map((c) => key(c.name)));
  const now = new Set(plan.components.map((c) => key(c.name)));

  // Where each previous guessed row sits on the pages read: inside a declared row's element, or nowhere.
  const rowOfSection = new Map<string, string>();
  for (const p of dp.pages) for (const s of p.sections) if (s.row) rowOfSection.set(s.id, s.row);
  const intoOf = (row: PlanComponent): string | null => {
    if (!row.selector) return null;
    for (const p of reading.pages)
      for (const v of p.views) {
        const k = v.located?.[row.selector]?.key;
        if (!k) continue;
        const s = v.sections.find((x) => x.elements.some((e) => k === e || k.startsWith(`${e}>`)));
        const into = s ? rowOfSection.get(s.id) : undefined;
        if (into) return into;
      }
    return null;
  };
  const removed: PlanRedo["removed"] = [];
  const folded: PlanRedo["folded"] = [];
  for (const prev of previous.components) {
    if (now.has(key(prev.name))) continue;
    // A row made for what opens (a side menu, a minicart) is backed by its open recording, never by a section
    // declared on the page as it loads: `applyOpenStates` places it again after the redo.
    if (prev.opens?.some((o) => o.as === "row")) {
      plan.components.push(prev);
      continue;
    }
    const into = intoOf(prev);
    const target = into ? plan.components.find((c) => c.name === into) : undefined;
    if (target) {
      target.foldedFrom = [...new Set([...(target.foldedFrom ?? []), prev.name])];
      folded.push({ name: prev.name, into: target.name });
      continue;
    }
    // Only a row nobody decided reaches here: `mergePlanDecisions` kept every decided and every manual one.
    const reason = `${at.slice(0, 10)}: guessed from the page's HTML, and no section the store declares backs it; nobody ported it`;
    plan.components.push({
      ...prev,
      status: "vanished",
      statusSource: "reconcile",
      reference: {
        url: prev.reference?.url ?? "",
        selector: prev.reference?.selector ?? null,
        note: reason,
      },
    });
    removed.push({ name: prev.name, reason });
  }
  const reopened: string[] = [];
  for (const c of plan.components) {
    const more = folded.filter((f) => f.into === c.name).map((f) => f.name);
    const mine = c.status === "done" && c.statusSource !== "human" && c.verified?.verdict !== "pass";
    if (!more.length || !mine) continue;
    c.status = "pending";
    c.statusSource = "reconcile";
    c.reference ??= {
      url: "",
      selector: null,
      note: `${at.slice(0, 10)}: already written; keep it and add what it was written without: ${more.join(", ")}`,
    };
    reopened.push(c.name);
  }
  // A page's list names a folded or vanished row no more: its section's row stands for it.
  const gone = new Set([...folded.map((f) => key(f.name)), ...removed.map((r) => key(r.name))]);
  for (const p of plan.pages)
    if (p.components) p.components = p.components.filter((n) => !gone.has(key(n)));

  const readPaths = new Set(reading.pages.map((p) => p.path));
  const perPage = (pl: MigrationPlan) =>
    pl.pages
      .filter((p) => readPaths.has(p.path))
      .map((p) => rowsOfPage(pl, p.path).filter((c) => c.status !== "vanished").length);
  const coverage = reading.pages.map((p) => ({
    path: p.path,
    before: pageCoverage(
      p,
      rowsOfPage(previous, p.path).flatMap((c) => (c.selector ? [c.selector] : [])),
    ),
    after: dp.pages.find((x) => x.path === p.path)?.coverage ?? null,
  }));
  const ids = new Set(dp.pages.flatMap((p) => p.sections.map((s) => s.id)));
  return {
    plan,
    redo: {
      from,
      added: plan.components.filter((c) => !had.has(key(c.name))).map((c) => c.name),
      kept: plan.components
        .filter((c) => had.has(key(c.name)) && !removed.some((r) => r.name === c.name))
        .map((c) => c.name),
      removed,
      folded,
      reopened,
      pages: { read: reading.pages.length, unread: reading.unread },
      counts: {
        sections: ids.size,
        instances: dp.pages.reduce((n, p) => n + p.sections.length, 0),
        rows: {
          before: previous.components.filter((c) => c.status !== "vanished").length,
          after: plan.components.filter((c) => c.status !== "vanished").length,
        },
        perPage: { before: spread(perPage(previous)), after: spread(perPage(plan)) },
      },
      coverage,
    },
  };
}

/**
 * The redo of the plan in `dir` (a migration's `.parity/`): shown always, written only with `write` and when no
 * agent works. `recording` is injected by tests; the real one is `dir/golden`.
 */
export function redoPlan(
  dir: string,
  o: { write?: boolean; by?: string; now?: Date; recording?: LoadedRecording | null } = {},
): PlanRedoResult {
  const previous = loadPlan(dir);
  if (!previous?.pages.length) return { unavailable: "there is no plan with pages to redo" };
  const at = (o.now ?? new Date()).toISOString();
  const selectors = [
    ...new Set(previous.components.flatMap((c) => (c.selector ? [c.selector] : []))),
  ];
  let used: LoadedRecording | null = null;
  const read = ():
    | {
        reading: DeclaredPageInput[];
        unread: Array<{ path: string; why: string }>;
        from: PlanRedo["from"];
      }
    | { unavailable: string } => {
    let rec = o.recording;
    if (rec === undefined && existsSync(join(dir, "golden", "context.json"))) {
      try {
        rec = loadCheckContext(join(dir, "golden"));
      } catch {
        rec = null;
      }
    }
    if (rec) {
      const r = declaredFromRecording(rec, previous.pages, selectors);
      used = rec;
      if (r.pages.length) return { reading: r.pages, unread: r.unread, from: "recording" };
    }
    const c = captureDeclared(dir, previous);
    if (c) return { reading: c.pages, unread: c.unread, from: "capture" };
    return {
      unavailable: rec
        ? "the recording holds no page whose DOM names sections the store declares: this store's plan has nothing to be redone from"
        : "no recording of production and no capture that read the declared sections: record production (the golden step) or run the plan step again",
    };
  };
  const got = read();
  if ("unavailable" in got) return got;
  const first = compute(previous, { pages: got.reading, unread: got.unread }, got.from, at);
  const blocked = agentsAtWork(dir, previous);
  if (!o.write || blocked)
    return { ...first.redo, ...(blocked ? { blocked } : {}), written: false };

  let out: PlanRedo = { ...first.redo, written: false };
  withWriteLock(dir, () => {
    // Read again under the lock: the run loop writes leases and `closed` on the same file.
    const onDisk = loadPlan(dir);
    if (!onDisk) return;
    const again = agentsAtWork(dir, onDisk);
    if (again) {
      out = { ...first.redo, blocked: again, written: false };
      return;
    }
    const done = compute(onDisk, { pages: got.reading, unread: got.unread }, got.from, at);
    savePlan(dir, done.plan);
    out = { ...done.redo, written: true };
  });
  const rec = used as LoadedRecording | null;
  if (out.written && out.from === "recording" && rec) {
    const plan = loadPlan(dir);
    const c = plan ? recordRowCaptures(dir, plan, rec, got.reading) : null;
    if (c && !("unavailable" in c))
      out.captures = { written: c.written.length, skipped: c.skipped.length };
  }
  // The openings recorded open go back on their rows: the redone rows came from the pages as they load.
  if (out.written) applyOpenStates(dir);
  if (out.written)
    emitEvent(dir, "plan-redone", {
      by: o.by ?? "cli",
      from: out.from,
      added: out.added.length,
      kept: out.kept.length,
      removed: out.removed.length,
      folded: out.folded.length,
      reopened: out.reopened.length,
      rows: out.counts.rows,
    });
  return out;
}

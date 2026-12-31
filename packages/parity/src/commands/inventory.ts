import {
  type Finding,
  type PageInventory,
  describeInventory,
  diffInventory,
  emptyReason,
  readInventory,
  unreadablePage,
} from "../diff/page-inventory.ts";
import { launchBrowser } from "../engine/browser.ts";
import type { PageCapture, Viewport } from "../types/schema.ts";
import { Viewport as ViewportSchema } from "../types/schema.ts";
import { runWithConcurrency } from "../util/concurrency.ts";
import { isLocalhost } from "../util/localhost.ts";
import { type LiveArgs, type SideRead, liveSide, parseScroll, unreadable } from "./probe.ts";
import { type StoreInventoryFlags, storeInventoryCommand } from "./store-inventory.ts";

/**
 * `parity inventory --kind plp|pdp`: what a listing or product page is made of, per side and
 * viewport, and with both sides what differs structurally. The harness is `parity probe`'s
 * (`liveSide`: lean capture, fixed-depth scroll); the reading and the diff are
 * `diff/page-inventory.ts`.
 *
 * Exit: 0 read and nothing differs, 1 something differs, 2 could not read or compare (a side did not
 * answer, or a side holds nothing to inventory: zero cards is never "clean"). A finding wins over an
 * inconclusive read. One side only reads and exits 0, unless that side is empty.
 *
 * With no `--kind` it is the store's inventory instead (`store-inventory.ts`): one verb, because both
 * answer "what is this made of", one page or the whole store.
 */

export interface InventoryFlags extends Omit<StoreInventoryFlags, "prod" | "json"> {
  kind?: string;
  cand?: string;
  prod?: string;
  page?: string;
  viewports?: string;
  scroll?: string;
  ordered?: boolean;
  json?: boolean;
}

export interface InventoryDeps {
  live: (a: LiveArgs) => Promise<SideRead>;
  launch: () => Promise<LiveArgs["browser"]>;
}

type Side = "prod" | "cand";
const NO_MODES = {
  sections: false,
  links: false,
  images: false,
  text: false,
  console: false,
  requests: false,
  element: false,
  click: false,
};

export interface CellReport {
  prod?: PageInventory;
  cand?: PageInventory;
  /** Why a side could not be judged. */
  inconclusive: string[];
  findings: Finding[];
}

/** One page x viewport, from the two captures. Pure, so the fixtures need no browser. */
export function buildCell(
  kind: "plp" | "pdp",
  caps: { prod?: PageCapture; cand?: PageCapture },
  o: { ordered?: boolean; scrollFull?: boolean } = {},
): CellReport {
  const cell: CellReport = { inconclusive: [], findings: [] };
  const hostOf = (u: string): string[] => {
    try {
      return [new URL(u).host];
    } catch {
      return [];
    }
  };
  const ownHosts = [
    ...new Set(
      [caps.prod, caps.cand].flatMap((c) => (c ? [...hostOf(c.url), ...hostOf(c.finalUrl)] : [])),
    ),
  ];
  const full = { prod: false, cand: false };
  for (const side of ["prod", "cand"] as const) {
    const cap = caps[side];
    if (!cap) continue;
    const bad =
      unreadable({ from: "live", url: cap.url, cap, ms: 0 }) ??
      unreadablePage(cap.status, cap.html ?? "");
    const inv = bad ? null : readInventory(cap.html ?? "", kind, ownHosts);
    const why = bad ?? (inv ? emptyReason(inv) : null);
    if (why) cell.inconclusive.push(`${side}: ${why}`);
    else if (inv) {
      cell[side] = inv;
      // A pager page is the whole page; otherwise only a scroll to the end read the whole grid.
      full[side] = !!o.scrollFull || (inv.kind === "plp" && inv.pagination.mode === "pager");
    }
  }
  if (cell.prod && cell.cand) {
    cell.findings = diffInventory(cell.prod, cell.cand, {
      ordered: o.ordered,
      prodFull: full.prod,
      candFull: full.cand,
      candLocal: !!caps.cand && isLocalhost(caps.cand.finalUrl || caps.cand.url),
      inconclusive: cell.inconclusive,
    });
    const blank = (i: PageInventory) => i.kind === "pdp" && !i.price && i.buy.length === 0;
    if (blank(cell.prod) && blank(cell.cand))
      cell.inconclusive.push(
        "neither side has a price or buy button in the buy-box scope: the read found no product area, not a match",
      );
  }
  return cell;
}

export const exitOf = (cells: CellReport[]): number =>
  cells.some((c) => c.findings.length) ? 1 : cells.some((c) => c.inconclusive.length) ? 2 : 0;

const fail = (message: string, json?: boolean, code?: string): number => {
  console.log(
    json
      ? JSON.stringify({ ok: false, exit: 2, ...(code ? { code } : {}), error: message })
      : `inventory: ${code ? `${code}: ` : ""}${message}`,
  );
  return 2;
};

export async function inventoryCommand(
  flags: InventoryFlags,
  deps: InventoryDeps = { live: liveSide, launch: () => launchBrowser({ headless: true }) },
): Promise<number> {
  const kind = flags.kind;
  if (kind === undefined) return storeInventoryCommand(flags);
  if (kind !== "plp" && kind !== "pdp") return fail("--kind must be plp or pdp", flags.json);
  if (!flags.cand && !flags.prod) return fail("pass --cand and/or --prod", flags.json);
  if (!flags.page)
    return fail(
      "pass --page <path>[,<path>...] (a category for plp, a product for pdp)",
      flags.json,
    );
  for (const u of [flags.cand, flags.prod]) {
    try {
      if (u) new URL(u);
    } catch {
      return fail(`"${u}" is not a URL`, flags.json);
    }
  }
  const viewports: Viewport[] = [];
  for (const v of (flags.viewports ?? "mobile,desktop")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const r = ViewportSchema.safeParse(v);
    if (!r.success) return fail(`--viewports: "${v}" is not mobile, tablet or desktop`, flags.json);
    if (!viewports.includes(r.data)) viewports.push(r.data);
  }
  const scroll = parseScroll(flags.scroll);
  if ("error" in scroll) return fail(scroll.error, flags.json, "bad_scroll");
  const pages = flags.page
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (p.startsWith("/") ? p : `/${p}`));

  const jobs = pages.flatMap((page) =>
    viewports.flatMap((viewport) =>
      (["prod", "cand"] as Side[]).flatMap((side) => {
        const base = flags[side];
        return base ? [{ page, viewport, side, url: new URL(page, base).toString() }] : [];
      }),
    ),
  );
  const browser = await deps.launch();
  const reads = new Map<string, PageCapture>();
  const errors = new Map<string, string>();
  try {
    // Two contexts at a time: each is a full browser context with a scrolling page, and a
    // pages x viewports x sides fan-out all at once starves the very sides it is timing.
    await runWithConcurrency(jobs, 2, async (j) => {
      const key = `${j.page}|${j.viewport}|${j.side}`;
      try {
        const r = await deps.live({
          browser,
          url: j.url,
          side: j.side,
          viewport: j.viewport,
          scroll,
          modes: NO_MODES,
          flags: {},
          ancestors: 0,
          steps: [],
        });
        reads.set(key, r.cap);
      } catch (e) {
        errors.set(key, e instanceof Error ? e.message : String(e));
      }
    });
  } finally {
    await browser.close().catch(() => undefined);
  }

  const cells: Record<string, Record<string, CellReport>> = {};
  for (const page of pages) {
    cells[page] = {};
    for (const v of viewports) {
      const cell = buildCell(
        kind,
        { prod: reads.get(`${page}|${v}|prod`), cand: reads.get(`${page}|${v}|cand`) },
        { ordered: flags.ordered, scrollFull: scroll.kind === "full" },
      );
      for (const side of ["prod", "cand"] as const)
        if (flags[side] && !reads.has(`${page}|${v}|${side}`))
          cell.inconclusive.push(
            `${side}: no answer${errors.has(`${page}|${v}|${side}`) ? ` (${errors.get(`${page}|${v}|${side}`)})` : ""}`,
          );
      (cells[page] as Record<string, CellReport>)[v] = cell;
    }
  }
  const all = Object.values(cells).flatMap((p) => Object.values(p));
  const exit = exitOf(all);
  if (flags.json) {
    console.log(
      JSON.stringify({
        ok: exit === 0,
        exit,
        kind,
        compared: !!(flags.cand && flags.prod),
        pages: cells,
      }),
    );
    return exit;
  }
  for (const [page, byVp] of Object.entries(cells)) {
    for (const [vp, c] of Object.entries(byVp)) {
      console.log(`${page} [${vp}]`);
      for (const side of ["prod", "cand"] as const)
        if (c[side]) console.log(`  ${side}: ${describeInventory(c[side] as PageInventory)}`);
      for (const f of c.findings)
        console.log(`  ${f.severity.toUpperCase()} ${f.code}: ${f.message}`);
      for (const i of c.inconclusive) console.log(`  INCONCLUSIVE ${i}`);
      if (!c.findings.length && !c.inconclusive.length)
        console.log(c.prod && c.cand ? "  clean: no structural difference" : "  read");
    }
  }
  return exit;
}

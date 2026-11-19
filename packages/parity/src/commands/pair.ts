import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import type { Page } from "playwright";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { settlePage } from "../engine/collect.ts";
import {
  type PairMatch,
  type PairSignature,
  type PairSnapshot,
  matchSignature,
  signatureOf,
} from "../engine/pair.ts";
import type { Viewport } from "../types/schema.ts";
import { parseViewport } from "./section.ts";

/**
 * `parity pair` — given one element on one side, which element is it on the
 * other side?
 *
 * The cockpit answers this on a click; this is the same code (`engine/pair.ts`)
 * for an agent with no cockpit. `parity locate` finds a label on both sides;
 * this starts from an element you already have — the one a note is about, the
 * one a fixer changed — and names its counterpart with a selector that
 * survives a reload, so `parity section` compares the right two things.
 *
 * Refuses (exit 2) on no match or an ambiguous one, like `locate`: "could not
 * tell which" is an answer; the first of three look-alike cards is not.
 */

export interface PairOptions {
  prod: string;
  cand: string;
  selector: string;
  side: "prod" | "cand";
  viewport: string;
  wait: string;
  json?: boolean;
}

async function open(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  url: string,
  viewport: Viewport,
  waitMs: number,
): Promise<Page> {
  const ctx = await newContext(browser, { viewport });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  // No full-page scroll: it would move the element the signature points at.
  await settlePage(page, { waitMs, scroll: false });
  return page;
}

export async function pairCommand(opts: PairOptions): Promise<number> {
  const viewport = parseViewport(opts.viewport);
  if (!viewport) {
    console.error(chalk.red(`invalid viewport: ${opts.viewport} (use mobile|tablet|desktop)`));
    return 2;
  }
  const from = opts.side;
  const to = from === "prod" ? "cand" : "prod";
  const browser = await launchBrowser();
  try {
    const [src, dst] = await Promise.all([
      open(browser, opts[from], viewport, Number(opts.wait)),
      open(browser, opts[to], viewport, Number(opts.wait)),
    ]);
    // The functions travel as source: see the note at the top of engine/pair.ts.
    const sig = (await src.evaluate(
      `(${signatureOf.toString()})(${JSON.stringify(opts.selector)})`,
    )) as PairSignature | null;
    if (!sig) {
      return report(opts, from, null, null, `no element matches ${opts.selector} on ${from}`);
    }
    // Put the other page at the same document offset, so the positional
    // fallback's point lands on the equivalent place, not the page top.
    const top = Math.max(0, sig.snapshot.rect.y - 100);
    await dst.evaluate((y) => window.scrollTo(0, y), top);
    const point = { x: sig.point.x, y: 100 + Math.min(sig.snapshot.rect.height / 2, 40) };
    const match = (await dst.evaluate(
      `(() => { globalThis.__paritySignatureOf = ${signatureOf.toString()};
        return (${matchSignature.toString()})(${JSON.stringify({ words: sig.words, imageKey: sig.imageKey, size: sig.size, point })}); })()`,
    )) as PairMatch | null;
    if (!match) return report(opts, from, sig.snapshot, null, `no counterpart found on ${to}`);
    if (match.ambiguous > 0) {
      return report(
        opts,
        from,
        sig.snapshot,
        match,
        `${match.ambiguous + 1} elements on ${to} match equally — refusing to pick one`,
      );
    }
    return report(opts, from, sig.snapshot, match, null);
  } finally {
    await browser.close();
  }
}

function report(
  opts: PairOptions,
  from: "prod" | "cand",
  source: PairSnapshot | null,
  match: PairMatch | null,
  problem: string | null,
): number {
  const to = from === "prod" ? "cand" : "prod";
  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: !problem,
        problem,
        [from]: source,
        [to]: match?.snapshot ?? null,
        matchedBy: match?.by ?? null,
        ambiguous: match?.ambiguous ?? 0,
        hidden: match?.hidden ?? false,
      }),
    );
  } else {
    const box = (s: PairSnapshot | null | undefined) =>
      s ? chalk.dim(`${s.rect.width}×${s.rect.height} at (${s.rect.x}, ${s.rect.y})`) : "";
    if (source) console.log(`${from}  ${source.selector}  ${box(source)}`);
    if (match) {
      console.log(
        `${to}  ${match.snapshot.selector}  ${box(match.snapshot)}  ${chalk.dim(`by ${match.by}`)}`,
      );
    }
    if (problem) console.log(chalk.yellow(problem));
    else if (match?.hidden) {
      console.log(
        chalk.yellow(
          `only hidden elements match on ${to} (display:none / no box at this viewport) — the counterpart is not on screen`,
        ),
      );
    } else if (match?.by === "position") {
      console.log(chalk.yellow("matched by position only — verify it is the same element"));
    }
  }
  return problem ? 2 : 0;
}

/**
 * `parity section --task <dir>`: the pair, page and frame a cockpit task
 * recorded, as section arguments. QA verifying a note compares the element the
 * reviewer pointed at, at the size they saw it — instead of rediscovering
 * selectors (the first real QA spent four calls on it) at a preset width.
 */
export function sectionArgsFromTask(taskDir: string): {
  prod: string;
  cand: string;
  selector: string;
  candSelector: string;
  viewport: string;
  viewportSize?: { width: number; height: number };
} {
  const file = join(taskDir, "task.json");
  if (!existsSync(file)) throw new Error(`no task.json in ${taskDir}`);
  const task = JSON.parse(readFileSync(file, "utf8"));
  const ctxFile = join(taskDir, "context.json");
  const ctx = existsSync(ctxFile) ? JSON.parse(readFileSync(ctxFile, "utf8")) : {};
  const prodSel = task.side === "prod" ? task.selector : (ctx.prod?.selector ?? task.counterpart);
  const candSel = task.side === "cand" ? task.selector : (ctx.cand?.selector ?? task.counterpart);
  if (!prodSel || !candSel) {
    throw new Error(`task ${task.id} has no counterpart — run \`parity pair\` to find it first`);
  }
  const at = (base: string) => new URL(task.page, base).toString();
  const vp = (ctx[task.side] ?? ctx.prod ?? ctx.cand)?.viewport;
  return {
    prod: at(task.prodUrl),
    cand: at(task.candUrl),
    selector: prodSel,
    candSelector: candSel,
    viewport: task.device,
    ...(vp ? { viewportSize: { width: vp.width, height: vp.height } } : {}),
  };
}

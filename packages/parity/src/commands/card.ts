import { resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { CARD_KINDS, type CardKind, appendCard, readCard, renderEntry } from "../card/thread.ts";

export function cardLogCommand(
  component: string,
  opts: { dir: string; kind: string; text: string; agent?: string },
): number {
  if (!CARD_KINDS.includes(opts.kind as CardKind)) {
    console.error(chalk.red(`--kind must be one of ${CARD_KINDS.join(" | ")}, got "${opts.kind}"`));
    return 1;
  }
  if (!opts.text.trim()) {
    console.error(chalk.red("--text is empty"));
    return 1;
  }
  const dir = resolve(opts.dir);
  const e = appendCard(dir, component, { kind: opts.kind as CardKind, text: opts.text, agent: opts.agent });
  emitEvent(dir, "card-thread", { component, ...e });
  console.log(`${chalk.green("✓")} ${component}: ${e.kind}`);
  return 0;
}

export function cardLsCommand(
  component: string,
  opts: { dir: string; last: string; maxChars: string; json?: boolean },
): number {
  const entries = readCard(resolve(opts.dir), component, Number(opts.last), Number(opts.maxChars));
  if (opts.json) console.log(JSON.stringify({ component, entries }, null, 2));
  else console.log(entries.map(renderEntry).join("\n"));
  return 0;
}

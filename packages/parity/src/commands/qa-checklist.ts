import { readFileSync } from "node:fs";
import chalk from "chalk";
import {
  ITEM_STATUSES,
  type ItemStatus,
  SECTIONS,
  SECTION_LABEL,
  type Section,
  addItem,
  checklistFile,
  initChecklist,
  itemUrl,
  readChecklist,
  recordItem,
  suggestions,
} from "../qa/checklist.ts";

const list = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** `parity qa checklist init` — start (or top up) the QA checklist. Never overwrites a verdict. */
export function qaChecklistInitCommand(opts: {
  dir: string;
  cand?: string;
  prod?: string;
  home?: string;
  plp?: string;
  pdp?: string;
  search?: string;
  sections?: string;
  json?: boolean;
}): number {
  const sections = list(opts.sections) as Section[];
  const bad = sections.filter((s) => !SECTIONS.includes(s));
  if (bad.length) {
    console.error(chalk.red(`  ✖ --sections: unknown ${bad.join(", ")} (${SECTIONS.join(", ")})`));
    return 2;
  }
  try {
    const pages = {
      ...(opts.home ? { home: opts.home } : {}),
      ...(opts.plp ? { plp: opts.plp } : {}),
      ...(opts.pdp ? { pdp: opts.pdp } : {}),
      ...(opts.search ? { search: opts.search } : {}),
    };
    const r = initChecklist(opts.dir, { candUrl: opts.cand, prodUrl: opts.prod, pages, ...(sections.length ? { sections } : {}) });
    if (opts.json) {
      console.log(JSON.stringify({ file: checklistFile(opts.dir), added: r.added, kept: r.kept }));
      return 0;
    }
    console.log(chalk.bold(`  ${checklistFile(opts.dir)}`));
    console.log(`  ${r.added.length} item(ns) novo(s)${r.added.length ? `: ${r.added.join(", ")}` : ""}`);
    if (r.kept.length) console.log(chalk.dim(`  ${r.kept.length} item(ns) já existentes mantidos como estavam`));
    if (!opts.pdp || !opts.plp) console.log(chalk.yellow("  sem --plp/--pdp: os itens dessas páginas abrem a home; passe os paths para apontar para a página certa"));
    return 0;
  } catch (err) {
    console.error(chalk.red(`  ✖ ${(err as Error).message}`));
    return 2;
  }
}

/** `parity qa checklist add <id>` — one item no template knows about. */
export function qaChecklistAddCommand(
  id: string,
  opts: { dir: string; section: string; label: string; detail?: string; path?: string; json?: boolean },
): number {
  if (!SECTIONS.includes(opts.section as Section)) {
    console.error(chalk.red(`  ✖ --section: ${SECTIONS.join(" | ")}`));
    return 2;
  }
  try {
    const i = addItem(opts.dir, { id, section: opts.section as Section, label: opts.label, detail: opts.detail, path: opts.path });
    console.log(opts.json ? JSON.stringify(i) : `  ${i.id}: ${i.status} (${SECTION_LABEL[i.section]})`);
    return 0;
  } catch (err) {
    console.error(chalk.red(`  ✖ ${(err as Error).message}`));
    return 2;
  }
}

/** `parity qa checklist list` — every item by section, its status, the suggestion and the link. */
export function qaChecklistListCommand(opts: { dir: string; output?: string; json?: boolean }): number {
  const read = readChecklist(opts.dir);
  if (read.state === "none") {
    console.log(opts.json ? JSON.stringify({ state: "none" }) : "  nenhuma checklist ainda: parity qa checklist init --cand <url> --prod <url> --plp <path> --pdp <path>");
    return 0;
  }
  if (read.state === "invalid") {
    console.error(chalk.red(`  ✖ ${read.reason}`));
    return 2;
  }
  const { checklist } = read;
  const sugg = suggestions(checklist.items, opts.dir, opts.output);
  if (opts.json) {
    console.log(JSON.stringify({ state: "ok", ...checklist, items: checklist.items.map((i) => ({ ...i, url: itemUrl(i, checklist.candUrl), suggestion: sugg[i.id] })) }));
    return 0;
  }
  const color: Record<ItemStatus, (s: string) => string> = { todo: chalk.dim, partial: chalk.yellow, done: chalk.green, fail: chalk.red, blocked: chalk.yellow };
  for (const section of SECTIONS) {
    const items = checklist.items.filter((i) => i.section === section);
    if (!items.length) continue;
    console.log(chalk.bold(`\n  ${SECTION_LABEL[section]}`));
    for (const i of items) {
      const s = sugg[i.id];
      const hint = s ? (s.state === "ok" ? chalk.green(" · check: ok") : s.state === "fail" ? chalk.red(" · check: com achados") : chalk.dim(" · check: não medido")) : "";
      console.log(`  ${color[i.status](i.status.padEnd(8))} ${i.id.padEnd(26)} ${i.label}${hint}`);
      if (i.note) console.log(chalk.dim(`           nota: ${i.note}`));
    }
  }
  const done = checklist.items.filter((i) => i.status === "done").length;
  console.log(chalk.dim(`\n  ${done} de ${checklist.items.length} feito(s)${read.legacy ? " · lido de qa/manual.json (o próximo registro grava qa/checklist.json)" : ""}`));
  return 0;
}

/** `parity qa checklist record <id>` — a person's verdict, with evidence files. */
export function qaChecklistRecordCommand(
  id: string,
  opts: { dir: string; status: string; note?: string; evidence?: string[]; side?: string; by?: string; json?: boolean },
): number {
  if (!ITEM_STATUSES.includes(opts.status as ItemStatus)) {
    console.error(chalk.red(`  ✖ --status: ${ITEM_STATUSES.join(" | ")}`));
    return 2;
  }
  const side: "prod" | "cand" | "device" | undefined =
    opts.side === "prod" || opts.side === "cand" || opts.side === "device" ? opts.side : undefined;
  try {
    const evidence = (opts.evidence ?? []).map((p) => ({ name: p, bytes: readFileSync(p), ...(side ? { side } : {}) }));
    const i = recordItem(opts.dir, id, { status: opts.status as ItemStatus, note: opts.note, by: opts.by ?? process.env.PARITY_AGENT, evidence });
    if (opts.json) console.log(JSON.stringify(i));
    else console.log(`  ${i.id}: ${i.status}${i.evidence.length ? ` · ${i.evidence.length} evidência(s)` : ""}${i.attests && i.status === "done" ? ` · atesta "${i.attests}" no readiness` : ""}`);
    return 0;
  } catch (err) {
    console.error(chalk.red(`  ✖ ${(err as Error).message}`));
    return 2;
  }
}

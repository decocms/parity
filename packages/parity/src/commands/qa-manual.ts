import { readFileSync } from "node:fs";
import chalk from "chalk";
import { MANUAL_STATUSES, type ManualStatus, caseUrl, initManual, manualFile, readManual, recordManual } from "../qa/manual.ts";

/** `parity qa manual init` — start (or top up) the device checklist. Never overwrites a verdict. */
export function qaManualInitCommand(opts: { dir: string; cand?: string; prod?: string; home?: string; plp?: string; pdp?: string; json?: boolean }): number {
  try {
    const pages = { ...(opts.home ? { home: opts.home } : {}), ...(opts.plp ? { plp: opts.plp } : {}), ...(opts.pdp ? { pdp: opts.pdp } : {}) };
    const r = initManual(opts.dir, { candUrl: opts.cand, prodUrl: opts.prod, pages });
    if (opts.json) {
      console.log(JSON.stringify({ file: manualFile(opts.dir), added: r.added, kept: r.kept }));
      return 0;
    }
    console.log(chalk.bold(`  ${manualFile(opts.dir)}`));
    console.log(`  ${r.added.length} caso(s) novo(s)${r.added.length ? `: ${r.added.join(", ")}` : ""}`);
    if (r.kept.length) console.log(chalk.dim(`  ${r.kept.length} caso(s) já existentes mantidos como estavam`));
    if (!opts.pdp || !opts.plp) console.log(chalk.yellow("  sem --plp/--pdp: os casos dessas páginas abrem a home; passe os paths para apontar para a página certa"));
    return 0;
  } catch (err) {
    console.error(chalk.red(`  ✖ ${(err as Error).message}`));
    return 2;
  }
}

/** `parity qa manual list` — every case, its status and the link to open on the phone. */
export function qaManualListCommand(opts: { dir: string; json?: boolean }): number {
  const read = readManual(opts.dir);
  if (read.state === "none") {
    console.log(opts.json ? JSON.stringify({ state: "none" }) : "  nenhum roteiro ainda: parity qa manual init --cand <url> --plp <path> --pdp <path>");
    return 0;
  }
  if (read.state === "invalid") {
    console.error(chalk.red(`  ✖ ${manualFile(opts.dir)} inválido: ${read.reason}`));
    return 2;
  }
  const { checklist } = read;
  if (opts.json) {
    console.log(JSON.stringify({ state: "ok", ...checklist, cases: checklist.cases.map((c) => ({ ...c, url: caseUrl(c, checklist.candUrl) })) }));
    return 0;
  }
  const color: Record<ManualStatus, (s: string) => string> = { pending: chalk.dim, pass: chalk.green, fail: chalk.red, blocked: chalk.yellow };
  for (const c of checklist.cases) {
    console.log(`  ${color[c.status](c.status.padEnd(8))} ${chalk.bold(c.id.padEnd(18))} ${c.title}`);
    const url = caseUrl(c, checklist.candUrl);
    if (url) console.log(chalk.dim(`           ${url}`));
    if (c.note) console.log(chalk.dim(`           nota: ${c.note}`));
  }
  const done = checklist.cases.filter((c) => c.status === "pass" || c.status === "fail").length;
  console.log(chalk.dim(`\n  ${done} de ${checklist.cases.length} executado(s)`));
  return 0;
}

/** `parity qa manual record <id>` — a person's verdict, with evidence files. */
export function qaManualRecordCommand(id: string, opts: { dir: string; status: string; note?: string; evidence?: string[]; by?: string; json?: boolean }): number {
  if (!MANUAL_STATUSES.includes(opts.status as ManualStatus)) {
    console.error(chalk.red(`  ✖ --status: ${MANUAL_STATUSES.join(" | ")}`));
    return 2;
  }
  try {
    const evidence = (opts.evidence ?? []).map((p) => ({ name: p, bytes: readFileSync(p) }));
    const c = recordManual(opts.dir, id, { status: opts.status as ManualStatus, note: opts.note, by: opts.by ?? process.env.PARITY_AGENT, evidence });
    if (opts.json) console.log(JSON.stringify(c));
    else console.log(`  ${c.id}: ${c.status}${c.evidence.length ? ` · ${c.evidence.length} evidência(s)` : ""}`);
    return 0;
  } catch (err) {
    console.error(chalk.red(`  ✖ ${(err as Error).message}`));
    return 2;
  }
}

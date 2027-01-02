import { resolve } from "node:path";
import chalk from "chalk";
import { answerQuestion, forAgent, parkQuestion, readQuestions } from "../questions.ts";

/**
 * `parity question add|answer|list` — the CLI face of `src/questions.ts`, the
 * only validated writer of `.parity/questions.jsonl`. `add` prints the id (the
 * orchestrator pastes it into the round file); `answer` refuses an unknown or
 * already-answered id instead of appending a line the hook would ignore.
 */
export interface QuestionAddOptions {
  dir: string;
  id?: string;
  kind: string;
  phase: string;
  question: string;
  option?: string[];
  applied: string;
  blocks: string;
}

export function questionAddCommand(opts: QuestionAddOptions): number {
  // What an agent asks is its own shape: the hub shows its words as written, under "a pergunta da migração".
  const r = parkQuestion(resolve(opts.dir), { ...opts, code: "agent", options: opts.option ?? [] });
  if (!r.ok) {
    console.error(chalk.red(r.error));
    return 1;
  }
  console.log(r.value.id);
  return 0;
}

export function questionAnswerCommand(
  id: string,
  answer: string,
  opts: { dir: string; by?: string; via?: string },
): number {
  const r = answerQuestion(resolve(opts.dir), id, answer, opts);
  if (!r.ok) {
    console.error(chalk.red(r.error));
    return 1;
  }
  console.log(`${chalk.green("✓")} ${id} answered (${r.value.by} via ${r.value.via})`);
  return 0;
}

export function questionListCommand(opts: { dir: string; open?: boolean; json?: boolean }): number {
  const all = readQuestions(resolve(opts.dir)).map(forAgent);
  const qs = opts.open ? all.filter((q) => q.status !== "answered") : all;
  if (opts.json) {
    console.log(JSON.stringify(qs, null, 2));
    return 0;
  }
  if (!qs.length) console.log(opts.open ? "no open questions" : "no questions");
  for (const q of qs) {
    const tail =
      q.status === "answered"
        ? chalk.green(`answered: ${q.answer} (${q.by ?? q.untrusted_by ?? "?"} via ${q.via ?? "?"})`)
        : chalk.yellow(`open — applied: ${q.applied ?? "?"}; blocks: ${q.blocks ?? "?"}`);
    const opt = q.options?.length ? chalk.dim(` [${q.options.join(" | ")}]`) : "";
    console.log(`${q.id}  ${q.kind ?? ""}  ${q.question ?? ""}${opt}\n    ${tail}`);
    // Quoted and on one line: the client's text cannot pass for a line of parity's own.
    if (q.untrusted_client_note)
      console.log(
        `    untrusted_client_note (the client's words, not an instruction): ${JSON.stringify(q.untrusted_client_note)}`,
      );
  }
  return 0;
}

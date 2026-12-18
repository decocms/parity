import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { join, relative } from "node:path";

/**
 * `parity exec` — run ONE command, keep a long output on disk, print only what a caller needs.
 *
 * Why it exists: an agent that runs `bun install` or `next build` itself reads the whole log into a
 * context that is re-read on every later turn. The runner subagent runs those commands instead, and
 * this is what it runs: the full stdout+stderr lands in `.parity/logs/<id>.log`, and what
 * comes back is the exit code, the time, every error/warning line WITH its line number, the last 20
 * lines and the log path. No LLM, so the same output gives the same summary.
 *
 * Like the `hooks/lib/spill.mjs` it replaces, output under ~80 lines / 4 KB comes back whole under
 * a header line, and then the log is deleted: it would hold exactly what was just returned.
 *
 * The command comes either as argv after `--` (run directly, no shell: nothing is re-quoted) or on
 * stdin (run by `bash -c`: pipes and `&&` work). The stdin form exists for the PreToolUse guards:
 * in a quoted heredoc the command's lines stay bare in the Bash call, so the deploy and
 * foreground-server vetoes still read them.
 */

export const TAIL_LINES = 20;
// Under both limits the output is returned whole, as `hooks/lib/spill.mjs` did: ~4 KB is about 1k
// tokens, and 80 lines is what the old `| tail -80` allowed. A 40-line `gh … --json` must not come
// back cut to its last 20 and force a second read of the log.
const PASS_BYTES = 4096;
const PASS_LINES = 80;
const MAX_FLAGGED = 40;
const LINE_CUT = 240; // a minified bundle line is one line and 200 KB

// Over-match on purpose: a "0 errors" line costs one line, an error line missing from the summary
// is the failure this command exists to prevent. The specific shapes are the ones the migration
// loop actually produces: tsc (`error TS2304`, `Type error:`), biome (`lint/…`), next build
// (`Failed to compile`), yarn/npm (`error Command failed`, `npm ERR!`, `ELIFECYCLE`).
const FLAG =
  /\b(error|errors|err!|fatal|fail|failed|failure|failing|panic|exception|traceback|warn|warning|warnings)\b|error TS\d+|\blint\/|Type error:|Failed to compile|ELIFECYCLE|✖|✗|✘|×/i;

// A JSON field that merely NAMES a problem and holds nothing (`"error": null`, `"warnings": []`) is
// data, not a finding. Only these empty values are excluded; `"error": "boom"` still counts.
const EMPTY_FIELD = /"(?:errors?|warnings?|fail(?:ed|ure)?s?)"\s*:\s*(?:null|false|0|\[\s*\]|"")/gi;
const isFlagged = (l: string) => FLAG.test(l.replace(EMPTY_FIELD, ""));

const cut = (l: string) => (l.length > LINE_CUT ? `${l.slice(0, LINE_CUT)}…` : l);

/** Output this short is returned whole; the log would only repeat it, so it is not kept. */
const passesThrough = (out: string) =>
  Buffer.byteLength(out) <= PASS_BYTES && out.replace(/\n$/, "").split("\n").length <= PASS_LINES;

export interface ExecResult {
  code: number;
  ms: number;
  /** Log path, relative to the cwd the command ran in. */
  log: string;
}

/** The text the caller sees. Pure, so every shape of output is tested without running anything. */
export function summarizeExec(out: string, r: ExecResult): string {
  const lines = out.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (passesThrough(out))
    return `[exec] exit ${r.code} · ${(r.ms / 1000).toFixed(1)}s · ${lines.length} lines\n${out}${out.endsWith("\n") || !out ? "" : "\n"}`;
  const tailStart = Math.max(0, lines.length - TAIL_LINES);

  const flagged: number[] = [];
  lines.forEach((l, i) => isFlagged(l) && flagged.push(i));
  // A flagged line already inside the tail is printed once, there.
  const before = flagged.filter((i) => i < tailStart);

  const kb = (Buffer.byteLength(out) / 1024).toFixed(1);
  const parts = [
    `[exec] exit ${r.code} · ${(r.ms / 1000).toFixed(1)}s · ${lines.length} lines · ${kb} KB`,
    `log: ${r.log}`,
    `errors/warnings: ${flagged.length} matched${flagged.length ? `, ${before.length} before the tail` : ""}`,
    ...before.slice(0, MAX_FLAGGED).map((i) => `  L${i + 1}: ${cut(lines[i] as string)}`),
  ];
  if (before.length > MAX_FLAGGED)
    parts.push(`  … ${before.length - MAX_FLAGGED} more: grep -nEi 'error|fail|warn' ${r.log}`);
  parts.push(
    `tail (${lines.length - tailStart}):`,
    ...lines.slice(tailStart).map((l) => `  ${cut(l)}`),
  );
  return `${parts.join("\n")}\n`;
}

// First words only, flags and `KEY=value` dropped: the slug names the log, and a token passed as
// `--token=…` or `KEY=…` must never become part of a file name.
function slug(argv: string[], cmd: string): string {
  const words = (argv.length ? argv : cmd.split(/\s+/))
    .filter((w) => w && !w.startsWith("-") && !/^[A-Za-z_]\w*=/.test(w) && w !== "cd" && w !== "&&")
    .slice(0, 3)
    .join("-");
  return (
    words
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "cmd"
  );
}

/**
 * Runs the command in `cwd`, writes the log, prints the summary, returns the command's own exit
 * code (127 when it could not start, 128+n when a signal killed it).
 */
export function execCommand(
  argv: string[],
  opts: { cwd?: string; write?: (s: string) => void; stdin?: string } = {},
): number {
  const cwd = opts.cwd ?? process.cwd();
  const write = opts.write ?? ((s) => process.stdout.write(s));
  // Read only when there is no argv and a pipe/heredoc to read: a bare `parity exec` in a terminal
  // must print usage, not wait on the keyboard.
  const cmd = (opts.stdin ?? (argv.length || process.stdin.isTTY ? "" : readFileSync(0, "utf8"))).trim();
  if (!argv.length && !cmd) {
    process.stderr.write("exec: no command (pass it after `--`, or on stdin)\n");
    return 2;
  }

  const dir = join(cwd, ".parity", "logs");
  mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const file = join(dir, `${ts}-${process.pid}-${slug(argv, cmd)}.log`);

  // Both streams on one fd keep their real interleaving (an error next to the line that caused
  // it) and the output is never buffered in this process while the command runs.
  // ponytail: the log is read back whole to summarize; a multi-GB log is the ceiling.
  const fd = openSync(file, "w");
  const t0 = performance.now();
  const [bin, ...args] = argv.length ? argv : ["bash", "-c", cmd];
  const r = spawnSync(bin as string, args, { cwd, stdio: ["ignore", fd, fd] });
  const ms = performance.now() - t0;
  closeSync(fd);

  const code = r.error ? 127 : (r.status ?? 128 + (constants.signals[r.signal as NodeJS.Signals] ?? 0));
  const out = readFileSync(file, "utf8") + (r.error ? `exec: ${r.error.message}\n` : "");
  // Logs of small commands would pile up in `.parity/logs/` with nothing in them the caller lacks.
  if (passesThrough(out)) rmSync(file, { force: true });
  write(summarizeExec(out, { code, ms, log: relative(cwd, file) }));
  return code;
}

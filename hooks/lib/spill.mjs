#!/usr/bin/env node
// Runs ONE shell command and keeps its output out of the caller's context.
//
// Every runner reply is re-read by the orchestrator on every later turn, so a
// 3 000-line build log pasted once is paid for on every turn after it. `| tail -80`
// was the old guard, and it had two faults: it cut the head (where a build's first,
// real error usually is) and it lost the rest for good. Here the full stdout+stderr
// always lands in a file; small output is printed as it is, large output becomes a
// summary with the path, and the caller greps the file when it needs more.
//
//   node spill.mjs <<'PARITY_CMD'
//   <command, verbatim>
//   PARITY_CMD
//
// The command comes on stdin (a quoted heredoc), not as an argument: nothing in it
// needs escaping, and its lines stay bare in the Bash call, so the PreToolUse guards
// (deploys, foreground servers, unbounded waits) still read them. Arguments after
// `--` are joined and used instead when given. Exit code is the command's own.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import { constants } from "node:os";
import { redact } from "./redact.mjs";

// One threshold, both halves. ~4 KB is about 1k tokens — a reply that size re-read
// on every later turn is already the noisiest thing in an orchestrator's context.
// 80 lines is the budget the old `| tail -80` gave, so nothing that used to come back
// whole stops coming back whole. Over EITHER one, the output is spilled.
const MAX_BYTES = 4096;
const MAX_LINES = 80;

const HEAD = 10;
const TAIL = 30; // build errors and test summaries land at the end
const MAX_FLAGGED = 40;
const LINE_CUT = 240; // a minified bundle line is one line and 200 KB

// Over-match on purpose: a "0 errors" line in the summary costs a line, an error
// line missing from it is the failure this file exists to prevent.
const FLAG = /\b(error|errors|err!|fatal|fail|failed|failure|failing|panic|exception|traceback|warn|warning|warnings)\b|✗|✘|×/i;

const cut = (l) => (l.length > LINE_CUT ? `${l.slice(0, LINE_CUT)}…` : l);

function slug(cmd) {
  return (
    redact(cmd)
      .toLowerCase()
      .replace(/^\s*cd\s+\S+\s*&&\s*/, "") // `cd <dir> && bun run build` → bun-run-build
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "cmd"
  );
}

/** Text the caller sees for `out`, the full output already written at `file`. */
function summarize(out, code, file) {
  const lines = out.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (Buffer.byteLength(out) <= MAX_BYTES && lines.length <= MAX_LINES) return { spilled: false, text: out };

  const flagged = [];
  lines.forEach((l, i) => FLAG.test(l) && flagged.push(`  L${i + 1}: ${cut(l)}`));
  const shown = (from, to) => lines.slice(from, to).map((l) => `  ${cut(l)}`);
  const kb = (Buffer.byteLength(out) / 1024).toFixed(1);
  const parts = [
    `[spill] exit ${code} · ${lines.length} lines · ${kb} KB — full output: ${file}`,
    `errors/warnings (${flagged.length}):`,
    ...(flagged.length ? flagged.slice(0, MAX_FLAGGED) : ["  none matched"]),
  ];
  if (flagged.length > MAX_FLAGGED)
    parts.push(`  … ${flagged.length - MAX_FLAGGED} more: grep -nEi 'error|fail|warn' ${file}`);
  parts.push(`head (${HEAD}):`, ...shown(0, HEAD), `tail (${TAIL}):`, ...shown(Math.max(HEAD, lines.length - TAIL)));
  return { spilled: true, text: `${parts.join("\n")}\n` };
}

function main() {
  const dash = process.argv.indexOf("--");
  const cmd = dash >= 0 ? process.argv.slice(dash + 1).join(" ") : readFileSync(0, "utf8");
  if (!cmd.trim()) {
    process.stderr.write("spill: no command (pass it on stdin, or after --)\n");
    process.exit(2);
  }

  const dir = join(process.cwd(), ".parity", "spill");
  mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const file = join(dir, `${ts}-${process.pid}-${slug(cmd)}.log`);

  // Both streams on one fd keeps their real interleaving (an error next to the line
  // that caused it) and never buffers the output in this process.
  // ponytail: the file is read back whole to summarize; a multi-GB log is the ceiling.
  const fd = openSync(file, "w");
  const r = spawnSync("bash", ["-c", cmd], { stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const code = r.error ? 127 : (r.status ?? 128 + (constants.signals[r.signal] ?? 0));
  const out = readFileSync(file, "utf8") + (r.error ? `spill: ${r.error.message}\n` : "");

  const { spilled, text } = summarize(out, code, relative(process.cwd(), file));
  if (!spilled) rmSync(file, { force: true });
  process.stdout.write(text);
  process.exit(code);
}

main();

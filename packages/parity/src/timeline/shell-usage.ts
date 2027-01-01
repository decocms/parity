/**
 * One shell call of an agent → what it ran, by NAME: the parity commands in it, the programs, what the agent did by
 * hand instead, and the purpose its output served. The reader of `tool-usage.ts`, and of `namedCommands` below,
 * which reads the `parity …` an agent file or a brief tells an agent to run.
 *
 * The shell is read by the dispatch policy's own parser and launcher reading (`dispatch-shell.ts`,
 * `programWords`), never by a pattern of this file: a `.parity/` in a path, a `parity probe` inside a quoted text
 * (`echo "…"`, `grep "parity probe"`) and a word after `--help` are not calls, and the parser already knows why.
 *
 * `values` are the call's arguments, kept to compare two calls ("the same target") inside the ledger reader.
 * Nothing here returns them to a report: no command text, URL or path leaves the ledger from this file (the hub's
 * samples of a call, `tool-usage.ts`, are read from the ledger there, redacted).
 */
import { programName, programWords } from "../hub/dispatch-policy.ts";
import { type ShellCommand, type Word, parseShell } from "../hub/dispatch-shell.ts";
import { leadingWords } from "./registry.ts";

export type HandKind =
  | "browser-script"
  | "own-parser"
  | "script-file"
  | "fetch"
  | "gh"
  | "git"
  | "grep";

/**
 * What the output of a call was for. `read-code` is work, not waste: the report keeps it apart. A script of its own
 * is split by what its code does: reading production (HTML, CSS, JS, images), measuring, or neither read
 * (`measure-script`, the older key, kept for the reports that already carry it). A file written by the shell
 * (`cat > src/x.tsx <<EOF`) is how an agent writes the target's code: `write-code`, not a script made by hand.
 */
export type Purpose =
  | "parity"
  | "parity-help"
  | "read-production"
  | "measure"
  | "measure-script"
  | "write-code"
  | "fetch-store"
  | "git-gh"
  | "build-test"
  | "read-code"
  | "other";

export interface ParityCall {
  /** The words after `parity` up to the first option: resolved against the registry later. */
  words: string[];
  /** `--help`, `-h` or `parity help …`: a read of the manual, not a use. */
  help: boolean;
  /** Ran inside `parity exec` (its heredoc or its `--`). */
  viaExec: boolean;
  /** Its arguments, to tell "the same target" apart. Never reported. */
  values: string[];
}

export interface ShellRead {
  /** The parser refused it, or a heredoc fed to `parity exec` is only known to the shell. */
  unreadable: boolean;
  parity: ParityCall[];
  /** Every program, in order (`cd` and keywords left out). */
  programs: string[];
  hand: HandKind[];
  purpose: Purpose;
  /** Files it reads and URLs it fetches, to find the same one read by several agents. Never reported. */
  targets: string[];
  /** Inline code and script operands, to tell whether a script was about a parity call's target. Never reported. */
  code: string[];
  /** Files the shell itself writes (`cat > f`, `tee f`, `echo … > f`), outside scratch folders. */
  writesFiles: string[];
}

const INTERPRETERS = new Set(["node", "bun", "deno", "tsx", "perl", "ruby"]);
const isInterpreter = (n: string) => INTERPRETERS.has(n) || n.startsWith("python");
/** Flags that hand an interpreter its code inline. */
const INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "-E"]);
const BROWSER_WORDS = ["playwright", "puppeteer", "chromium", "webdriver"];
const GREP = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const READERS = new Set([
  "cat",
  "head",
  "tail",
  "sed",
  "awk",
  "less",
  "find",
  "ls",
  "wc",
  "tree",
  "jq",
  "diff",
  "file",
  "stat",
  "nl",
  "sort",
  "uniq",
  "cut",
  ...GREP,
]);
/** Readers whose operands are the files they read. */
const FILE_READERS = new Set(["cat", "head", "tail", "less", "nl", "wc"]);
const BUILDERS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "bunx",
  "tsc",
  "vitest",
  "jest",
  "biome",
  "eslint",
  "prettier",
  "next",
  "vite",
  "make",
  "deno",
]);
/** A filter after a parity command in the same call: the agent kept only part of what it printed. */
export const FILTERS = new Set(["head", "tail", "grep", "rg", "jq", "sed", "awk", "cut", "wc"]);

const texts = (ws: Word[]) => ws.map((w) => w.text);
const isUrl = (s: string) => /^https?:\/\//i.test(s);
const hostOf = (s: string) => {
  try {
    return new URL(s).hostname;
  } catch {
    return "";
  }
};

function emptyRead(): ShellRead {
  return {
    unreadable: false,
    parity: [],
    programs: [],
    hand: [],
    purpose: "other",
    targets: [],
    code: [],
    writesFiles: [],
  };
}

/** Read one Bash call. Never throws: what cannot be read is `unreadable`, and still counted as a call. */
export function readShell(command: string): ShellRead {
  const out = emptyRead();
  let commands: ShellCommand[];
  try {
    commands = parseShell(command);
  } catch {
    out.unreadable = true;
    return out;
  }
  walk(commands, out, false);
  out.purpose = purposeOf(out);
  out.hand = [...new Set(out.hand)];
  return out;
}

function walk(commands: ShellCommand[], out: ShellRead, viaExec: boolean): void {
  for (const c of commands) {
    const words = programWords(c.words);
    if (!words.length) continue;
    const name = programName(words[0]);
    if (name === "cd" || name === "pushd" || name === ":") continue;
    out.programs.push(name);
    const args = words.slice(1);
    if (name === "parity") {
      parity(args, c, out, viaExec);
      continue;
    }
    if (WRITERS.has(name)) {
      const files = [
        ...c.writes.map((w) => w.text),
        ...(name === "tee" ? texts(args).filter((a) => !a.startsWith("-")) : []),
      ];
      out.writesFiles.push(...files.filter((f) => f && !SCRATCH.test(f)));
      // `cat > /tmp/m.py <<EOF … EOF; python3 /tmp/m.py`: the script's text is this heredoc, read for what it does.
      if (c.stdin && !c.stdin.dynamic && files.some((f) => SCRATCH.test(f)))
        out.code.push(c.stdin.text);
    }
    hand(name, args, c, out);
  }
}

function parity(args: Word[], c: ShellCommand, out: ShellRead, viaExec: boolean): void {
  const argv = texts(args);
  const lead = leadingWords(argv);
  const help = argv.includes("--help") || argv.includes("-h") || lead[0] === "help";
  out.parity.push({
    words: lead[0] === "help" ? lead.slice(1) : lead,
    help,
    viaExec,
    values: argv.filter((a) => !a.startsWith("-") && !lead.includes(a)),
  });
  if (lead[0] !== "exec" || help) return;
  // What `parity exec` runs counts as itself: on its input (`bash -c`), or as argv after `--`.
  const dash = argv.indexOf("--");
  if (dash >= 0) {
    walk([{ words: args.slice(dash + 1), writes: [], reads: [] }], out, true);
    return;
  }
  if (!c.stdin) return;
  if (c.stdin.dynamic) {
    out.unreadable = true;
    return;
  }
  try {
    walk(parseShell(c.stdin.text), out, true);
  } catch {
    out.unreadable = true;
  }
}

function hand(name: string, args: Word[], c: ShellCommand, out: ShellRead): void {
  const argv = texts(args);
  if (name === "curl" || name === "wget") {
    const urls = argv.filter(isUrl);
    // A call to GitHub's API is `gh` done by hand, not a page of the store.
    if (urls.length && urls.every((u) => /(^|\.)github\.com$/.test(hostOf(u)))) out.hand.push("gh");
    else out.hand.push("fetch");
    out.targets.push(...urls.map((u) => `url:${u}`));
    return;
  }
  if (name === "gh" || name === "hub") return void out.hand.push("gh");
  if (name === "git") return void out.hand.push("git");
  if (GREP.has(name)) out.hand.push("grep");
  if (name === "playwright" || name === "puppeteer") return void out.hand.push("browser-script");
  if (isInterpreter(name)) {
    const inline = argv.findIndex((a) => INLINE_FLAGS.has(a));
    const code = [
      ...(inline >= 0 && argv[inline + 1] !== undefined ? [argv[inline + 1] as string] : []),
      ...(c.stdin ? [c.stdin.text] : []),
    ];
    if (code.length) {
      const all = code.join("\n").toLowerCase();
      out.hand.push(BROWSER_WORDS.some((w) => all.includes(w)) ? "browser-script" : "own-parser");
      out.code.push(...code);
      return;
    }
    // `node fix.mjs`, `python3 measure.py`: a script on disk, whose content this reader does not see.
    const file = argv.find((a) => !a.startsWith("-"));
    if (file && !BUILDERS.has(file)) {
      out.hand.push("script-file");
      out.code.push(argv.join(" "));
    }
    return;
  }
  if (FILE_READERS.has(name) || name === "sed")
    for (const a of argv) if (!a.startsWith("-") && a.includes(".")) out.targets.push(`file:${a}`);
  for (const r of c.reads) if (!r.dynamic) out.targets.push(`file:${r.text}`);
}

/** Programs that write a file the shell names: an agent writing a file, never a script of its own. */
const WRITERS = new Set(["cat", "tee", "echo", "printf"]);
/** Scratch folders: a file written there is a throwaway (often the script run next), not the target's code. */
const SCRATCH = /^(\/tmp\/|\/dev\/|\/var\/folders\/|\$TMPDIR|\.\.?\/tmp\/)/;
/**
 * Code that reads production: it fetches, or parses HTML or CSS, or names a page's files. Matched in the script's
 * own text, so a script that reads a saved copy of production's HTML counts as reading it, which it is.
 */
const READS_PRODUCTION =
  /https?:\/\/|\brequests\.|urllib|\bfetch\(|axios|beautifulsoup|\bbs4\b|html\.parser|lxml|cheerio|cssutils|tinycss|stylesheet|<link|srcset|\.css\b|\.html?\b|innerhtml|outerhtml|queryselector|\.js['"]/i;
/** Code that measures: boxes, computed styles, image sizes, pixels, timings. */
const MEASURES =
  /getboundingclientrect|getcomputedstyle|offset(width|height)|client(width|height)|naturalwidth|\bpil\b|image\.open|imagesize|screenshot|pixelmatch|performance\.|\.metrics\(|boundingbox|bounding_box/i;

function purposeOf(r: ShellRead): Purpose {
  // A `--help` read is a read of the manual, not a use of the command: its own share of the output.
  if (r.parity.some((p) => !p.help)) return "parity";
  if (r.parity.length) return "parity-help";
  if (r.hand.some((k) => k === "browser-script" || k === "own-parser" || k === "script-file")) {
    const code = r.code.join("\n");
    if (READS_PRODUCTION.test(code)) return "read-production";
    if (MEASURES.test(code) || r.hand.includes("browser-script")) return "measure";
    return "measure-script";
  }
  if (r.hand.includes("fetch")) return "fetch-store";
  // `cat > src/Footer.tsx <<EOF`: the agent writing the target's code. Before the readers: `cat` is one of them.
  if (r.writesFiles.length) return "write-code";
  if (r.hand.includes("gh") || r.hand.includes("git")) return "git-gh";
  if (r.programs.some((p) => BUILDERS.has(p))) return "build-test";
  if (r.programs.some((p) => READERS.has(p))) return "read-code";
  return "other";
}

/** Inline code spans and fenced blocks of a Markdown text: where agent files and briefs write a command. */
function codeOf(md: string): string[] {
  const out: string[] = [];
  const rest = md.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, body: string) => {
    out.push(...body.split("\n"));
    return " ";
  });
  for (const m of rest.matchAll(/`([^`\n]+)`/g)) out.push(m[1] as string);
  return out;
}

/**
 * The `parity` commands a text tells an agent to run, as their leading words (`["route", "check"]`), unresolved:
 * the registry resolves them, so a word that is no command (`parity <command>`) is dropped there. Only code is
 * read — a command in prose is not a command — with the same parser as the calls.
 */
export function namedCommands(md: string): string[][] {
  const seen = new Map<string, string[]>();
  for (const line of codeOf(md)) {
    if (!line.includes("parity")) continue;
    const r = emptyRead();
    try {
      walk(parseShell(line), r, false);
    } catch {
      continue; // a placeholder (`<sel>`, an unclosed quote) the shell would refuse too
    }
    for (const p of r.parity) if (p.words.length) seen.set(p.words.join(" "), p.words);
  }
  return [...seen.values()];
}

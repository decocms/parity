import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import chalk from "chalk";

/**
 * `parity deco field <file> <path> [--set <json> | --text <string>]`: read or change ONE field of a content block
 * in a decofile, the job agents did with a throwaway script each time (#908): 281 of the 1,043 scripts of a real run
 * edited source files, a block's field among the most common.
 *
 * What holds:
 *   - A field the file does not have is refused, with the fields that are there: a typo never adds a new key that
 *     no section reads. Nothing is written on a refusal (exit 2).
 *   - Only the bytes of that one value change. The file is edited as text at the value's place, never parsed and
 *     printed again, so indentation, key order, escapes and the final newline stay as they were; the result is parsed
 *     and compared with the original with only that value changed before it is written.
 *
 * The path is dotted (`sections.2.props.title`), or a JSON pointer when it starts with `/` (`/Header - Desktop/logo`),
 * for a key that holds a dot.
 */

export interface DecoFieldOptions {
  /** A JSON value. */
  set?: string;
  /** A string value, without JSON quoting. */
  text?: string;
  json?: boolean;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Where a value is in the text, and the same for its members (the last of a repeated key, as `JSON.parse`). */
interface Node {
  start: number;
  end: number;
  members?: Map<string, Node>;
  items?: Node[];
}

class Scan {
  i = 0;
  constructor(readonly s: string) {}
  fail(what: string): never {
    throw new Error(`not JSON: ${what} at character ${this.i}`);
  }
  ws() {
    while (/\s/.test(this.s[this.i] ?? "")) this.i++;
  }
  str(): string {
    const start = this.i;
    if (this.s[this.i] !== '"') this.fail("a string was expected");
    this.i++;
    while (this.i < this.s.length && this.s[this.i] !== '"')
      this.i += this.s[this.i] === "\\" ? 2 : 1;
    if (this.i >= this.s.length) this.fail("a string is not closed");
    this.i++;
    return JSON.parse(this.s.slice(start, this.i)) as string;
  }
  value(): Node {
    this.ws();
    const start = this.i;
    const c = this.s[this.i];
    if (c === "{") {
      this.i++;
      const members = new Map<string, Node>();
      this.ws();
      if (this.s[this.i] === "}") this.i++;
      else
        for (;;) {
          this.ws();
          const k = this.str();
          this.ws();
          if (this.s[this.i++] !== ":") this.fail("':' was expected");
          members.set(k, this.value());
          this.ws();
          const next = this.s[this.i++];
          if (next === "}") break;
          if (next !== ",") this.fail("',' or '}' was expected");
        }
      return { start, end: this.i, members };
    }
    if (c === "[") {
      this.i++;
      const items: Node[] = [];
      this.ws();
      if (this.s[this.i] === "]") this.i++;
      else
        for (;;) {
          items.push(this.value());
          this.ws();
          const next = this.s[this.i++];
          if (next === "]") break;
          if (next !== ",") this.fail("',' or ']' was expected");
        }
      return { start, end: this.i, items };
    }
    if (c === '"') {
      this.str();
      return { start, end: this.i };
    }
    const m = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)/.exec(
      this.s.slice(this.i, this.i + 64),
    );
    if (!m) this.fail("a value was expected");
    this.i += m[0].length;
    return { start, end: this.i };
  }
}

export function parsePath(path: string): string[] {
  if (path.startsWith("/"))
    return path
      .slice(1)
      .split("/")
      .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  return path.split(".");
}

/** The value's place, or why there is none. */
export function locate(text: string, path: string[]): Node | { refused: string } {
  const scan = new Scan(text);
  let node = scan.value();
  scan.ws();
  if (scan.i !== text.length) scan.fail("text after the value");
  const walked: string[] = [];
  for (const seg of path) {
    const next =
      node.members?.get(seg) ?? (/^\d+$/.test(seg) ? node.items?.[Number(seg)] : undefined);
    if (!next) {
      const at = walked.length ? walked.join(".") : "the file's root";
      const has = node.members
        ? `its fields: ${[...node.members.keys()].slice(0, 40).join(", ") || "none"}`
        : node.items
          ? `it is a list of ${node.items.length}`
          : "it is not an object or a list";
      return { refused: `"${seg}" is not a field of ${at} (${has})` };
    }
    walked.push(seg);
    node = next;
  }
  return node;
}

/** `value` as JSON, indented as the file is at that line. */
function serialize(text: string, start: number, value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
  const line = text.lastIndexOf("\n", start - 1) + 1;
  const base = /^[ \t]*/.exec(text.slice(line, start))?.[0] ?? "";
  return JSON.stringify(value, null, unit.includes("\t") ? "\t" : unit.length)
    .split("\n")
    .join(`\n${base}`);
}

function setAt(root: Json, path: string[], value: Json): Json {
  const [head, ...rest] = path as [string, ...string[]];
  if (Array.isArray(root)) {
    const copy = [...root];
    copy[Number(head)] = rest.length ? setAt(copy[Number(head)] as Json, rest, value) : value;
    return copy;
  }
  const obj = root as { [k: string]: Json };
  return { ...obj, [head]: rest.length ? setAt(obj[head] as Json, rest, value) : value };
}

export type FieldOutcome =
  | { ok: true; before: Json; after?: Json; text?: string }
  | { ok: false; refused: string };

/** Pure: the field's value, and with a new value the file's new text. */
export function decoField(text: string, path: string, value?: Json): FieldOutcome {
  const segs = parsePath(path);
  if (!path || segs.some((s) => s === ""))
    return {
      ok: false,
      refused: `"${path}" names no field: give its path, e.g. title or sections.0.props.title`,
    };
  let at: ReturnType<typeof locate>;
  try {
    at = locate(text, segs);
  } catch (e) {
    return { ok: false, refused: (e as Error).message };
  }
  if ("refused" in at) return { ok: false, refused: at.refused };
  const before = JSON.parse(text.slice(at.start, at.end)) as Json;
  if (value === undefined) return { ok: true, before };
  const next = `${text.slice(0, at.start)}${serialize(text, at.start, value)}${text.slice(at.end)}`;
  // The guard of "the rest byte for byte": the new file is the old one with that value only.
  const want = JSON.stringify(setAt(JSON.parse(text) as Json, segs, value));
  if (JSON.stringify(JSON.parse(next)) !== want)
    return { ok: false, refused: "the edited file would differ elsewhere: nothing written" };
  return { ok: true, before, after: value, text: next };
}

export function decoFieldCommand(file: string, path: string, opts: DecoFieldOptions): number {
  const refuse = (why: string) => {
    if (opts.json) console.log(JSON.stringify({ ok: false, file, path, refused: why }));
    else console.error(chalk.red(`deco field: ${why}`));
    return 2;
  };
  if (opts.set !== undefined && opts.text !== undefined)
    return refuse("give --set or --text, not both");
  let value: Json | undefined;
  if (opts.text !== undefined) value = opts.text;
  else if (opts.set !== undefined)
    try {
      value = JSON.parse(opts.set) as Json;
    } catch {
      return refuse(
        `--set takes JSON (a string is '"text"'; or use --text): ${opts.set.slice(0, 80)}`,
      );
    }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return refuse(`cannot read ${file}: ${(e as Error).message}`);
  }
  const out = decoField(text, path, value);
  if (!out.ok) return refuse(out.refused);
  if (out.text !== undefined) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, out.text, { mode: statSync(file).mode });
    renameSync(tmp, file);
  }
  if (opts.json)
    console.log(JSON.stringify({ ok: true, file, path, before: out.before, after: out.after }));
  else if (out.text === undefined) console.log(JSON.stringify(out.before, null, 2));
  else
    console.log(
      `${path}: ${JSON.stringify(out.before).slice(0, 200)} → ${JSON.stringify(out.after).slice(0, 200)} in ${file}; every other byte as it was`,
    );
  return 0;
}

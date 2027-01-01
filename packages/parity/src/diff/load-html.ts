import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";

/**
 * `cheerio.load(html)`, the same tree, without parse5 reading inline scripts one character at a time.
 *
 * A large store's page is some ten million characters and nineteen in twenty of them are inline `<script>` bodies
 * (serialized state). parse5 builds a script's text by appending each character to a string, so one script is a chain
 * of millions of one-character pieces that every young-generation collection copies again until the script ends: 70%
 * of a parse was the garbage collector, 2.2 s for the largest page, and the checks parse each page many times (#908).
 *
 * So each inline script body the tokenizer would read as plain script data is swapped for a placeholder, the document
 * is parsed, and the body is put back into the script's text node. A body qualifies only where the script-data state
 * is trivial: no `<!--` (which enters the escaped states, where `</script>` may not end it), no CR (the preprocessor
 * rewrites it) and no NUL (replaced by U+FFFD). Anything the scan misreads — a `<script` inside a comment, an
 * attribute, a textarea, an SVG script — leaves its placeholder somewhere other than as the only text of an HTML
 * `<script>`, and then the original document is parsed as it is. The answer is never a different tree, only sometimes
 * the slow parse.
 */
// The two node fields read here; `domhandler` is cheerio's, not a dependency of this package.
type TextNode = { type: string; data: string };
type ElementNode = { namespace?: string; children: TextNode[] };

const OPEN = "\uE000";
const CLOSE = "\uE001";
const HTML_NS = "http://www.w3.org/1999/xhtml";
/** Below this a body costs nothing to parse; only the large ones are worth a placeholder. */
const MIN_BODY = 1024;

const START = /<script(?=[\t\n\f\r />])/gi;
// What ends script data: `</script` followed by whitespace, `/` or `>` (HTML tokenizer, script data end tag name state).
const END = /<\/script[\t\n\f\r />]/gi;

export function loadHtml(html: string): CheerioAPI {
  if (html.length < MIN_BODY || html.includes(OPEN)) return cheerio.load(html);
  const bodies: string[] = [];
  let out = "";
  let at = 0;
  START.lastIndex = 0;
  for (let m = START.exec(html); m; m = START.exec(html)) {
    const tagEnd = endOfTag(html, m.index + 7);
    if (tagEnd < 0) break;
    END.lastIndex = tagEnd;
    const end = END.exec(html);
    if (!end) break;
    const body = html.slice(tagEnd, end.index);
    START.lastIndex = end.index + 8;
    if (body.length < MIN_BODY || body.includes("<!--") || /[\r\0]/.test(body)) continue;
    out += `${html.slice(at, tagEnd)}${OPEN}${bodies.length}${CLOSE}`;
    bodies.push(body);
    at = end.index;
  }
  if (bodies.length === 0) return cheerio.load(html);
  const $ = cheerio.load(out + html.slice(at));

  const found: TextNode[] = new Array(bodies.length);
  let seen = 0;
  for (const el of $("script").toArray() as unknown as ElementNode[]) {
    const only = el.children.length === 1 ? el.children[0] : undefined;
    if (only?.type !== "text") continue;
    const data = only.data;
    if (data[0] !== OPEN) continue;
    const i = Number(data.slice(1, -1));
    if (el.namespace !== HTML_NS || data.at(-1) !== CLOSE || !(i in bodies) || found[i]) break;
    found[i] = only;
    seen++;
  }
  // Each placeholder is in the document once: found as a script's only text, it is nowhere else (an attribute, a
  // comment, a textarea). One not found is the scan having misread the document.
  if (seen !== bodies.length) return cheerio.load(html);
  for (let i = 0; i < bodies.length; i++) (found[i] as TextNode).data = bodies[i] as string;
  return $;
}

/** Index just past the `>` that ends a start tag, quotes honoured; -1 if the document ends first. */
function endOfTag(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === ">") return i + 1;
    else if ((c === '"' || c === "'") && /=\s*$/.test(html.slice(Math.max(from, i - 8), i)))
      quote = c;
  }
  return -1;
}

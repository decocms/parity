import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The hub said "round" on one screen and "rodada" on the next for the same thing. A person reads "rodada"; the
 * stored names (`rounds/<n>.md`, `fix-round-budget`, `?round=`, the `ROUNDS` tool) stay English. This reads every
 * string a person can see in the cockpit's source, by its place in the syntax tree rather than by a regex over the
 * file, so a key, a type, a comparison or a class name is not mistaken for a sentence.
 */
const SRC = join(import.meta.dirname, "../../../cockpit/src");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory()
      ? d.name === "vendor"
        ? []
        : files(join(dir, d.name))
      : /\.tsx?$/.test(d.name) && !d.name.endsWith(".d.ts")
        ? [join(dir, d.name)]
        : [],
  );

const SEEN_ATTRS = new Set(["aria-label", "title", "placeholder", "alt", "label"]);

/** Whether a literal can reach a screen: JSX text, a seen attribute, or a sentence-shaped value outside keys and types. */
function visible(node: ts.Node, text: string): boolean {
  if (ts.isJsxText(node)) return text.trim().length > 0;
  let p = node.parent;
  while (
    p &&
    (ts.isTemplateSpan(p) ||
      ts.isTemplateExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isConditionalExpression(p) ||
      ts.isJsxExpression(p))
  )
    p = p.parent;
  if (p && ts.isJsxAttribute(p)) return SEEN_ATTRS.has(p.name.getText());
  const parent = node.parent;
  if (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isLiteralTypeNode(parent)
  )
    return false;
  if (
    (ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent)) &&
    parent.name === node
  )
    return false;
  if (ts.isElementAccessExpression(parent) || ts.isCaseClause(parent)) return false;
  if (ts.isBinaryExpression(parent) && /=/.test(parent.operatorToken.getText())) return false;
  // A value with a space or a Portuguese letter is a sentence; a bare token ("rounds") is a key or a route.
  return /\s|[À-ÿ]/.test(text) || /^[A-ZÀ-Ý][a-zà-ÿ]/.test(text);
}

function seenStrings(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const file of files(SRC)) {
    const sf = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const walk = (n: ts.Node): void => {
      if (
        ts.isStringLiteral(n) ||
        ts.isNoSubstitutionTemplateLiteral(n) ||
        ts.isTemplateHead(n) ||
        ts.isTemplateMiddle(n) ||
        ts.isTemplateTail(n) ||
        ts.isJsxText(n)
      ) {
        const text = n.text;
        if (visible(n, text)) out.push({ file: file.slice(SRC.length + 1), text });
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return out;
}

// Names a person may see as written because they are file names or paths, not the word.
const AS_WRITTEN = [/rounds\/\$?\{?/, /hunt\/round-N\.json/];

describe("the hub says one word for a round", () => {
  const seen = seenStrings();

  it("reads the cockpit's visible strings", () => {
    // The floor: a scan that read nothing would find no "round" and pass.
    expect(seen.length).toBeGreaterThan(2000);
    expect(seen.some((s) => s.text.includes("Nenhuma rodada fechou ainda."))).toBe(true);
  });

  it("never says 'round' where a person reads it", () => {
    const offences = seen.filter((s) =>
      /\brounds?\b/i.test(AS_WRITTEN.reduce((t, re) => t.replace(re, ""), s.text)),
    );
    expect(offences).toEqual([]);
  });
});

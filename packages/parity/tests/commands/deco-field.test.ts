import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decoField, decoFieldCommand } from "../../src/commands/deco-field.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// A block as the template writes it, with what a re-print would lose: tab-free two-space indent, an escape, a key
// order that is not sorted, a number written as the store wrote it, and a final newline.
const BLOCK = `{
  "__resolveType": "site/sections/Hero.tsx",
  "title": "Caf\\u00e9 da acme",
  "cta": { "label": "Ver mais", "href": "/ofertas" },
  "ratio": 1.50,
  "slides": [
    { "image": "https://example.com/a.webp", "alt": "A" },
    { "image": "https://example.com/b.webp", "alt": "B" }
  ]
}
`;

describe("decoField", () => {
  it("reads one field, by dotted path or JSON pointer", () => {
    expect(decoField(BLOCK, "title")).toEqual({ ok: true, before: "Café da acme" });
    expect(decoField(BLOCK, "slides.1.alt")).toEqual({ ok: true, before: "B" });
    expect(decoField(BLOCK, "/cta/href")).toEqual({ ok: true, before: "/ofertas" });
  });

  it("changes only that value's bytes", () => {
    const out = decoField(BLOCK, "cta.label", "Comprar");
    expect(out.ok && out.text).toBe(BLOCK.replace('"Ver mais"', '"Comprar"'));
    const slide = decoField(BLOCK, "slides.0", { image: "https://example.com/c.webp", alt: "C" });
    const text = slide.ok ? (slide.text as string) : "";
    // Everything around the value is the same text, the escape and `1.50` included.
    const [head, tail] = BLOCK.split(
      /\{ "image": "https:\/\/example\.com\/a\.webp", "alt": "A" \}/,
    );
    expect(text.startsWith(head as string)).toBe(true);
    expect(text.endsWith(tail as string)).toBe(true);
    expect(JSON.parse(text).slides[0]).toEqual({ image: "https://example.com/c.webp", alt: "C" });
  });

  it("refuses a field the block does not have, and says which it has", () => {
    const out = decoField(BLOCK, "cta.lable", "x");
    expect(out).toEqual({
      ok: false,
      refused: '"lable" is not a field of cta (its fields: label, href)',
    });
    expect(decoField(BLOCK, "slides.2.alt")).toMatchObject({
      ok: false,
      refused: expect.stringContaining("a list of 2"),
    });
    expect(decoField(BLOCK, "")).toMatchObject({ ok: false });
    expect(decoField(`${BLOCK}}`, "title")).toMatchObject({
      ok: false,
      refused: expect.stringMatching(/^not JSON/),
    });
  });

  // False positive: a key that holds a dot is a field, reached by pointer, and the dotted path does not invent one.
  it("reaches a block whose name holds a dot by pointer, and does not read the dots as a path", () => {
    const many = '{\n  "Header v1.2": { "logo": "a.svg" }\n}\n';
    expect(decoField(many, "/Header v1.2/logo")).toEqual({ ok: true, before: "a.svg" });
    expect(decoField(many, "Header v1.2.logo")).toMatchObject({ ok: false });
  });
});

describe("parity deco field", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => {
    tmp?.cleanup();
    vi.restoreAllMocks();
  });

  it("writes the change, keeps the file's mode, and writes nothing on a refusal", () => {
    tmp = makeTmpDir();
    const file = join(tmp.path, "Hero.json");
    writeFileSync(file, BLOCK, { mode: 0o640 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(decoFieldCommand(file, "ratio", { set: "2" })).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(BLOCK.replace("1.50", "2"));
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(decoFieldCommand(file, "title", { text: "Nova", json: true })).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string)).toMatchObject({
      ok: true,
      before: "Café da acme",
      after: "Nova",
    });
    const now = readFileSync(file, "utf8");
    expect(decoFieldCommand(file, "subtitle", { text: "x" })).toBe(2);
    expect(decoFieldCommand(file, "title", { set: "not json" })).toBe(2);
    expect(decoFieldCommand(file, "title", { set: '"a"', text: "b" })).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(now);
  });
});

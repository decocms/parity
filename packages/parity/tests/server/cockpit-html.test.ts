import { describe, expect, it } from "vitest";
import { COCKPIT_HTML as HTML } from "../../src/server/cockpit-html.ts";

/**
 * The page is one big template literal, so a stray backtick or `${` in it is a
 * TS parse error — `bun run check` catches that immediately. What it does NOT
 * catch is an over-escape that still parses: `\${x}` turns an interpolation
 * into literal text, and the symptom is a label reading "${item.path}" in the
 * browser. These assertions are for that class.
 */
describe("cockpit page", () => {
  it("is a complete document", () => {
    expect(HTML.startsWith("<!doctype html>")).toBe(true);
    expect(HTML.trimEnd().endsWith("</html>")).toBe(true);
    expect(HTML).toContain("<title>parity cockpit</title>");
  });

  it("has balanced script and style tags", () => {
    for (const tag of ["script", "style", "head", "body"]) {
      const open = HTML.match(new RegExp(`<${tag}[ >]`, "g"))?.length ?? 0;
      const close = HTML.match(new RegExp(`</${tag}>`, "g"))?.length ?? 0;
      expect(close, tag).toBe(open);
    }
  });

  // An escaped interpolation still parses and renders the literal source text
  // into the page. No `\${` should survive into the emitted string.
  it("carries no escaped interpolations", () => {
    expect(HTML).not.toContain("\\${");
    expect(HTML).not.toMatch(/\\`/);
  });

  it("renders the three views the tabs switch between", () => {
    for (const id of ["view-board", "view-diff", "view-run"]) {
      expect(HTML, id).toContain(`id="${id}"`);
    }
  });

  it("reads the plan's real field names, not earlier guesses", () => {
    for (const field of ["board.body.columns", "item.blockers", "board.body.unassigned", "w.tasks"]) {
      expect(HTML, field).toContain(field);
    }
    for (const stale of ["blockedBy", "w.components", 'board.body["no page"]']) {
      expect(HTML, stale).not.toContain(stale);
    }
  });

  it("shows the box-tree columns the diff table is for", () => {
    for (const header of ["selector", "property", "prod", "cand", "Δ"]) {
      expect(HTML, header).toContain(`txt("${header}")`);
    }
  });

  // Component names, page paths and CSS selectors come out of a client's repo.
  // Every one of them reaches the DOM as a text node.
  it("never assigns interpolated values to innerHTML", () => {
    expect(HTML).not.toContain("innerHTML");
    expect(HTML).not.toContain("outerHTML");
    expect(HTML).not.toContain("insertAdjacentHTML");
    expect(HTML).not.toContain("document.write");
  });

  it("encodes user-controlled values into query strings", () => {
    expect(HTML).toContain("encodeURIComponent");
  });
});

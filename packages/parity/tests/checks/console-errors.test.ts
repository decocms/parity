import { describe, expect, it } from "vitest";
import { consoleErrorsBaseline } from "../../src/checks/console-errors.ts";
import type { FlowCapture, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

describe("consoleErrorsBaseline", () => {
  it("an error on both sides is pre-existing in prod: low + warn, never fail", () => {
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            console: [{ type: "error", text: "shared error" }],
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [{ type: "error", text: "shared error" }],
          }),
        ],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues.length).toBe(1);
    expect(r.issues[0]?.severity).toBe("low");
    expect(r.issues[0]?.summary).toMatch(/pré-existente em prod/);
  });

  it("an error prod logs on another page is still pre-existing", () => {
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [
          makePageCapture({ url: "https://x.com/", side: "prod" }),
          makePageCapture({
            url: "https://x.com/p",
            side: "prod",
            console: [{ type: "error", text: "shared error" }],
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [{ type: "error", text: "shared error" }],
          }),
        ],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues[0]?.severity).toBe("low");
  });

  const exception = {
    type: "error" as const,
    text: "TypeError: cannot read property foo of undefined",
  };
  const flow = (name: "homepage" | "plp" | "purchase-journey", page: PageCapture): FlowCapture => ({
    flow: name,
    side: "cand",
    viewport: "desktop",
    pages: [page],
    totalDurationMs: 1,
  });

  it("a cand-only error seen in one flow only is unconfirmed: low + inconclusive", () => {
    const prod = makePageCapture({ url: "https://x.com/", side: "prod", console: [] });
    const cand = makePageCapture({ url: "https://x.com/", side: "cand", console: [exception] });
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [prod],
        candPages: [cand],
        candFlows: [flow("purchase-journey", cand)],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues[0]?.severity).toBe("low");
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.issues[0]?.summary).toMatch(/não reproduzido/);
  });

  it("two viewports of the same flow are one load, not a reproduction", () => {
    const cands = (["desktop", "mobile"] as const).map((viewport) =>
      makePageCapture({ url: "https://x.com/", side: "cand", viewport, console: [exception] }),
    );
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: cands.map((c) =>
          makePageCapture({ url: "https://x.com/", side: "prod", viewport: c.viewport }),
        ),
        candPages: cands,
        candFlows: cands.map((c) => ({ ...flow("purchase-journey", c), viewport: c.viewport })),
      }),
    );
    expect(r.issues[0]?.severity).toBe("low");
  });

  it("false-positive guard: a cand-only exception reproduced in two flows stays high", () => {
    const home = makePageCapture({ url: "https://x.com/", side: "cand", console: [exception] });
    const plp = makePageCapture({ url: "https://x.com/c", side: "cand", console: [exception] });
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [
          makePageCapture({ url: "https://x.com/", side: "prod" }),
          makePageCapture({ url: "https://x.com/c", side: "prod" }),
        ],
        candPages: [home, plp],
        candFlows: [flow("homepage", home), flow("plp", plp)],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.issues[0]?.inconclusive).toBeFalsy();
  });

  it("View Transition 'Transition was skipped' is benign: low, even when reproduced", () => {
    const skipped = { type: "error" as const, text: "Transition was skipped" };
    const home = makePageCapture({ url: "https://x.com/", side: "cand", console: [skipped] });
    const plp = makePageCapture({ url: "https://x.com/c", side: "cand", console: [skipped] });
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [
          makePageCapture({ url: "https://x.com/", side: "prod" }),
          makePageCapture({ url: "https://x.com/c", side: "prod" }),
        ],
        candPages: [home, plp],
        candFlows: [flow("homepage", home), flow("plp", plp)],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues[0]?.severity).toBe("low");
  });

  it("flags hydration errors as critical severity", () => {
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod" })],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [
              { type: "error", text: "Hydration mismatch: server rendered X, client rendered Y" },
            ],
          }),
        ],
      }),
    );
    expect(r.issues[0]?.severity).toBe("critical");
  });

  it("names the section and the thrown error of a crash, labels it section-crash, warns about stale lines", () => {
    const text =
      "Error: [CMS] Section \"site/sections/Header/Header.tsx\" crashed: TypeError: Cannot read properties of undefined (reading 'width') at Header (Header.tsx:54:19) at SectionErrorBoundary";
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod" })],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [{ type: "error", text }],
          }),
        ],
      }),
    );
    const i = r.issues[0];
    expect(i?.summary).toContain("[section-crash]");
    expect(i?.summary).toContain('Section "site/sections/Header/Header.tsx" crashed');
    expect(i?.summary).toContain(
      "TypeError: Cannot read properties of undefined (reading 'width')",
    );
    expect(i?.summary).not.toContain("[hydration]");
    expect(i?.severity).toBe("critical");
    expect(i?.details).toMatch(/may be stale against the working tree/);
  });

  it("keeps a real hydration mismatch labelled hydration, with no stale-line note when no file:line is quoted", () => {
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod" })],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [
              {
                type: "error",
                text: "Hydration failed because the server rendered HTML didn't match the client.",
              },
            ],
          }),
        ],
      }),
    );
    expect(r.issues[0]?.summary).toContain("[hydration]");
    expect(r.issues[0]?.details).not.toMatch(/stale/);
  });

  it("respects ignoreConsolePatterns", () => {
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod" })],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [{ type: "error", text: "ERR_BLOCKED_BY_CLIENT some tracker" }],
          }),
        ],
        ignore: { ignoreConsolePatterns: ["ERR_BLOCKED_BY_CLIENT"] },
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("ignores warnings (errors only)", () => {
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod" })],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [{ type: "warning", text: "Deprecation warning: ..." }],
          }),
        ],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("dedupes the same error across pages into one issue with the affected-pages list", () => {
    const sharedError = "A chave utilizada não corresponde ao domínio: example.com";
    const r = consoleErrorsBaseline(
      makeContext({
        prodPages: [
          makePageCapture({ url: "https://x.com/", side: "prod" }),
          makePageCapture({ url: "https://x.com/s", side: "prod" }),
          makePageCapture({ url: "https://x.com/search", side: "prod" }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            console: [{ type: "error", text: sharedError }],
          }),
          makePageCapture({
            url: "https://x.com/s",
            side: "cand",
            console: [{ type: "error", text: sharedError }],
          }),
          makePageCapture({
            url: "https://x.com/search",
            side: "cand",
            console: [{ type: "error", text: sharedError }],
          }),
        ],
      }),
    );
    // Previously this would emit 3 separate issues — one per page —
    // crowding the top-issues list with duplicates. Now it's a single
    // issue summarising all affected pages.
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.summary).toMatch(/3 páginas/);
    expect(r.issues[0]?.details).toContain("Observed on:");
    expect(r.issues[0]?.details).toContain("/");
    expect(r.issues[0]?.details).toContain("/s");
    expect(r.issues[0]?.details).toContain("/search");
  });
});

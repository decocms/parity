import { describe, expect, it } from "vitest";
import { serverfnErrorBody } from "../../src/checks/serverfn-error-body.ts";
import { findErrorBody, invokeKeyOf, scrubMessage } from "../../src/engine/error-body.ts";
import type { FlowCapture, NetworkEntry } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const KEY = "vtex/loaders/intelligentSearch/suggestions.ts";

function net(over: Partial<NetworkEntry> = {}): NetworkEntry {
  return {
    url: "https://shop.example/deco/invoke/",
    method: "POST",
    status: 200,
    resourceType: "fetch",
    fromCache: false,
    bytes: 100,
    durationMs: 10,
    cacheControl: null,
    serverTiming: null,
    decoSection: null,
    ...over,
  };
}

const page = (side: "prod" | "cand", network: NetworkEntry[]): FlowCapture => ({
  flow: "search",
  side,
  viewport: "mobile",
  pages: [makePageCapture({ side, network })],
  steps: [],
  totalDurationMs: 1,
});

describe("findErrorBody", () => {
  it("batched invoke: a top-level value carrying `error`", () => {
    const body = { key: { error: "Unknown handler: key. Check that the loader/action exists..." } };
    expect(findErrorBody(body)).toMatch(/^Unknown handler: key/);
  });
  it("top-level error / errors, and not for null or empty ones", () => {
    expect(findErrorBody({ error: "boom" })).toBe("boom");
    expect(findErrorBody({ errors: [{ message: "bad" }] })).toBe("bad");
    expect(findErrorBody({ error: null, errors: [] })).toBeNull();
    expect(findErrorBody({ [KEY]: { products: [] } })).toBeNull();
    expect(findErrorBody([{ error: "x" }])).toBeNull();
  });
  it("scrubs token-like runs and truncates", () => {
    const m = findErrorBody({
      error: `denied Bearer abc.def token ${"a".repeat(40)} ${"x ".repeat(200)}`,
    });
    expect(m).not.toMatch(/a{24}/);
    expect(m).not.toMatch(/abc\.def/);
    expect(m?.length).toBeLessThanOrEqual(160);
    expect(scrubMessage("short message")).toBe("short message");
  });
});

describe("invokeKeyOf", () => {
  it("pairs the cand body key with the prod path suffix", () => {
    expect(
      invokeKeyOf("https://s.example/deco/invoke/", JSON.stringify({ key: KEY, props: {} })),
    ).toBe(KEY);
    expect(invokeKeyOf(`https://s.example/live/invoke/${KEY}`, "{}")).toBe(KEY);
    expect(invokeKeyOf("https://s.example/api/x?y=1", null)).toBe("/api/x");
  });
});

describe("serverfnErrorBody", () => {
  const errored = net({ invokeKey: KEY, bodyError: "Unknown handler: key" });

  it("high when cand errors inside a 2xx and prod does not (the real shape)", () => {
    const r = serverfnErrorBody(
      makeContext({
        prodFlows: [
          page("prod", [net({ url: `https://prod.example/live/invoke/${KEY}`, invokeKey: KEY })]),
        ],
        candFlows: [page("cand", [errored, errored])],
      }),
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({
      severity: "high",
      rootCause: `serverfn-error-body:${KEY}`,
    });
  });

  it("reads the flow step recording (typing happens after the page capture flushed)", () => {
    const flow = (side: "prod" | "cand", errorBodies: unknown[]) => ({
      flow: "search" as const,
      side,
      viewport: "mobile" as const,
      pages: [],
      steps: [
        {
          step: 3,
          name: "type-and-autocomplete",
          side,
          viewport: "mobile" as const,
          status: "ok" as const,
          durationMs: 1,
          screenshotPath: "",
          detail: { errorBodies },
        },
      ],
      totalDurationMs: 1,
    });
    const r = serverfnErrorBody(
      makeContext({
        prodFlows: [flow("prod", [])],
        candFlows: [flow("cand", [{ key: KEY, message: "Unknown handler: key" }])],
      }),
    );
    expect(r.issues.map((i) => i.severity)).toEqual(["high"]);
  });

  it("false positive: both sides error on the same call -> nothing", () => {
    const r = serverfnErrorBody(
      makeContext({ prodFlows: [page("prod", [errored])], candFlows: [page("cand", [errored])] }),
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("clean 2xx bodies on both sides -> pass", () => {
    const r = serverfnErrorBody(
      makeContext({
        prodFlows: [page("prod", [net()])],
        candFlows: [page("cand", [net({ url: "https://example.com/deco/invoke/" })])],
      }),
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("no invoke-like call on cand -> skipped, not a pass", () => {
    const network = [
      net({ url: "https://example.com/", method: "GET", resourceType: "document" }),
      // A third party's /api/ is never read by capture.
      net({ url: "https://tracker.example/api/collect" }),
    ];
    const r = serverfnErrorBody(
      makeContext({ prodFlows: [page("prod", [net()])], candFlows: [page("cand", network)] }),
    );
    expect(r.status).toBe("skipped");
    expect(r.summary).toMatch(/^nothing compared/);
  });

  it("the search step's empty hit list counts only when it read a body", () => {
    const run = (errorBodiesRead: number) => {
      const flow = page("cand", []);
      flow.steps = [
        {
          step: 3,
          name: "type-and-autocomplete",
          side: "cand",
          viewport: "mobile",
          status: "ok",
          durationMs: 1,
          screenshotPath: "",
          detail: { errorBodies: [], errorBodiesRead },
        },
      ];
      return serverfnErrorBody(makeContext({ candFlows: [flow] })).status;
    };
    expect(run(0)).toBe("skipped");
    expect(run(2)).toBe("pass");
  });

  it("prod captured nothing -> inconclusive, never a clean high", () => {
    const r = serverfnErrorBody(
      makeContext({ prodFlows: [page("prod", [])], candFlows: [page("cand", [errored])] }),
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.status).toBe("pass");
  });

  it("no flow captured -> skipped, not a pass", () => {
    expect(serverfnErrorBody(makeContext()).status).toBe("skipped");
  });

  it("single-site: medium", () => {
    const r = serverfnErrorBody(makeContext({ candFlows: [page("cand", [errored])] }));
    expect(r.issues.map((i) => i.severity)).toEqual(["medium"]);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `parity html` decides whether to resolve deferred sections from `--no-resolve-deferred`
 * (commander turns it into `resolveDeferred: false`; absent means resolve). The browser is
 * faked: only the decision is under test.
 */
const resolve = vi.fn(async () => ({
  found: 0,
  resolvedByScroll: 0,
  resolvedByFetch: 0,
  unresolved: [] as { selector: string; url: string; reason: string }[],
  complete: true,
}));
const track = vi.fn(async () => undefined);

vi.mock("../../src/migrate/deferred.ts", () => ({
  resolveDeferredContent: () => resolve(),
  trackDeferredFromStart: () => track(),
  stripParityMarkers: (h: string) => h.replace(/ data-parity-deferred="[^"]*"/g, ""),
}));
vi.mock("../../src/engine/browser.ts", () => ({
  launchBrowser: async () => ({ close: async () => undefined }),
  newContext: async () => ({
    newPage: async () => ({
      goto: async () => undefined,
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      content: async () => "<html><body>x</body></html>",
      close: async () => undefined,
    }),
    close: async () => undefined,
  }),
}));

const { htmlCommand } = await import("../../src/commands/html.ts");

const base = { url: "https://x.test/", viewport: "mobile", wait: 0, json: true };

beforeEach(() => {
  resolve.mockClear();
  track.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("parity html — deferred resolution wiring", () => {
  it("resolves by default (option absent)", async () => {
    expect(await htmlCommand(base)).toBe(0);
    expect(track).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("resolves when resolveDeferred is true", async () => {
    await htmlCommand({ ...base, resolveDeferred: true });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("--no-resolve-deferred (resolveDeferred: false) touches nothing: no tracking, no resolution", async () => {
    await htmlCommand({ ...base, resolveDeferred: false });
    expect(track).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("diff mode resolves both sides", async () => {
    await htmlCommand({
      viewport: "mobile",
      wait: 0,
      json: true,
      prod: "https://a.test/",
      cand: "https://b.test/",
      diff: true,
    });
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

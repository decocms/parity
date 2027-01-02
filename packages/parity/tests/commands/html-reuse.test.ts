import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_DIR } from "../../src/engine/measure-cache.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// `parity html --url` of live production asked again inside a migration. The browser is faked: `gotos` is every
// page it was sent to, so "reused" is an assertion about that list.
const gotos: string[] = [];
let status = 200;
let unresolved: { selector: string; url: string; reason: string }[] = [];
vi.mock("../../src/migrate/deferred.ts", () => ({
  resolveDeferredContent: async () => ({
    found: 0,
    resolvedByScroll: 0,
    resolvedByFetch: 0,
    unresolved,
    complete: true,
  }),
  trackDeferredFromStart: async () => undefined,
  stripParityMarkers: (h: string) => h,
}));
vi.mock("../../src/engine/browser.ts", () => ({
  launchBrowser: async () => ({ close: async () => undefined }),
  newContext: async () => ({
    newPage: async () => {
      let at = "";
      return {
        goto: async (url: string) => {
          gotos.push(url);
          at = url;
          return { ok: () => status < 400 };
        },
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        content: async () => `<html><body>${at} read ${gotos.length}</body></html>`,
        close: async () => undefined,
      };
    },
    close: async () => undefined,
  }),
}));

const { htmlCommand } = await import("../../src/commands/html.ts");

const PROD = "https://shop.example.com";
let t: ReturnType<typeof makeTmpDir>;
let parity: string;

async function html(url: string, over: { fresh?: boolean } = {}) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await htmlCommand({ url, viewport: "mobile", wait: 0, json: true, ...over });
  const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  const said = err.mock.calls.map((c) => String(c[0])).join("\n");
  log.mockRestore();
  err.mockRestore();
  return { out, said };
}
const entries = () =>
  existsSync(join(parity, CACHE_DIR))
    ? readdirSync(join(parity, CACHE_DIR)).filter((n) => !n.startsWith("."))
    : [];

beforeEach(() => {
  t = makeTmpDir("html-reuse-");
  parity = join(t.path, "target", ".parity");
  // Agents work in a worktree under the migration: the cache is found from there.
  const wt = join(parity, "worktrees", "port-home");
  mkdirSync(wt, { recursive: true });
  writeFileSync(
    join(parity, "migration.json"),
    JSON.stringify({ source: { prodUrl: `${PROD}/` } }),
  );
  vi.spyOn(process, "cwd").mockReturnValue(wt);
  vi.stubEnv("PARITY_MEASURE_CACHE", "");
  gotos.length = 0;
  status = 200;
  unresolved = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  t.cleanup();
});

describe("parity html --url: a short-lived copy of live production per migration", () => {
  it("the second read of a production page loads nothing, says from when, and answers the same HTML", async () => {
    const first = await html(`${PROD}/c/shoes`);
    const second = await html(`${PROD}/c/shoes`);
    expect(gotos).toEqual([`${PROD}/c/shoes`]);
    expect(second.out.html).toBe(first.out.html);
    expect(first.out.reused).toBeUndefined();
    expect(second.out.reused).toHaveLength(1);
    expect(second.out.reused[0]).toMatchObject({
      url: `${PROD}/c/shoes`,
      source: "a live read of production",
    });
    expect(second.said).toMatch(
      /reused from \S+ \(\d+ s ago, a live read of production\): --fresh measures again/,
    );
  });

  it("--fresh reads it again and keeps the new read", async () => {
    await html(`${PROD}/`);
    const fresh = await html(`${PROD}/`, { fresh: true });
    expect(gotos).toHaveLength(2);
    expect(fresh.out.reused).toBeUndefined();
    expect((await html(`${PROD}/`)).out.html).toBe(fresh.out.html);
  });

  it("false positive: a candidate, or any other origin, is read every time", async () => {
    await html("http://127.0.0.1:4100/");
    await html("http://127.0.0.1:4100/");
    expect(gotos).toHaveLength(2);
    expect(entries()).toEqual([]);
  });

  it("an HTTP error or placeholders left unresolved are not kept", async () => {
    status = 503;
    await html(`${PROD}/`);
    status = 200;
    unresolved = [{ selector: "#shelf", url: `${PROD}/x`, reason: "request failed" }];
    await html(`${PROD}/`);
    expect(entries()).toEqual([]);
    unresolved = [];
    await html(`${PROD}/`);
    await html(`${PROD}/`);
    expect(gotos).toHaveLength(3);
  });

  it("outside a migration nothing is kept", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(t.path);
    await html(`${PROD}/`);
    await html(`${PROD}/`);
    expect(gotos).toHaveLength(2);
  });
});

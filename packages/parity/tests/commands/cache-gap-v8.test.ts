import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ProbeFetch,
  type ProbeResponse,
  cacheGapCommand,
} from "../../src/commands/cache-gap.ts";

const OUT = join(process.cwd(), ".tmp-cache-gap-v8-test");
afterEach(() => rmSync(OUT, { recursive: true, force: true }));

const res = (status: number, h: Record<string, string> = {}): ProbeResponse => ({
  status,
  headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
  bytes: 4096,
  durationMs: 20,
});

function siteDir(): string {
  const dir = join(OUT, "site");
  mkdirSync(join(dir, ".deco"), { recursive: true });
  writeFileSync(
    join(dir, ".deco", "blocks.gen.json"),
    JSON.stringify({
      page: { path: "/", sections: [{ __resolveType: "vtex/loaders/x.ts", count: 3 }] },
    }),
  );
  return dir;
}

const base = {
  url: "https://cand.example.com",
  output: join(OUT, "out"),
  urls: "/a",
  samples: 2,
  settle: 0,
  deep: 0,
  pages: 1,
  loaders: true,
  loaderSamples: 2,
  concurrency: 1,
};

function artifact(): any {
  const runs = join(base.output, "runs");
  const [id] = readdirSync(runs).sort().reverse();
  return JSON.parse(readFileSync(join(runs, id as string, "cache-probe.json"), "utf8"));
}

describe("cacheGapCommand — deco v8 candidate has no /deco/invoke", () => {
  it("false-positive fixture: a 404 on /deco/meta skips the loader phase with a reason, no invoke POST", async () => {
    const posts: string[] = [];
    const probe: ProbeFetch = async (url, _ua, body) => {
      if (body !== undefined) posts.push(url);
      return url.includes("/deco/")
        ? res(404)
        : res(200, { "x-cache": "HIT", "x-cache-version": "v1" });
    };
    await cacheGapCommand({ ...base, dir: siteDir() }, probe);
    expect(posts).toEqual([]);
    const a = artifact();
    expect(a.loaders).toEqual([]);
    expect(a.loadersSkipped).toMatch(/404.*no \/deco\/invoke/);
    // A 404 says there is no invoke surface, not which framework answered.
    expect(a.loadersSkipped).not.toMatch(/v8/);
  });

  it("explicit --cand-major 8 skips without probing /deco/meta", async () => {
    const seen: string[] = [];
    const probe: ProbeFetch = async (url) => {
      seen.push(url);
      return res(200, { "x-cache": "HIT", "x-cache-version": "v1" });
    };
    await cacheGapCommand({ ...base, dir: siteDir(), candMajor: 8 }, probe);
    expect(seen.some((u) => u.includes("/deco/"))).toBe(false);
    expect(artifact().loadersSkipped).toMatch(/v8/);
  });

  it("floor: a v7 candidate (/deco/meta 200) still runs the loader phase", async () => {
    const posts: string[] = [];
    const probe: ProbeFetch = async (url, _ua, body) => {
      if (body !== undefined) posts.push(url);
      return res(200, { "x-cache": "HIT", "x-cache-version": "v1" });
    };
    await cacheGapCommand({ ...base, dir: siteDir() }, probe);
    expect(posts.length).toBeGreaterThan(0);
    expect(artifact().loadersSkipped).toBeNull();
  });
});

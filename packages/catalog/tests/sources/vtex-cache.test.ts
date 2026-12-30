import { mkdtempSync, rmSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCachePolicy, vtexGet } from "../../src/sources/vtex/api.ts";

const HOUR = 3_600_000;
let tmp: string;
let cwd: string;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  cwd = process.cwd();
  tmp = mkdtempSync(join(tmpdir(), "catalog-cache-"));
  process.chdir(tmp);
  fetchMock = vi.fn(async () => new Response(JSON.stringify([{ n: fetchMock.mock.calls.length }])));
  vi.stubGlobal("fetch", fetchMock);
  setCachePolicy({});
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.chdir(cwd);
  rmSync(tmp, { recursive: true, force: true });
});

const age = (hours: number) => {
  const dir = join(".parity/catalog/cache/vtex");
  const t = new Date(Date.now() - hours * HOUR);
  for (const f of readdirSync(dir)) utimesSync(join(dir, f), t, t);
};

describe("vtex source cache", () => {
  it("reuses an entry inside the TTL", async () => {
    await vtexGet("https://s.test", "/a");
    age(1);
    await vtexGet("https://s.test", "/a");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("re-reads an entry older than the TTL", async () => {
    await vtexGet("https://s.test", "/a");
    age(25);
    await vtexGet("https://s.test", "/a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("--cache-ttl moves the boundary", async () => {
    setCachePolicy({ cacheTtl: 2 });
    await vtexGet("https://s.test", "/a");
    age(3);
    await vtexGet("https://s.test", "/a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("--refresh re-reads once, then the fresh entry serves the rest of the run", async () => {
    await vtexGet("https://s.test", "/a");
    age(1);
    setCachePolicy({ refresh: true });
    await vtexGet("https://s.test", "/a");
    await vtexGet("https://s.test", "/a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("--refresh accepts an entry the file system stamped a few ms before the run started", async () => {
    await vtexGet("https://s.test", "/a");
    const started = Date.now();
    const dir = join(".parity/catalog/cache/vtex");
    const t = new Date(started - 5);
    for (const f of readdirSync(dir)) utimesSync(join(dir, f), t, t);
    setCachePolicy({ refresh: true }, started);
    await vtexGet("https://s.test", "/a");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

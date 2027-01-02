import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MEMORY_FLOOR,
  MEMORY_MIN_READINGS,
  compareMemory,
  likelyLeak,
  measureMemory,
  memoryStats,
} from "../../src/engine/memory.ts";
import type { MemoryReading } from "../../src/types/schema.ts";

/** A client-side router as Next and TanStack do it: a link's click pushes an entry, and a `popstate` with none is ignored. */
const ROUTER = `<a href="/elsewhere">away</a><script>
  history.replaceState({ app: 1 }, "");
  document.querySelector("a").addEventListener("click", (e) => {
    e.preventDefault();
    history.pushState({ app: 1 }, "", "/elsewhere");
  });
</script>`;
/**
 * Real Chromium, real CDP, pages served here. `/leak` behaves like a client-side route that subscribes on mount and
 * never unsubscribes: each return to it (a `popstate` back to its path) retains a few MB, 200 nodes and 20 listeners.
 * `/noisy-a` and `/noisy-b` are the same page: each load keeps another amount of heap (up to about 0.7 MB, more
 * than `MEMORY_FLOOR.heap`, so the spread has to carry it), and nothing grows on return. The amounts are the same few
 * for both, each starting at another one: drawn at random, a lopsided draw failed CI on a change that touched none of it.
 */
const LEAK = `<script>
  window.kept = [];
  const mount = () => {
    const big = Array.from({ length: 150000 }, (_, i) => ({ i }));
    for (let i = 0; i < 20; i++) document.addEventListener("click", () => big.length);
    const box = document.createElement("div");
    for (let i = 0; i < 200; i++) box.appendChild(document.createElement("span"));
    window.kept.push(box, big);
  };
  addEventListener("popstate", (e) => { if (e.state && location.pathname === "/leak") mount(); });
  mount();
</script><p>leak</p>${ROUTER}`;
const NOISE = [4_000, 36_000, 12_000, 28_000, 20_000];
const noisy = (load: number) => `<script>
  window.kept = Array.from({ length: ${NOISE[load % NOISE.length]} }, (_, i) => ({ i }));
  addEventListener("popstate", () => {});
</script><p>noisy</p>${ROUTER}`;

let server: Server;
let base = "";
let browser: Browser;
let flaky = 0;
const loads = { a: 0, b: 2 };

beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/leak") return res.end(LEAK);
    if (req.url === "/noisy-a") return res.end(noisy(loads.a++));
    if (req.url === "/noisy-b") return res.end(noisy(loads.b++));
    if (req.url === "/multi") return res.end('<a href="/elsewhere">away</a>');
    if (req.url === "/elsewhere") return res.end("<p>elsewhere</p>");
    if (req.url === "/alone") return res.end("<p>no link</p>");
    // Loads once, then fails: one reading only.
    if (req.url === "/flaky" && flaky++ === 0) return res.end("<p>once</p>");
    res.statusCode = 500;
    res.end("down");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  await new Promise((r) => server.close(r));
});

const measure = (path: string, readings = MEMORY_MIN_READINGS) =>
  measureMemory(() => browser.newContext(), `${base}${path}`, {
    ...{ away: "/elsewhere", readings, cycles: 3, settleMs: 80, timeoutMs: 5_000 },
  });

describe("browser memory, measured", () => {
  it("sees a page that leaks on every return, beyond its own noise", async () => {
    const r = await measure("/leak", 3);
    expect(r.readings).toBe(3);
    expect(r.growth).not.toBeNull();
    const leak = likelyLeak(r);
    // All three grow: 3 returns × 20 listeners, × 200 nodes, × ~MBs of objects.
    expect(leak.map((x) => x.split(" ")[0]).sort()).toEqual(["heap", "listeners", "nodes"]);
    expect(r.growth?.listeners.median).toBeGreaterThanOrEqual(60);
  }, 60_000);

  it("false positive: two identical pages with noisy heaps are no gain, no loss and no leak", async () => {
    const a = await measure("/noisy-a");
    const b = await measure("/noisy-b");
    expect([a.readings, b.readings]).toEqual([MEMORY_MIN_READINGS, MEMORY_MIN_READINGS]);
    expect(compareMemory(a, b).verdict).toBe("same");
    expect(likelyLeak(a)).toEqual([]);
    expect(likelyLeak(b)).toEqual([]);
  }, 60_000);

  it("reads no growth, never a zero, where links load a new document or there is none to leave by", async () => {
    for (const path of ["/multi", "/alone"]) {
      const r = await measure(path, 2);
      expect(r.settled, path).not.toBeNull();
      expect(r.growth, path).toBeNull();
      expect(r.reason, path).toContain("no growth to read");
    }
  }, 60_000);

  it("is inconclusive, never zero, on a page that fails to load or reads once", async () => {
    const down = await measure("/down", 2);
    expect(down).toMatchObject({ readings: 0, settled: null, growth: null });
    expect(down.reason).toContain("HTTP 500");
    const once = await measure("/flaky", 2);
    expect(once).toMatchObject({ readings: 1, settled: null, growth: null });
    expect(once.reason).toContain("one reading has no spread");
    expect(compareMemory(once, once).verdict).toBe("inconclusive");
  }, 60_000);
});

const MB = 1024 * 1024;
const stat = (median: number, spread: number) => ({ median, spread });
const read = (heap: [number, number], growthHeap: [number, number] = [0, 0]): MemoryReading => ({
  ...{ readings: 3, cycles: 3 },
  settled: { heap: stat(...heap), nodes: stat(1000, 0), listeners: stat(40, 0) },
  growth: { heap: stat(...growthHeap), nodes: stat(0, 0), listeners: stat(0, 0) },
});

describe("comparing two memory readings", () => {
  it("false positive: a move inside the spread of either side is no change", () => {
    // 1 MB apart, each side swinging 3 MB.
    expect(compareMemory(read([10 * MB, 3 * MB]), read([9 * MB, 3 * MB])).verdict).toBe("same");
    // Beyond the larger spread, inside the two added: the bands overlap, which three noisy loads do often.
    expect(compareMemory(read([10 * MB, MB]), read([11.5 * MB, MB])).verdict).toBe("same");
    // Spread 0, but under the floor: two more nodes are not a gain.
    const b = read([10 * MB, 0]);
    const a = { ...b, settled: { ...b.settled!, nodes: stat(1000 - MEMORY_FLOOR.nodes, 0) } };
    expect(compareMemory(b, a).verdict).toBe("same");
  });

  it("a fall beyond the noise is better, any rise beyond it is worse", () => {
    const r = compareMemory(read([10 * MB, MB / 2], [6 * MB, MB / 2]), read([6 * MB, MB / 2]));
    expect(r.verdict).toBe("better");
    expect(r.fell).toHaveLength(2);
    expect(compareMemory(read([6 * MB, MB / 2]), read([10 * MB, MB / 2])).verdict).toBe("worse");
  });

  it("growth read before and lost after is inconclusive: the leak may still be there", () => {
    const b = read([10 * MB, 0], [6 * MB, 0]);
    expect(compareMemory(b, { ...read([5 * MB, 0]), growth: null }).verdict).toBe("inconclusive");
  });

  it("needs two readings for a spread", () => {
    expect(memoryStats([{ heap: 1, nodes: 1, listeners: 1 }])).toBeNull();
    expect(memoryStats([])).toBeNull();
  });
});

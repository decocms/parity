import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../../src");
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
const files = walk(SRC).map((f) => ({ rel: relative(SRC, f), text: readFileSync(f, "utf8") }));

describe("the analytics sink has one choke point: launchBrowser", () => {
  it("every newContext/newPage call site is reachable only through a browser that launchBrowser made", () => {
    // Floor: this scan must see the call sites, or "no bypass" below compared nothing.
    const sites = files.filter((f) => /\.(newContext|newPage)\(/.test(f.text));
    expect(sites.length).toBeGreaterThanOrEqual(40);
    // A Browser can only come from a launch. `launchBrowser` sinks it; any other launch (or a
    // CDP connect) would hand call sites an unguarded browser, and every `newPage()` on it
    // would send real pageviews to the client's analytics.
    const launches = files.filter((f) =>
      /\b(chromium|firefox|webkit)\s*\.\s*(launch|launchPersistentContext|connect|connectOverCDP)\s*\(/.test(
        f.text,
      ),
    );
    expect(launches.map((f) => f.rel)).toEqual(["engine/browser.ts"]);
    // ...and inside it, the only launch is wrapped by sinkBrowser.
    const b = files.find((f) => f.rel === "engine/browser.ts")?.text ?? "";
    // launchBrowser hands out only finishBrowser(raw), and finishBrowser is where the sink goes on.
    expect(b).toMatch(/return finishBrowser\(await launchRawBrowser\(opts\), CLOSE_DEADLINE_MS, opts\.capture\?\.blockTags\)/);
    expect(b).toMatch(/return boundClose\(await sinkBrowser\(gateNavigations\(raw\), blockTags\), closeMs, how\)/);
    expect(b.match(/chromium\.launch\(/g)).toHaveLength(1);
  });

  it("no call site installs the sink itself (per-site copies drift and get forgotten)", () => {
    const copies = files
      .filter((f) => f.rel !== "engine/datalayer.ts" && f.rel !== "engine/browser.ts")
      .filter((f) => /sinkAnalyticsCollectors|sinkBrowser/.test(f.text));
    expect(copies.map((f) => f.rel)).toEqual([]);
  });
});

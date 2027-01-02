import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { measureLighthouse, safeForCmd } from "../../src/engine/lighthouse.ts";

// A page URL comes from the site under test (scraped links, sitemap paths). It must reach
// `npx lighthouse` as one argument and never be interpreted by a shell.
describe.skipIf(process.platform === "win32")("lighthouse runner passes the page URL as a single argument", () => {
  let dir: string;
  let oldPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-lh-spawn-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // A stand-in `npx` that records its argv, one element per line, and fails like a missing report.
    writeFileSync(join(bin, "npx"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${join(dir, "argv.txt")}"\nexit 1\n`);
    chmodSync(join(bin, "npx"), 0o755);
    oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not run shell metacharacters found in the URL", async () => {
    const marker = join(dir, "marker");
    const url = `https://shop.example/p/x;touch$IFS${marker}`;
    const sub = `https://shop.example/p/$(touch${"$"}{IFS}${marker}2)|touch$IFS${marker}3`;
    for (const u of [url, sub]) {
      await measureLighthouse(u, { outDir: join(dir, "out"), id: "t", maxAttempts: 1 });
    }
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(`${marker}2`)).toBe(false);
    expect(existsSync(`${marker}3`)).toBe(false);
  });

  it("hands the URL to npx as its own argument", async () => {
    const url = "https://shop.example/c?a=1&b=2;x=$HOME";
    await measureLighthouse(url, { outDir: join(dir, "out"), id: "t", maxAttempts: 1 });
    const argv = readFileSync(join(dir, "argv.txt"), "utf8").split("\n");
    expect(argv.slice(0, 3)).toEqual(["--yes", "lighthouse", url]);
  });
});

// Runs on every OS: the Windows branch has no other test.
describe("what may go on a cmd.exe line", () => {
  const env = { GITHUB_TOKEN: "x", DATABASE_URL: "y" };
  it.each([
    "https://a.example/?k=%GITHUB_TOKEN%",
    "https://a.example/?k=%github_token%",
    "https://a.example/?k=%DATABASE_URL:~0,9%",
    "https://a.example/?k=%CD%",
    "https://a.example/?a=1&calc",
  ])("refuses %s", (url) => expect(safeForCmd(url, env)).toBe(false));
  // False positives: percent-encoding, an accent included, is an ordinary URL.
  it.each(["https://a.example/promo%C3%A7%C3%A3o", "https://a.example/a%20b%2Fc?x=1", "https://a.example/"])(
    "lets %s pass",
    (url) => expect(safeForCmd(url, env)).toBe(true),
  );
});

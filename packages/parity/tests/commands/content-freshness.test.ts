import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  compareDecofiles,
  contentFreshness,
  readMainBlocks,
} from "../../src/commands/content-freshness.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const CAND = "https://cand.example.com";
const HOME = { __resolveType: "website/pages/Page.tsx", path: "/", sections: [] };
const HEADER = { __resolveType: "site/sections/Header.tsx", logo: "a.png", links: [1, 2] };
// The main side, keyed as the build keys it: ONE decodeURIComponent of the stem.
const MAIN = { "pages-Home Page": HOME, Header: HEADER };

let repo: string;
let restore: (() => void) | undefined;

function git(...args: string[]) {
  execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "parity-freshness-"));
  mkdirSync(join(repo, ".deco/blocks"), { recursive: true });
  writeFileSync(join(repo, ".deco/blocks/pages-Home%20Page.json"), JSON.stringify(HOME));
  writeFileSync(join(repo, ".deco/blocks/Header.json"), JSON.stringify(HEADER, null, 2));
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "blocks");
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));
afterEach(() => restore?.());

function serve(body: unknown, status = 200, headers: Record<string, string> = {}) {
  restore = mockFetch({
    [`${CAND}/.decofile`]: {
      status,
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    },
  }).restore;
}

describe("readMainBlocks", () => {
  it("reads every block at the ref, decoding filenames to decofile keys", () => {
    const blocks = readMainBlocks(repo, "main");
    // Floor: both files must come back, or "fresh" below would be vacuous.
    expect([...blocks.keys()].sort()).toEqual(["Header", "pages-Home Page"]);
    expect(blocks.get("Header")).toEqual([{ name: "Header", value: HEADER }]);
  });
});

describe("compareDecofiles — filename encodings", () => {
  const PLP = { path: "/c" };
  // `%2520` on disk: the current build serves it once-decoded (`%20`), older
  // builds fully decoded; a second file with `%20` is the same block.
  const main = new Map([
    [
      "pages-Category Page",
      [
        { name: "pages-Category%20Page", value: PLP },
        { name: "pages-Category Page", value: { path: "/old" } },
      ],
    ],
  ]);

  it("matches the block under either served key, against any of its files", () => {
    for (const key of ["pages-Category%20Page", "pages-Category Page"]) {
      expect(compareDecofiles(main, { [key]: PLP })).toEqual({
        missing: [],
        differing: [],
        servedOnly: [],
      });
    }
  });

  it("still flags content no file on main has", () => {
    expect(compareDecofiles(main, { "pages-Category Page": { path: "/x" } }).differing).toEqual([
      "pages-Category Page",
    ]);
  });
});

describe("content-freshness", () => {
  it("false-positive guard: served identical to main (key order, whitespace aside) → fresh", async () => {
    // Pretty-printed on disk, compact and reordered when served — same content.
    serve(
      {
        Header: { links: [1, 2], logo: "a.png", __resolveType: HEADER.__resolveType },
        "pages-Home Page": HOME,
      },
      200,
      {
        etag: '"abc123"',
      },
    );
    const r = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(r.status).toBe("fresh");
    expect(r.mainCount).toBe(2);
    expect(r.servedRevision).toBe("abc123");
    expect(r.missing).toEqual([]);
    expect(r.differing).toEqual([]);
  });

  it("served-only blocks (build-generated redirects) do not make it stale", async () => {
    serve({ ...MAIN, "redirect-csv-0": { from: "/a", to: "/b" } });
    const r = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(r.status).toBe("fresh");
    expect(r.servedOnly).toEqual(["redirect-csv-0"]);
  });

  it("a block on main but not served, and one served with old content → stale, both named", async () => {
    serve({ Header: { ...HEADER, logo: "old.png" } });
    const r = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(r.status).toBe("stale");
    expect(r.missing).toEqual(["pages-Home Page"]);
    expect(r.differing).toEqual(["Header"]);
  });

  it("an empty served decofile is stale, not fresh", async () => {
    serve({});
    const r = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(r.status).toBe("stale");
    expect(r.missing).toHaveLength(2);
  });

  it("unreadable served content → inconclusive with the reason, never fresh", async () => {
    serve("", 404);
    const notFound = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(notFound.status).toBe("inconclusive");
    expect(notFound.reason).toMatch(/404/);
    restore?.();

    // The catch-all route answers 200 with the HTML shell when /.decofile is not wired.
    serve("<!doctype html><html></html>", 200, { "content-type": "text/html" });
    const html = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(html.status).toBe("inconclusive");
    expect(html.reason).toMatch(/JSON/);
    restore?.();

    restore = mockFetch({ [`${CAND}/.decofile`]: { error: "ECONNREFUSED" } }).restore;
    const down = await contentFreshness({ cand: CAND, repo, ref: "main" });
    expect(down.status).toBe("inconclusive");
    expect(down.reason).toMatch(/ECONNREFUSED/);
  });

  it("nothing to compare on the main side → inconclusive, not fresh", async () => {
    serve(MAIN);
    const badRef = await contentFreshness({ cand: CAND, repo, ref: "no-such-ref" });
    expect(badRef.status).toBe("inconclusive");

    const empty = mkdtempSync(join(tmpdir(), "parity-freshness-empty-"));
    try {
      execFileSync("git", ["-C", empty, "init", "-q", "-b", "main"]);
      execFileSync("git", [
        "-C",
        empty,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      ]);
      const r = await contentFreshness({ cand: CAND, repo: empty, ref: "main" });
      expect(r.status).toBe("inconclusive");
      expect(r.reason).toMatch(/\.deco\/blocks/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

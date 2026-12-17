import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  filterInScope,
  inScope,
  loadRoutesScope,
  previewRoutes,
  resolveRoutesScope,
  writeRoutesScope,
} from "../../src/scope/routes.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmpDir = () => makeTmpDir().path;

const scope = { allow: ["/inspira", "/inspira/**"], deny: ["/inspira/draft/**"] };

describe("inScope", () => {
  const cases: [string, boolean][] = [
    ["/inspira", true],
    ["/inspira/", true],
    ["/inspira/blog/dicas", true],
    ["https://loja.example.com/inspira/blog?x=1#h", true],
    ["/inspirador", false], // prefix of a segment is not the subtree
    ["/electrolux", false],
    ["/eletrodomesticos/fogao", false],
    ["/", false],
    ["/inspira/draft/a", false], // deny beats allow
    ["/account", false],
  ];
  it("has a floor", () => expect(cases.length).toBeGreaterThan(8));
  it.each(cases)("%s -> %s", (path, want) => expect(inScope(path, scope)).toBe(want));

  it("a bare pattern is exact, * is one segment", () => {
    const s = { allow: ["/a", "/b/*/c"], deny: [] };
    expect(inScope("/a/x", s)).toBe(false);
    expect(inScope("/b/x/c", s)).toBe(true);
    expect(inScope("/b/x/y/c", s)).toBe(false);
  });
  it("an unparseable URL is out, never guessed in", () => expect(inScope("http://", scope)).toBe(false));
});

describe("pairs and filtering", () => {
  it("a pair is filtered by its PROD path; cand follows it", () => {
    const s = { allow: ["/ecoplus"], deny: [] };
    const pairs = [{ prod: "/ecoplus", cand: "/inspira/ecoplus" }, { prod: "/inspira/x", cand: "/inspira/x" }];
    expect(filterInScope(pairs, s, (p) => p.prod).kept.map((p) => p.cand)).toEqual(["/inspira/ecoplus"]);
  });
  it("filterInScope reports what it dropped; no scope drops nothing", () => {
    const urls = ["/inspira/a", "/electrolux", "/inspira"];
    const r = filterInScope(urls, scope, (u) => u);
    expect(r.kept).toEqual(["/inspira/a", "/inspira"]);
    expect(r.dropped).toEqual(["/electrolux"]);
    expect(filterInScope(urls, null, (u) => u).dropped).toEqual([]);
  });
  it("preview splits plan pages and seen routes", () => {
    const p = previewRoutes(scope, ["/inspira/x", "/electrolux"], ["/account", "/inspira/y", "/inspira/y/"]);
    expect(p.plan).toEqual({ in: ["/inspira/x"], out: ["/electrolux"] });
    expect(p.seen).toEqual({ in: ["/inspira/y"], out: ["/account"] });
  });
});

describe("routes.json resolution", () => {
  it("absent = none (opt-in), loadRoutesScope = null", () => {
    const d = tmpDir();
    expect(resolveRoutesScope(d).state).toBe("none");
    expect(loadRoutesScope(d)).toBeNull();
    expect(loadRoutesScope(undefined)).toBeNull();
  });
  it.each([
    ["empty allow", '{"allow":[]}'],
    ["corrupt json", "{nope"],
    ["pattern without slash", '{"allow":["inspira"]}'],
    ["wrong type", '{"allow":"/inspira"}'],
  ])("%s is a visible error, not 'none' and not 'nothing allowed'", (_n, body) => {
    const d = tmpDir();
    writeFileSync(join(d, "routes.json"), body);
    expect(resolveRoutesScope(d).state).toBe("invalid");
    expect(() => loadRoutesScope(d)).toThrow(/invalid/);
  });
  it("write is validated, atomic and logs routes-changed {by, from, to}", () => {
    const d = tmpDir();
    writeRoutesScope(d, { allow: ["/inspira", "/inspira/**"] }, "cli");
    writeRoutesScope(d, { allow: ["/inspira/**"], deny: ["/inspira/x"] }, "hub");
    expect(loadRoutesScope(d)?.deny).toEqual(["/inspira/x"]);
    const ev = readFileSync(join(d, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const changed = ev.filter((e) => e.type === "routes-changed");
    expect(changed).toHaveLength(2);
    expect(changed[0].from).toBeNull();
    expect(changed[1]).toMatchObject({ by: "hub", from: { allow: ["/inspira", "/inspira/**"] } });
    expect(() => writeRoutesScope(d, { allow: [] }, "cli")).toThrow();
    expect(() => writeRoutesScope(d, { allow: ["nope"] }, "cli")).toThrow();
  });
});

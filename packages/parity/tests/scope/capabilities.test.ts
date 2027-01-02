import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { BASELINE, CAPABILITIES, type Capability, capabilitiesOff, offOwner, resolveCapabilities, writeCapabilities } from "../../src/scope/capabilities.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const COMMERCE: Capability[] = ["purchase-journey", "catalog", "login"];
const put = (dir: string, file: string, v: unknown) =>
  writeFileSync(join(dir, file), typeof v === "string" ? v : JSON.stringify(v));
const dirWith = (files: Record<string, unknown> = {}) => {
  const dir = makeTmpDir().path;
  for (const [f, v] of Object.entries(files)) put(dir, f, v);
  return dir;
};
const off = (dir: string) => {
  const r = resolveCapabilities(dir);
  if (r.state === "invalid") throw new Error(r.reason);
  return Object.entries(r.capabilities).filter(([, c]) => !c.enabled).map(([id]) => id).sort();
};
const events = (dir: string) => readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("the map", () => {
  const agents = readdirSync(resolve(__dirname, "../../../../agents"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.replace(/\.md$/, ""));
  const checks = Object.keys(ALL_CHECKS_BY_NAME);

  it("read a real set of checks and agents", () => {
    expect(checks.length).toBeGreaterThan(50);
    expect(agents.length).toBeGreaterThan(15);
  });
  it("places every check and every agent exactly once", () => {
    const owned = (k: "checks" | "agents") =>
      [...Object.values(CAPABILITIES).flatMap((c): readonly string[] => c[k]), ...BASELINE[k]].sort();
    expect(owned("checks")).toEqual([...checks].sort());
    expect(owned("agents")).toEqual([...agents].sort());
  });
});

describe("defaults", () => {
  it("a content site starts without the commerce capabilities, each with its reason", () => {
    const dir = dirWith({ "migration.json": { siteProfile: "content" } });
    expect(off(dir)).toEqual([...COMMERCE].sort());
    const r = resolveCapabilities(dir);
    expect(r.state === "none" && r.capabilities.catalog).toEqual({ enabled: false, source: "default", reason: "siteProfile: content", reasonCode: "content-site" });
  });
  it("FALSE POSITIVE guard: a store, or a migration with nothing recorded, starts with everything", () => {
    expect(off(dirWith())).toEqual([]);
    // The orchestrator seeds null, before discovery decides.
    expect(off(dirWith({ "migration.json": { siteProfile: null }, "intake.json": {} }))).toEqual([]);
    // "do not move the catalog" is not "this store has no products"
    expect(off(dirWith({ "migration.json": { siteProfile: "commerce" }, "intake.json": { scope: { catalog: false } } }))).toEqual([]);
  });
  it("the intake's opt-outs count", () => {
    expect(off(dirWith({ "intake.json": { scope: { cmsContent: false }, accounts: { loginTest: "none" } } }))).toEqual(["cms-content", "login"]);
  });
});

describe("invalid is never 'all on'", () => {
  it.each([
    ["corrupt JSON", { "capabilities.json": "{" }],
    ["unknown capability", { "capabilities.json": { enabled: { checkout: false } } }],
    ["unknown capability in reasons", { "capabilities.json": { enabled: {}, reasons: { checkout: "x" } } }],
    ["not a boolean", { "capabilities.json": { enabled: { perf: "no" } } }],
    ["no enabled", { "capabilities.json": {} }],
    ["null", { "capabilities.json": "null" }],
    ["corrupt migration.json, which the defaults come from", { "migration.json": "{" }],
    ["migration.json is null", { "migration.json": "null" }],
    ["migration.json is a list", { "migration.json": [] }],
    ["migration.json is a string", { "migration.json": '"x"' }],
    ["intake.json is null", { "intake.json": "null" }],
    ["intake.json is a list", { "intake.json": [] }],
    ["intake.json is a string", { "intake.json": '"x"' }],
    ["a mistyped siteProfile", { "migration.json": { siteProfile: "Content" } }],
  ])("%s", (_, files) => {
    const dir = dirWith(files);
    expect(resolveCapabilities(dir).state).toBe("invalid");
    expect(() => writeCapabilities(dir, { perf: true }, { by: "t" })).toThrow(/invalid/);
  });
});

describe("writer", () => {
  it("records the decision, its reason and the event", () => {
    const dir = dirWith();
    writeCapabilities(dir, { perf: false }, { by: "owner", reason: "another team" });
    expect(off(dir)).toEqual(["perf"]);
    const ev = events(dir);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "capabilities-changed", by: "owner", from: { perf: true, login: true }, to: { perf: false, login: true } });
    writeCapabilities(dir, { perf: true }, { by: "owner" });
    expect(off(dir)).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "capabilities.json"), "utf8")).reasons).toEqual({}); // no stale reason
  });
  it("does not freeze the defaults: a profile recorded after an edit still applies", () => {
    const dir = dirWith();
    writeCapabilities(dir, { perf: false }, { by: "t", reason: "x" });
    put(dir, "migration.json", { siteProfile: "content" });
    expect(off(dir)).toEqual([...COMMERCE, "perf"].sort());
  });
  it("a decision beats the default, and restating an off keeps its reason", () => {
    const dir = dirWith({ "migration.json": { siteProfile: "content" } });
    writeCapabilities(dir, { catalog: true, login: false }, { by: "t" });
    expect(off(dir)).toEqual(["login", "purchase-journey"]);
    const r = resolveCapabilities(dir);
    expect(r.state === "valid" && r.capabilities.login).toEqual({ enabled: false, source: "file", reason: "siteProfile: content" });
  });
  it("refuses an off with no reason and an unknown name, and writes nothing", () => {
    const dir = dirWith();
    expect(() => writeCapabilities(dir, { perf: false }, { by: "t" })).toThrow(/reason/);
    expect(() => writeCapabilities(dir, { checkout: true }, { by: "t" })).toThrow(/unknown capability checkout/);
    expect(resolveCapabilities(dir).state).toBe("none");
  });
});

describe("offOwner for agents (what a dispatcher asks)", () => {
  it("names the capability and reason of an agent that is off, and nothing for the others", () => {
    const off = capabilitiesOff(dirWith({ "migration.json": { siteProfile: "content" } }));
    expect(offOwner(off, "agents", "catalog-migrator")).toEqual({ capability: "catalog", reason: "siteProfile: content", source: "default" });
    expect(offOwner(off, "agents", "cms-writer")).toBeUndefined();
    expect(offOwner(off, "agents", "fixer")).toBeUndefined();
  });
});

describe("the command", () => {
  // A real process: the defect was in the option wiring, and the default folder depends on the cwd.
  const run = (cwd: string, ...args: string[]) =>
    spawnSync("bun", [resolve(__dirname, "../../src/cli.ts"), "capabilities", ...args], { cwd, encoding: "utf8" });
  const edit = ["disable", "perf", "--reason", "t"];

  it.each([
    ["before the subcommand", ["--dir", "X", ...edit], "X"],
    ["after the subcommand", [...edit, "--dir", "X"], "X"],
    ["on both sides, the nearest wins", ["--dir", "Y", ...edit, "--dir", "X"], "X"],
    ["before `enable`", ["--dir", "X", "enable", "perf"], "X"],
    ["before `set`", ["--dir", "X", "set", "perf", "--reason", "t"], "X"],
    ["absent", edit, ".parity"],
  ])("--dir %s: only that folder is written", (_, args, target) => {
    const cwd = makeTmpDir().path;
    const r = run(cwd, ...args);
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(cwd)).toEqual([target]);
    expect(readdirSync(join(cwd, target)).sort()).toEqual(["capabilities.json", "events.jsonl"]);
  }, 30_000);

  it("a mistyped subcommand is an error and writes nothing", () => {
    const cwd = makeTmpDir().path;
    const r = run(cwd, "disabel", "perf");
    expect(r.status).toBe(1); // commander's usage error, not a crash of the runtime
    expect(r.stderr).toContain("too many arguments for 'capabilities'");
    expect(existsSync(join(cwd, ".parity"))).toBe(false);
  }, 30_000);
});

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseIntake } from "../../src/intake/schema.ts";
import { type QaInitOptions, qaInitCommand, qaProfilesCommand } from "../../src/qa/init.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("parity qa init", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const NOW = new Date("2026-12-17T10:00:00Z");
  const never = async () => {
    throw new Error("the page must not be read");
  };
  const init = (o: Partial<QaInitOptions> = {}) =>
    qaInitCommand({ dir, url: "https://prod.example", kind: "fresh-to-tanstack", site: "commerce", now: NOW, json: true, ask: async () => null, ...o });
  const written = () => parseIntake(JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"))).intake;

  beforeEach(() => {
    tmp = makeTmpDir("qa-init-");
    dir = join(tmp.path, ".parity");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  it("writes intake.json and nothing else, with the qa block", async () => {
    expect(await init({ pages: "/, /p/x", target: 90, cand: "https://cand.example" })).toBe(0);
    expect(readdirSync(dir)).toEqual(["intake.json"]); // no migration.json, plan or events
    const i = written();
    expect(i).toMatchObject({
      kind: "framework",
      site: { prodUrl: "https://prod.example" },
      scope: { pages: ["/", "/p/x"] },
      qa: { profile: "fresh-to-tanstack", candUrl: "https://cand.example", target: 90, site: { kind: "commerce" }, createdAt: NOW.toISOString() },
    });
  });

  it("never fills the profile by itself: no --kind and nobody to ask is a refusal, and nothing is written", async () => {
    expect(await init({ kind: undefined })).toBe(2);
    expect(existsSync(join(dir, "intake.json"))).toBe(false);
  });

  it("asks when it can, and takes the answer as given (a profile id or its intake kind)", async () => {
    expect(await init({ kind: undefined, ask: async () => "storefront-replatform" })).toBe(0);
    expect(written()?.qa?.profile).toBe("io-to-faststore");
    expect(await init({ kind: undefined, force: true, ask: async () => "bogus" })).toBe(2);
    expect(written()?.qa?.profile).toBe("io-to-faststore"); // the refusal left the file alone
  });

  it("does not ask when --kind is given", async () => {
    const ask = vi.fn(async () => "new-site");
    expect(await init({ ask })).toBe(0);
    expect(ask).not.toHaveBeenCalled();
    expect(written()?.qa?.profile).toBe("fresh-to-tanstack");
  });

  it("leaves target absent when not given: no default", async () => {
    await init();
    expect(written()?.qa).not.toHaveProperty("target");
  });

  it("does not overwrite an intake, unless told to", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "intake.json"), "{}");
    expect(await init()).toBe(2);
    expect(readFileSync(join(dir, "intake.json"), "utf8")).toBe("{}");
    expect(await init({ force: true })).toBe(0);
    expect(written()?.qa).toBeDefined();
  });

  it("refuses a dir that belongs to a migration", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), "{}");
    expect(await init()).toBe(2);
    expect(existsSync(join(dir, "intake.json"))).toBe(false);
  });

  it("new-site has no prod: --cand is the site, --url is refused, and the intake still validates", async () => {
    expect(await init({ kind: "new-site", url: "https://prod.example" })).toBe(2);
    expect(await init({ kind: "new-site", url: undefined })).toBe(2); // no --cand either
    expect(await init({ kind: "new-site", url: undefined, cand: "https://new.example" })).toBe(0);
    const i = written();
    expect(i?.site.prodUrl).toBeUndefined();
    expect(i?.qa).toMatchObject({ profile: "new-site", candUrl: "https://new.example" });
  });

  it("a profile that pairs with prod needs --url", async () => {
    expect(await init({ url: undefined })).toBe(2);
  });

  it("rejects bad answers instead of writing them", async () => {
    expect(await init({ site: "shop" })).toBe(2);
    expect(await init({ target: 140 })).toBe(2);
    expect(await init({ pages: "cart" })).toBe(2);
    expect(existsSync(join(dir, "intake.json"))).toBe(false);
  });

  it("detects store versus content and records the evidence; --site skips the detection", async () => {
    const detectSite = vi.fn(async () => ({ kind: "content" as const, evidence: "detected from portal.example: no commerce signal on the home page" }));
    await init({ site: undefined, detectSite });
    expect(written()?.qa?.site).toEqual({ kind: "content", evidence: expect.stringContaining("no commerce signal") });
    await init({ site: "commerce", detectSite: never, force: true });
    expect(written()?.qa?.site?.evidence).toContain("owner");
  });

  it("records nothing about the site when it cannot be read, rather than guessing", async () => {
    await init({ site: undefined, detectSite: async () => null });
    expect(written()?.qa).not.toHaveProperty("site");
  });

  it("`qa profiles` prints the table in the three shapes", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(qaProfilesCommand({ md: true })).toBe(0);
    expect(String(out.mock.calls[0]?.[0])).toContain("# QA profiles");
    expect(qaProfilesCommand({})).toBe(0);
    expect(qaProfilesCommand({ json: true })).toBe(0);
  });
});

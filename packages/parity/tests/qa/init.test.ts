import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseQaContract } from "../../src/qa/contract.ts";
import {
  type QaInitOptions,
  parseTarget,
  qaAttestCommand,
  qaInitCommand,
  qaProfilesCommand,
  qaShowCommand,
} from "../../src/qa/init.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("parity qa init", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const NOW = new Date("2026-12-17T10:00:00Z");
  const never = async () => {
    throw new Error("the page must not be read");
  };
  const init = (o: Partial<QaInitOptions> = {}) =>
    qaInitCommand({
      dir,
      url: "https://prod.example",
      kind: "fresh-to-tanstack",
      site: "commerce",
      now: NOW,
      json: true,
      ask: async () => null,
      ...o,
    });
  const written = () =>
    parseQaContract(JSON.parse(readFileSync(join(dir, "qa.json"), "utf8"))).contract;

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

  it("writes qa.json and nothing else: no intake.json, no migration.json, no plan", async () => {
    expect(await init({ pages: "/, /p/x", target: "90", cand: "https://cand.example" })).toBe(0);
    expect(readdirSync(dir)).toEqual(["qa.json"]);
    expect(written()).toEqual({
      version: 1,
      profile: "fresh-to-tanstack",
      prodUrl: "https://prod.example",
      candUrl: "https://cand.example",
      site: { kind: "commerce", evidence: "stated by the owner (--site)" },
      pages: ["/", "/p/x"],
      target: 90,
      createdAt: NOW.toISOString(),
    });
  });

  it("never touches an intake.json, even with --force (it is a migration's contract)", async () => {
    mkdirSync(dir, { recursive: true });
    const intake = JSON.stringify({ kind: "framework", site: { prodUrl: "https://prod.example" } });
    writeFileSync(join(dir, "intake.json"), intake);
    expect(await init()).toBe(0);
    expect(await init({ force: true, target: 80 })).toBe(0);
    expect(readFileSync(join(dir, "intake.json"), "utf8")).toBe(intake);
    expect(written()?.target).toBe(80);
  });

  it("never fills the profile by itself: no --kind and nobody to ask is a refusal, and nothing is written", async () => {
    expect(await init({ kind: undefined })).toBe(2);
    expect(existsSync(join(dir, "qa.json"))).toBe(false);
  });

  it("asks when it can, and takes the answer as given (a profile id or its intake kind)", async () => {
    expect(await init({ kind: undefined, ask: async () => "storefront-replatform" })).toBe(0);
    expect(written()?.profile).toBe("io-to-faststore");
    expect(await init({ kind: undefined, force: true, ask: async () => "bogus" })).toBe(2);
    expect(written()?.profile).toBe("io-to-faststore"); // the refusal left the file alone
  });

  it("does not ask when --kind is given", async () => {
    const ask = vi.fn(async () => "new-site");
    expect(await init({ ask })).toBe(0);
    expect(ask).not.toHaveBeenCalled();
    expect(written()?.profile).toBe("fresh-to-tanstack");
  });

  it("leaves target absent when not given: no default", async () => {
    await init();
    expect(written()).not.toHaveProperty("target");
  });

  it("refuses an empty or non-numeric --target instead of reading it as 0", async () => {
    expect(parseTarget("")).toHaveProperty("error");
    expect(parseTarget("  ")).toHaveProperty("error");
    expect(parseTarget("abc")).toHaveProperty("error");
    expect(parseTarget("140")).toHaveProperty("error");
    expect(parseTarget("0")).toEqual({ target: 0 }); // 0 typed on purpose is still a target
    expect(parseTarget(" 85 ")).toEqual({ target: 85 });
    expect(await init({ target: "" })).toBe(2);
    expect(existsSync(join(dir, "qa.json"))).toBe(false);
  });

  it("normalises and de-duplicates --pages, so /a and /a/ are one page", async () => {
    expect(await init({ pages: "/a,/a/,/b, /a//, /b?x=1" })).toBe(0);
    expect(written()?.pages).toEqual(["/a", "/b", "/b?x=1"]);
  });

  it("does not overwrite qa.json, unless told to", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "qa.json"), "{}");
    expect(await init()).toBe(2);
    expect(readFileSync(join(dir, "qa.json"), "utf8")).toBe("{}");
    expect(await init({ force: true })).toBe(0);
    expect(written()?.profile).toBe("fresh-to-tanstack");
  });

  it("refuses a dir that belongs to a migration", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), "{}");
    expect(await init()).toBe(2);
    expect(existsSync(join(dir, "qa.json"))).toBe(false);
  });

  it("new-site has no prod: --cand is the site, --url is refused", async () => {
    expect(await init({ kind: "new-site", url: "https://prod.example" })).toBe(2);
    expect(await init({ kind: "new-site", url: undefined })).toBe(2); // no --cand either
    expect(await init({ kind: "new-site", url: undefined, cand: "https://new.example" })).toBe(0);
    expect(written()).toMatchObject({ profile: "new-site", candUrl: "https://new.example" });
    expect(written()).not.toHaveProperty("prodUrl");
  });

  it("refuses a --cand that is the same site as --url, however spelled, and writes nothing", async () => {
    for (const cand of [
      "https://prod.example",
      "https://prod.example/shop",
      "https://Prod.example",
      "https://prod.example:443",
      "http://prod.example:80",
    ]) {
      expect(await init({ cand }), cand).toBe(2);
      expect(existsSync(join(dir, "qa.json")), cand).toBe(false);
    }
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(
      "is the same site as --url",
    );
  });

  it("accepts a www. prod with its apex as the candidate: two hosts", async () => {
    expect(await init({ url: "https://www.prod.example", cand: "https://prod.example" })).toBe(0);
    expect(existsSync(join(dir, "qa.json"))).toBe(true);
  });

  it("an address with no scheme is called invalid, not 'the same site'", async () => {
    expect(await init({ url: "prod.example", cand: "preview.prod.example" })).toBe(2);
    const out = [...vi.mocked(console.log).mock.calls.flat(), ...vi.mocked(console.error).mock.calls.flat()].join("\n");
    expect(out).toContain("is not a URL");
    expect(out).not.toContain("is the same site");
  });

  it("the --pages warning says what really happens per profile (new-site has no coverage item)", async () => {
    const said = () => vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(
      await init({ kind: "new-site", url: undefined, cand: "https://new.example", json: false }),
    ).toBe(0);
    expect(said()).toContain("has no coverage item");
    expect(said()).toContain("cards item stays unknown");
    expect(said()).not.toContain("coverage item fails");
    vi.mocked(console.log).mockClear();
    expect(await init({ force: true, json: false })).toBe(0);
    expect(said()).toContain("coverage item fails and the cards item stays unknown");
  });

  it("a --cand on another port of the same host is another site: accepted", async () => {
    expect(await init({ url: "http://localhost:3000", cand: "http://localhost:4000" })).toBe(0);
    expect(written()).toMatchObject({
      prodUrl: "http://localhost:3000",
      candUrl: "http://localhost:4000",
    });
  });

  it("a profile that pairs with prod needs --url", async () => {
    expect(await init({ url: undefined })).toBe(2);
  });

  it("rejects bad answers instead of writing them", async () => {
    expect(await init({ site: "shop" })).toBe(2);
    expect(await init({ target: 140 })).toBe(2);
    expect(await init({ pages: "cart" })).toBe(2);
    expect(existsSync(join(dir, "qa.json"))).toBe(false);
  });

  it("FALSE POSITIVE guard: a detected 'content' home is a suggestion only, never the site kind", async () => {
    // A headless store whose home shows no commerce signal: reading that as content would drop
    // login, checkout and the purchase journey from readiness.
    const detectSite = vi.fn(async () => ({
      kind: "content" as const,
      evidence: "detected from store.example: no commerce signal on the home page",
    }));
    expect(await init({ site: undefined, detectSite })).toBe(0);
    expect(written()).not.toHaveProperty("site");
    expect(written()?.siteSuggestion).toEqual({
      kind: "content",
      evidence: expect.stringContaining("no commerce signal"),
    });
    // the owner's --site is the only way to say content, and it skips the detection
    await init({ site: "content", detectSite: never, force: true });
    expect(written()?.site).toEqual({ kind: "content", evidence: "stated by the owner (--site)" });
    expect(written()).not.toHaveProperty("siteSuggestion");
  });

  it("records nothing about the site when it cannot be read, rather than guessing", async () => {
    await init({ site: undefined, detectSite: async () => null });
    expect(written()).not.toHaveProperty("site");
    expect(written()).not.toHaveProperty("siteSuggestion");
  });

  it("`qa profiles` prints the table in the three shapes", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(qaProfilesCommand({ md: true })).toBe(0);
    expect(String(out.mock.calls[0]?.[0])).toContain("# QA profiles");
    expect(qaProfilesCommand({})).toBe(0);
    expect(qaProfilesCommand({ json: true })).toBe(0);
  });

  describe("attest", () => {
    const AT = new Date(Date.now() - 60_000);
    it("records a human attestation only for an item the profile marks attest", async () => {
      expect(await init({ kind: "platform-change", cand: "https://cand.example" })).toBe(0);
      // checkout: no run can judge it after a backend swap, so a person may attest it
      expect(
        qaAttestCommand({
          dir,
          item: "checkout",
          by: "qa owner",
          note: "paid with Pix on cand.example, order created",
          now: AT,
          json: true,
        }),
      ).toBe(0);
      expect(written()?.attestations).toEqual({
        checkout: {
          by: "qa owner",
          note: "paid with Pix on cand.example, order created",
          at: AT.toISOString(),
          cand: "cand.example", // the candidate it vouches for
        },
      });
      // login is read from the runs: an attestation must never stand in for a measurement that exists
      expect(
        qaAttestCommand({ dir, item: "login", by: "xyz", note: "worked for me", json: true }),
      ).toBe(2);
      expect(written()?.attestations).not.toHaveProperty("login");
    });

    it("needs who and what, and a valid qa.json", async () => {
      const ok = { dir, item: "checkout", by: "qa owner", note: "paid with Pix", json: true };
      expect(qaAttestCommand(ok)).toBe(2); // no qa.json
      await init({ kind: "platform-change", cand: "https://cand.example" });
      expect(qaAttestCommand({ ...ok, by: "" })).toBe(2);
      expect(qaAttestCommand({ ...ok, note: undefined })).toBe(2);
      // one or two characters is not an account of what was checked
      expect(qaAttestCommand({ ...ok, by: "a" })).toBe(2);
      expect(qaAttestCommand({ ...ok, note: "ok" })).toBe(2);
      expect(qaAttestCommand({ ...ok, by: "  a ", note: "  b  " })).toBe(2);
      expect(written()?.attestations).toBeUndefined();
      writeFileSync(join(dir, "qa.json"), "{ not json");
      expect(qaAttestCommand(ok)).toBe(2);
    });

    it("refuses when qa.json names no candidate: there is nothing to tie it to", async () => {
      await init({ kind: "platform-change" }); // no --cand
      expect(
        qaAttestCommand({ dir, item: "checkout", by: "qa owner", note: "paid with Pix", json: true }),
      ).toBe(2);
      expect(written()?.attestations).toBeUndefined();
    });

    it("qa.json refuses an attestation dated in the future, and a trivial by/note", () => {
      const base = {
        version: 1,
        profile: "platform-change",
        prodUrl: "https://prod.example",
        candUrl: "https://cand.example",
        createdAt: "2026-12-01T00:00:00Z",
      };
      const att = (over: Record<string, unknown>) =>
        parseQaContract({
          ...base,
          attestations: {
            checkout: {
              by: "qa owner",
              note: "paid with Pix",
              cand: "cand.example",
              at: new Date(Date.now() - 1000).toISOString(),
              ...over,
            },
          },
        });
      expect(att({}).errors).toBeUndefined();
      // a few minutes of clock skew is tolerated, a day ahead is not
      expect(att({ at: new Date(Date.now() + 60_000).toISOString() }).errors).toBeUndefined();
      expect(att({ at: new Date(Date.now() + 86_400_000).toISOString() }).errors?.join()).toContain(
        "attestations.checkout.at",
      );
      expect(att({ by: "a" }).errors?.join()).toContain("attestations.checkout.by");
      expect(att({ note: " ok " }).errors?.join()).toContain("attestations.checkout.note");
    });

    it("a profile with nothing to attest refuses every item", async () => {
      await init();
      expect(
        qaAttestCommand({ dir, item: "checkout", by: "qa owner", note: "paid with Pix", json: true }),
      ).toBe(2);
    });
  });

  describe("show", () => {
    it("prints a valid qa.json and exits 2, listing every error, on an absent or invalid one", async () => {
      const log = vi.mocked(console.log);
      expect(qaShowCommand({ dir, json: true })).toBe(2);
      await init();
      log.mockClear();
      expect(qaShowCommand({ dir, json: true })).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        profile: "fresh-to-tanstack",
      });
      writeFileSync(
        join(dir, "qa.json"),
        JSON.stringify({
          version: 1,
          profile: "fresh-to-tanstack",
          kind: "new-site",
          createdAt: NOW.toISOString(),
        }),
      );
      log.mockClear();
      expect(qaShowCommand({ dir, json: true })).toBe(2);
      const out = JSON.parse(String(log.mock.calls[0]?.[0]));
      expect(out.ok).toBe(false);
      expect(out.errors.join(" ")).toMatch(/"kind"/); // a stray intake-style `kind` is named, not dropped
    });
  });
});

describe("parity qa CLI wiring", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("qa-cli-");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  /**
   * Run the real command tree; `process.exit` is captured instead of ending the test runner. A fresh
   * module per call: commander 12 keeps option values on the command between parses, so a second
   * parse of the same tree would inherit the first one's flags.
   */
  async function cli(...args: string[]): Promise<number | undefined> {
    vi.resetModules();
    const { program } = await import("../../src/cli.ts");
    let code: number | undefined;
    vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
      code = c;
    }) as never);
    program.exitOverride();
    await program.parseAsync(["node", "parity", ...args]);
    return code;
  }

  it("qa init passes every flag through, --target as typed, and writes qa.json", async () => {
    const dir = join(tmp.path, ".parity");
    const code = await cli(
      "qa",
      "init",
      "--dir",
      dir,
      "--kind",
      "commerce-backend-swap",
      "--url",
      "https://prod.example",
      "--cand",
      "https://cand.example",
      "--site",
      "commerce",
      "--pages",
      "/,/a,/a/",
      "--target",
      "85",
      "--json",
    );
    expect(code).toBe(0);
    const qa = JSON.parse(readFileSync(join(dir, "qa.json"), "utf8"));
    expect(qa).toMatchObject({
      profile: "platform-change",
      prodUrl: "https://prod.example",
      candUrl: "https://cand.example",
      site: { kind: "commerce" },
      pages: ["/", "/a"],
      target: 85,
    });
    expect(existsSync(join(dir, "intake.json"))).toBe(false);
  });

  it("an empty --target reaches the command as text and is refused", async () => {
    const dir = join(tmp.path, ".parity");
    expect(
      await cli(
        "qa",
        "init",
        "--dir",
        dir,
        "--kind",
        "fresh-to-tanstack",
        "--url",
        "https://prod.example",
        "--site",
        "commerce",
        "--target",
        "",
        "--json",
      ),
    ).toBe(2);
    expect(existsSync(join(dir, "qa.json"))).toBe(false);
  });

  it("qa attest and qa show are wired", async () => {
    const dir = join(tmp.path, ".parity");
    await cli(
      "qa",
      "init",
      "--dir",
      dir,
      "--kind",
      "platform-change",
      "--url",
      "https://prod.example",
      "--cand",
      "https://cand.example",
      "--site",
      "commerce",
      "--json",
    );
    expect(
      await cli(
        "qa",
        "attest",
        "checkout",
        "--dir",
        dir,
        "--by",
        "qa owner",
        "--note",
        "order placed with Pix",
        "--json",
      ),
    ).toBe(0);
    expect(await cli("qa", "show", "--dir", dir, "--json")).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "qa.json"), "utf8")).attestations.checkout.by).toBe(
      "qa owner",
    );
  });

  it("qa milestone passes every flag through (id, --name, --pages, --flows, --target, --remove)", async () => {
    const dir = join(tmp.path, ".parity");
    await cli("qa", "init", "--dir", dir, "--kind", "fresh-to-tanstack", "--url", "https://prod.example", "--cand", "https://cand.example", "--site", "commerce", "--pages", "/,/cart", "--json");
    expect(
      await cli("qa", "milestone", "cart", "--dir", dir, "--name", "Carrinho", "--pages", "/cart/,pdp", "--flows", "purchase-journey,checkout", "--target", "90", "--json"),
    ).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "qa.json"), "utf8")).milestones).toEqual([
      { id: "cart", name: "Carrinho", pages: ["/cart", "pdp"], flows: ["purchase-journey", "checkout"], target: 90 },
    ]);
    // a flow nothing judges, and an empty --target, reach the command as typed and are refused
    expect(await cli("qa", "milestone", "cart", "--dir", dir, "--flows", "purchse-journey", "--json")).toBe(2);
    expect(await cli("qa", "milestone", "cart", "--dir", dir, "--target", "", "--json")).toBe(2);
    expect(await cli("qa", "milestone", "cart", "--dir", dir, "--remove", "--json")).toBe(0);
    expect("milestones" in JSON.parse(readFileSync(join(dir, "qa.json"), "utf8"))).toBe(false);
  });
});

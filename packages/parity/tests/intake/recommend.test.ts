import { describe, expect, it } from "vitest";
import { detectFromPage } from "../../src/intake/detect.ts";
import { type Access, recommendFastStoreTarget, repoAccess } from "../../src/intake/recommend.ts";

describe("recommendFastStoreTarget", () => {
  const cases: Array<[Access, Access, string, RegExp]> = [
    [undefined, undefined, "faststore-deco-file", /was not stated, so it is not assumed/],
    [
      "none",
      "none",
      "faststore-deco-file",
      /neither the store's repository nor its VTEX configuration/,
    ],
    ["yes", "none", "faststore-deco-file", /the repository alone does not open the account/],
    ["none", "yes", "faststore-v4", /access to the store's VTEX configuration:/],
    ["yes", "yes", "faststore-v4", /VTEX configuration and its repository/],
  ];
  it.each(cases)("repo %s, configuration %s: %s", (repo, config, target, why) => {
    const r = recommendFastStoreTarget({ repo, config });
    expect(r.target).toBe(target);
    expect(r.reason).toMatch(why);
    // The other one is always offered, with what choosing it takes.
    expect(r.other.target).not.toBe(r.target);
    expect(r.other.reason.length).toBeGreaterThan(40);
  });

  it("covers every case of the table", () => {
    expect(cases.length).toBe(5);
    expect(new Set(cases.map((c) => c[2]))).toEqual(
      new Set(["faststore-deco-file", "faststore-v4"]),
    );
  });

  it("reads the intake's codeAccess", () => {
    expect([repoAccess("repo"), repoAccess("none"), repoAccess(undefined)]).toEqual([
      "yes",
      "none",
      undefined,
    ]);
  });
});

describe("the detection returns it", () => {
  const url = "https://www.acme.com.br/";
  const io = '<script>window.__RUNTIME__={}</script><script src="/render-runtime.js"></script>';
  it("for a VTEX IO store, by the access the person stated", () => {
    const none = detectFromPage(url, io, {}, { access: { repo: "none", config: "none" } });
    expect(none.faststore?.target).toBe("faststore-deco-file");
    expect(none.alternativeTargets).toEqual(["faststore-deco-file", "faststore-v4"]);
    const open = detectFromPage(url, io, {}, { access: { repo: "yes", config: "yes" } });
    expect(open.faststore?.target).toBe("faststore-v4");
    expect(open.alternativeTargets).toEqual(["faststore-v4", "faststore-deco-file"]);
  });

  it("false positive: a store that is not VTEX IO gets no FastStore recommendation", () => {
    const fresh = detectFromPage(
      url,
      '<script src="/_frsh/js/main.js"></script><div data-fresh-key>',
      {},
      {
        access: { config: "yes" },
      },
    );
    expect(fresh.platform).not.toBe("vtex-io");
    expect(fresh.faststore).toBeUndefined();
  });
});

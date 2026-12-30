import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANSWER_SOURCES,
  filingSiteKind,
  flagSiteKind,
  resolveSiteKind,
} from "../../src/qa/site-kind.ts";
import { SITE_KIND_SOURCES, type SiteKindRecord } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const QA = (site?: { kind: string; evidence: string }) => ({
  version: 1,
  profile: "new-site",
  candUrl: "https://portal.example",
  ...(site ? { site } : {}),
  createdAt: "2026-12-01T00:00:00Z",
});

describe("resolveSiteKind: one store/content answer for run, e2e and sweep", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("site-kind-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  const writeQa = (site?: { kind: string; evidence: string }) =>
    writeFileSync(join(dir, "qa.json"), JSON.stringify(QA(site)));
  const writeMigration = (siteProfile: string) =>
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ siteProfile }));

  it("the owner's qa.json answer decides, and detection is not even consulted", async () => {
    writeQa({ kind: "content", evidence: "stated by the owner (--site)" });
    writeMigration("commerce");
    const detect = vi.fn(async () => ({
      kind: "commerce" as const,
      evidence: "vtexassets in the home",
    }));
    const r = await resolveSiteKind({ dir, rcProfile: "commerce", detect });
    expect(r.ok && r.site).toMatchObject({ kind: "content", source: "qa.json" });
    expect(detect).not.toHaveBeenCalled();
  });

  it("walks the order: flag, qa.json, migration.json, .parityrc.json, golden, detection, default", async () => {
    const detect = async () => ({ kind: "content" as const, evidence: "no signal" });
    const step = async (i: Parameters<typeof resolveSiteKind>[0]) => {
      const r = await resolveSiteKind(i);
      if (!r.ok) throw new Error(r.error);
      return r.site.source;
    };
    writeQa({ kind: "content", evidence: "owner" });
    writeMigration("commerce");
    expect(
      await step({ dir, flag: "commerce", rcProfile: "content", golden: "content", detect }),
    ).toBe("flag");
    expect(await step({ dir, rcProfile: "commerce", golden: "content", detect })).toBe("qa.json");
    writeQa();
    // The migration's discovery decision beats a .parityrc.json in the target repo.
    expect(await step({ dir, rcProfile: "content", golden: "commerce", detect })).toBe(
      "migration.json",
    );
    const noMigration = join(tmp.path, "no-migration");
    mkdirSync(noMigration);
    expect(await step({ dir: noMigration, rcProfile: "content", golden: "commerce", detect })).toBe(
      "parityrc",
    );
    const empty = join(tmp.path, "empty");
    mkdirSync(empty);
    expect(await step({ dir: empty, golden: "content", detect })).toBe("golden");
    expect(await step({ dir: empty, detect })).toBe("detected");
    const r = await resolveSiteKind({ dir: empty, detect: async () => null });
    // An unreadable home is a store, said as such: not knowing is not evidence there is no store.
    expect(r.ok && r.site).toMatchObject({ kind: "commerce", source: "default" });
  });

  it("an explicit answer is never overridden by detection, whichever way detection reads", async () => {
    for (const [answer, detected] of [
      ["commerce", "content"],
      ["content", "commerce"],
    ] as const) {
      const r = await resolveSiteKind({
        dir,
        rcProfile: answer,
        detect: async () => ({ kind: detected, evidence: "x" }),
      });
      expect(r.ok && r.site.kind).toBe(answer);
    }
  });

  it("a caller's decision is used as is (sweep → e2e): nothing re-read", async () => {
    writeQa({ kind: "commerce", evidence: "owner" });
    const decided: SiteKindRecord = { kind: "content", source: "flag", evidence: "x" };
    const r = await resolveSiteKind({ dir, decided });
    expect(r.ok && r.site).toBe(decided);
  });

  it("an invalid flag value or an unreadable qa.json is an error, never a silent fall-through to detection", async () => {
    expect(flagSiteKind("shop").ok).toBe(false);
    writeFileSync(join(dir, "qa.json"), "{ not json");
    const r = await resolveSiteKind({
      dir,
      detect: async () => ({ kind: "commerce", evidence: "x" }),
    });
    expect(r.ok).toBe(false);
  });

  it("every source in the schema enum is either an answer or a reading, and the answers are the first four", () => {
    expect(SITE_KIND_SOURCES.length).toBe(7);
    expect([...ANSWER_SOURCES]).toEqual(SITE_KIND_SOURCES.slice(0, 4));
  });
});

describe("filingSiteKind: the kind a board filing acts on", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("filing-kind-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  const detectedContent: SiteKindRecord = {
    kind: "content",
    source: "detected",
    evidence: "no signal",
  };

  it("an answer readable at filing time beats a run's DETECTED kind", () => {
    const r = filingSiteKind({ dir, rcProfile: "commerce", recorded: detectedContent });
    expect(r.ok && r.site).toMatchObject({ kind: "commerce", source: "parityrc" });
  });

  it("a run's recorded ANSWER stands over the filing dir's files; the filing's own flag beats both", () => {
    const answered: SiteKindRecord = { kind: "content", source: "qa.json", evidence: "owner" };
    const r = filingSiteKind({ dir, rcProfile: "commerce", recorded: answered });
    expect(r.ok && r.site).toBe(answered);
    const f = filingSiteKind({ dir, flag: "commerce", recorded: answered });
    expect(f.ok && f.site).toMatchObject({ kind: "commerce", source: "flag" });
  });

  it("an answer read now with higher precedence beats a lower-precedence answer the run recorded", () => {
    writeFileSync(
      join(dir, "qa.json"),
      JSON.stringify({ ...QA({ kind: "commerce", evidence: "owner" }) }),
    );
    const rcAnswer: SiteKindRecord = { kind: "content", source: "parityrc", evidence: "rc" };
    const r = filingSiteKind({ dir, recorded: rcAnswer });
    expect(r.ok && r.site).toMatchObject({ kind: "commerce", source: "qa.json" });
  });

  it("no report and nobody answered: no kind at all, so nothing will be filtered", () => {
    const r = filingSiteKind({ dir });
    expect(r).toEqual({ ok: true, site: null });
  });
});

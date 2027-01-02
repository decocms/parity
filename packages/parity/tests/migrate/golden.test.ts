import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditStateLayout } from "../../src/commands/doctor.ts";
import { recoverGolden, replaceGolden } from "../../src/migrate/golden.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp: Array<() => void> = [];
afterEach(() => {
  for (const c of tmp.splice(0)) c();
});

/** A stand-in recording: only what replaceGolden reads (context.json) plus one payload file. */
function recording(root: string, name: string, recordedAt: string) {
  const d = join(root, name);
  mkdirSync(join(d, "files"), { recursive: true });
  writeFileSync(
    join(d, "context.json"),
    JSON.stringify({ recordedAt, prodUrl: "https://prod.example", candUrl: "http://localhost:3000" }),
  );
  writeFileSync(join(d, "files", "1-home.png"), "x");
  return d;
}

function setup() {
  const t = makeTmpDir("golden-");
  tmp.push(t.cleanup);
  const parity = join(t.path, ".parity");
  mkdirSync(parity);
  writeFileSync(join(parity, "migration.json"), JSON.stringify({ phase: "parity", queue: [] }));
  return { root: t.path, parity };
}

const events = (parity: string) =>
  readFileSync(join(parity, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("parity golden replace — one current recording", () => {
  it("installs the first recording, points state at it, and logs nothing to replace", () => {
    const { root, parity } = setup();
    const r = replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"), { score: 91 });
    expect(r.replaced).toBeNull();
    expect(existsSync(join(parity, "golden", "files", "1-home.png"))).toBe(true);
    // The first install is logged too: the log says when a golden began to exist.
    const first = events(parity).filter((e) => e.type === "golden-replaced");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ from: null, to: "2026-01-01T00:00:00Z", score: 91 });
    expect(events(parity).some((e) => e.type === "state-set" && e.key === "golden")).toBe(true);
    const state = JSON.parse(readFileSync(join(parity, "migration.json"), "utf8"));
    expect(state.golden).toEqual({
      path: "golden",
      recordedAt: "2026-01-01T00:00:00Z",
      prodUrl: "https://prod.example",
      candUrl: "http://localhost:3000",
      score: 91,
    });
    expect(state.queue).toEqual([]); // the rest of the state is untouched
  });

  it("points at the pages it holds production of, and never at production as the candidate", () => {
    const { root, parity } = setup();
    const at = (pairKey: string, viewport: string, status = 200) => ({
      ...{ url: `https://prod.example${pairKey}`, pass: "visual", pairKey, viewport, status },
    });
    const from = recording(root, "scratch1", "2026-01-01T00:00:00Z");
    writeFileSync(
      join(from, "context.json"),
      JSON.stringify({
        ...{ recordedAt: "2026-01-01T00:00:00Z", viewports: ["mobile", "desktop"] },
        ...{ prodUrl: "https://prod.example", candUrl: "https://prod.example" },
        prodPages: [
          ...[at("/", "mobile"), at("/", "desktop"), at("/half", "mobile")],
          ...[at("/down", "mobile"), at("/down", "desktop", 503)],
        ],
      }),
    );
    const { pointer } = replaceGolden(parity, from);
    expect(pointer.pages).toEqual(["/"]);
    expect(pointer).not.toHaveProperty("candUrl");
  });

  it("a second recording REPLACES the first: old files gone, one golden-replaced event, no golden-* dirs", () => {
    const { root, parity } = setup();
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    const second = recording(root, "scratch2", "2026-02-01T00:00:00Z");
    writeFileSync(join(second, "files", "2-plp.png"), "y");
    const r = replaceGolden(parity, second, { score: 94 });

    expect(r.replaced).toBe("2026-01-01T00:00:00Z");
    expect(existsSync(second)).toBe(false); // moved, not copied: no second 300 MB
    expect(existsSync(join(root, "scratch1"))).toBe(false);
    expect(existsSync(join(parity, "golden", "files", "2-plp.png"))).toBe(true);
    const ev = events(parity).filter((e) => e.type === "golden-replaced" && e.from !== null);
    expect(ev).toHaveLength(1); // floor: the assertion below is about a real event
    expect(ev[0]).toMatchObject({ from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z", score: 94 });
    expect(readdirSync(parity).filter((n) => n.startsWith("golden"))).toEqual(["golden"]);
    // The doctor is clean: the one golden dir and the golden key are both registered.
    const audit = auditStateLayout(parity);
    if ("error" in audit) throw new Error(audit.error);
    expect(audit.findings.filter((f) => /golden/i.test(f.name))).toEqual([]);
  });

  it("a failure between the two renames leaves the OLD golden intact and the new recording where it was", () => {
    const { root, parity } = setup();
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    const second = recording(root, "scratch2", "2026-02-01T00:00:00Z");
    let calls = 0;
    const failSecond = ((a: string, b: string) => {
      if (++calls === 2) throw new Error("boom"); // dest -> golden.old went through, next -> dest did not
      renameSync(a, b);
    }) as typeof renameSync;
    expect(() => replaceGolden(parity, second, { rename: failSecond })).toThrow(/boom/);
    expect(calls).toBe(2); // floor: the failure really happened mid-swap
    expect(JSON.parse(readFileSync(join(parity, "golden", "context.json"), "utf8")).recordedAt).toBe("2026-01-01T00:00:00Z");
    expect(existsSync(join(parity, "golden", "files", "1-home.png"))).toBe(true);
    expect(existsSync(join(parity, "golden.old"))).toBe(false);
    expect(existsSync(join(second, "context.json"))).toBe(true); // nothing lost: it can be retried
    expect(JSON.parse(readFileSync(join(parity, "migration.json"), "utf8")).golden.recordedAt).toBe("2026-01-01T00:00:00Z");
    expect(events(parity).filter((e) => e.type === "golden-replaced")).toHaveLength(1); // only the first install
  });

  it("finishes the recovery when a previous call was killed between the renames", () => {
    const { root, parity } = setup();
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    renameSync(join(parity, "golden"), join(parity, "golden.old")); // what a kill leaves behind
    const r = replaceGolden(parity, recording(root, "scratch2", "2026-02-01T00:00:00Z"));
    expect(r.replaced).toBe("2026-01-01T00:00:00Z");
    expect(readdirSync(parity).filter((n) => n.startsWith("golden"))).toEqual(["golden"]);
  });

  /** The directory state a kill between the two renames leaves: no golden, golden.old and golden.next. */
  function killedMidSwap(root: string, parity: string) {
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    renameSync(join(parity, "golden"), join(parity, "golden.old"));
    renameSync(recording(root, "scratch2", "2026-02-01T00:00:00Z"), join(parity, "golden.next"));
    expect(existsSync(join(parity, "golden"))).toBe(false); // floor: this really is the dangerous state
    expect(existsSync(join(parity, "golden.old"))).toBe(true);
    expect(existsSync(join(parity, "golden.next", "context.json"))).toBe(true);
  }

  it("a retry with the ORIGINAL source (now gone) finishes the interrupted replace from golden.next", () => {
    const { root, parity } = setup();
    killedMidSwap(root, parity);
    const r = replaceGolden(parity, join(root, "scratch2"), { score: 90 });
    expect(r.replaced).toBe("2026-01-01T00:00:00Z");
    expect(JSON.parse(readFileSync(join(parity, "golden", "context.json"), "utf8")).recordedAt).toBe("2026-02-01T00:00:00Z");
    expect(readdirSync(parity).filter((n) => n.startsWith("golden"))).toEqual(["golden"]);
    expect(JSON.parse(readFileSync(join(parity, "migration.json"), "utf8")).golden.recordedAt).toBe("2026-02-01T00:00:00Z");
  });

  it("is put right by the next run before anything reads it: finished when the new one is whole", () => {
    const { root, parity } = setup();
    killedMidSwap(root, parity);
    expect(recoverGolden(parity)).toBe("finished");
    const at = (f: string) => JSON.parse(readFileSync(join(parity, f), "utf8"));
    expect(at("golden/context.json").recordedAt).toBe("2026-02-01T00:00:00Z");
    expect(readdirSync(parity).filter((n) => n.startsWith("golden"))).toEqual(["golden"]);
    expect(at("migration.json").golden.recordedAt).toBe("2026-02-01T00:00:00Z");
    expect(recoverGolden(parity)).toBeNull();
  });

  it("and the old one put back when the new one never got whole", () => {
    const { root, parity } = setup();
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    renameSync(join(parity, "golden"), join(parity, "golden.old"));
    mkdirSync(join(parity, "golden.next"));
    expect(recoverGolden(parity)).toBe("restored");
    const ctx = JSON.parse(readFileSync(join(parity, "golden", "context.json"), "utf8"));
    expect(ctx.recordedAt).toBe("2026-01-01T00:00:00Z");
  });

  it("refuses golden.next and golden.old as a source: they are the staging area, not a recording to adopt", () => {
    const { root, parity } = setup();
    killedMidSwap(root, parity);
    expect(() => replaceGolden(parity, join(parity, "golden.next"))).toThrow(/staging area/);
    expect(() => replaceGolden(parity, join(parity, "golden.old"))).toThrow(/staging area/);
    expect(existsSync(join(parity, "golden.next", "context.json"))).toBe(true); // nothing was deleted
  });

  it("a retry with a fresh source drops the abandoned golden.next and restores golden.old first", () => {
    const { root, parity } = setup();
    killedMidSwap(root, parity);
    const r = replaceGolden(parity, recording(root, "scratch3", "2026-03-01T00:00:00Z"));
    expect(r.replaced).toBe("2026-01-01T00:00:00Z");
    expect(JSON.parse(readFileSync(join(parity, "golden", "context.json"), "utf8")).recordedAt).toBe("2026-03-01T00:00:00Z");
    expect(readdirSync(parity).filter((n) => n.startsWith("golden"))).toEqual(["golden"]);
  });

  it("when the finishing rename fails, the real error surfaces and golden.next (the only copy) is kept", () => {
    const { root, parity } = setup();
    killedMidSwap(root, parity);
    const boom = (() => {
      throw new Error("boom");
    }) as typeof renameSync;
    expect(() => replaceGolden(parity, join(root, "scratch2"), { rename: boom })).toThrow(/boom.*kept at/);
    expect(existsSync(join(parity, "golden.next", "context.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(parity, "golden", "context.json"), "utf8")).recordedAt).toBe("2026-01-01T00:00:00Z"); // old restored
  });

  it("refuses a dir that is not a recording and leaves the current golden alone", () => {
    const { root, parity } = setup();
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    const bogus = join(root, "bogus");
    mkdirSync(bogus);
    expect(() => replaceGolden(parity, bogus)).toThrow(/holds no recording/);
    expect(() => replaceGolden(parity, join(parity, "golden"))).toThrow(/already the golden/);
    expect(existsSync(join(parity, "golden", "context.json"))).toBe(true);
  });

  it("the doctor flags golden-* beside the real golden (false-positive guard: golden/ itself is fine)", () => {
    const { root, parity } = setup();
    replaceGolden(parity, recording(root, "scratch1", "2026-01-01T00:00:00Z"));
    mkdirSync(join(parity, "golden-foo-v2"));
    const audit = auditStateLayout(parity);
    if ("error" in audit) throw new Error(audit.error);
    const names = audit.findings.map((f) => f.name);
    expect(names).toContain("golden-foo-v2/");
    expect(names).not.toContain("golden/");
    expect(audit.findings.find((f) => f.name === "golden-foo-v2/")?.home).toMatch(/golden replace/);
  });
});

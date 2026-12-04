import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lessonListCommand } from "../../src/commands/lesson.ts";
import {
  activeLessons,
  addLesson,
  readLessons,
  retireLesson,
  withdrawAccepted,
  withdrawEvidence,
  withdrawVerification,
} from "../../src/learned/lessons.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const RUN_A = "2026-01-01T10-00-00-000Z";
const RUN_B = "2026-01-02T10-00-00-000Z";
const cue = "the minicart drawer renders empty after hydration";
const action = "read the cart from the server loader, not from a client effect";

describe("lessons.json", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-lessons-");
  });
  afterEach(() => tmp.cleanup());

  it("refuses a lesson without evidence, and a malformed evidence spec", () => {
    const none = addLesson(tmp.path, { cue, action, evidence: [] });
    expect(none.ok).toBe(false);
    const bad = addLesson(tmp.path, { cue, action, evidence: ["no-colon"] });
    expect(bad.ok).toBe(false);
    expect(existsSync(join(tmp.path, "lessons.json"))).toBe(false);
  });

  it("flattens control characters out of prompt-bound text", () => {
    const r = addLesson(tmp.path, { cue: "a\ncue\u0007", action, evidence: [`${RUN_A}:x`] });
    expect(r.ok && r.value.cue).toBe("a cue");
  });

  it("keeps a ref's colons: component:<name> is one ref", () => {
    const r = addLesson(tmp.path, { cue, action, evidence: [`${RUN_A}:component:Mini Cart`] });
    expect(r.ok && r.value.evidence[0]).toMatchObject({ run: RUN_A, ref: "component:Mini Cart" });
  });

  it("reversal retires the lesson whose only evidence was withdrawn, keeps one with evidence left", () => {
    const only = addLesson(tmp.path, {
      cue,
      action,
      evidence: [`${RUN_A}:dom-structure:/::desktop`],
    });
    const two = addLesson(tmp.path, {
      cue: "a sort control does nothing",
      action: "wire the sort param into the loader's search call",
      evidence: [`${RUN_A}:dom-structure:/::desktop`, `${RUN_B}:plp-sorting:/c::desktop`],
    });
    expect(only.ok && two.ok).toBe(true);

    const { withdrawn, retired } = withdrawAccepted(tmp.path, "dom-structure:/::desktop");
    expect(withdrawn).toBe(2);
    expect(retired).toEqual(["l-1"]);

    const [l1, l2] = readLessons(tmp.path);
    expect(l1?.status).toBe("retired");
    expect(l1?.retiredReason).toContain("dom-structure:/::desktop");
    // The withdrawn row is kept for review, marked, not deleted.
    expect(l1?.evidence[0]?.withdrawnAt).toBeTruthy();
    expect(l2?.status).toBe("active");
    expect(activeLessons(tmp.path).map((l) => l.id)).toEqual(["l-2"]);

    const events = readFileSync(join(tmp.path, "events.jsonl"), "utf8");
    expect(events).toContain('"lesson-retired"');
  });

  it("a failed verification withdraws component:<name> evidence", () => {
    addLesson(tmp.path, { cue, action, evidence: [`${RUN_A}:component:Header`] });
    expect(withdrawVerification(tmp.path, "Header", "now").retired).toEqual(["l-1"]);
  });

  it("withdrawing a ref nothing cites reports zero and writes nothing", () => {
    expect(withdrawEvidence(tmp.path, "x", "r")).toEqual({ withdrawn: 0, retired: [] });
    expect(existsSync(join(tmp.path, "lessons.json"))).toBe(false);
  });

  it("retire needs a reason and refuses twice", () => {
    addLesson(tmp.path, { cue, action, evidence: [`${RUN_A}:x`] });
    expect(retireLesson(tmp.path, "l-1", " ").ok).toBe(false);
    expect(retireLesson(tmp.path, "l-1", "superseded").ok).toBe(true);
    expect(retireLesson(tmp.path, "l-1", "again").ok).toBe(false);
  });

  it("list shows only active lessons by default, retired ones with --all", () => {
    addLesson(tmp.path, { cue, action, evidence: [`${RUN_A}:x`] });
    addLesson(tmp.path, { cue: "retired cue", action, evidence: [`${RUN_A}:y`] });
    retireLesson(tmp.path, "l-2", "superseded");
    const out = (all: boolean) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      lessonListCommand({ dir: tmp.path, all, json: true });
      const ids = JSON.parse(String(log.mock.calls[0]?.[0])).map((l: { id: string }) => l.id);
      log.mockRestore();
      return ids;
    };
    expect(out(false)).toEqual(["l-1"]);
    expect(out(true)).toEqual(["l-1", "l-2"]);
  });
});

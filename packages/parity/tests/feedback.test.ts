import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Tracker,
  cleanForFiling,
  draftIssues,
  fileFeedback,
  readFeedback,
  recordFeedback,
  secretShape,
} from "../src/feedback.ts";
import { makeTmpDir } from "./helpers/tmp-dir.ts";

const rec = (dir: string, over: Partial<Parameters<typeof recordFeedback>[1]> = {}) =>
  recordFeedback(dir, {
    trigger: "slow-command",
    agent: "fixer",
    reason: "gate took 212 s on https://shop.example.com/p/1",
    evidence: "parity gate --only /p/1: 212s",
    ...over,
  });

function fakeTracker() {
  const t = { created: [] as string[], comments: [] as string[], known: new Map<string, string>() };
  const tracker: Tracker = {
    find: (fp) => t.known.get(fp) ?? null,
    create: (title) => {
      t.created.push(title);
      return `issue-${t.created.length}`;
    },
    comment: (i) => {
      t.comments.push(i);
    },
  };
  return { t, tracker };
}

describe("feedback", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-fb-");
  });
  afterEach(() => tmp.cleanup());

  it("refuses a report with no evidence or an unknown trigger", () => {
    expect(rec(tmp.path, { evidence: "  " }).ok).toBe(false);
    expect(rec(tmp.path, { trigger: "vibes" }).ok).toBe(false);
    expect(readFeedback(tmp.path)).toEqual([]);
  });

  it("same cause = same fingerprint (numbers and hosts do not split it); one draft, count 2", () => {
    const a = rec(tmp.path);
    const b = rec(tmp.path, {
      reason: "gate took 98 s on https://other.example.org/p/9",
      agent: "qa",
    });
    expect(a.ok && b.ok && a.value.fingerprint === b.value.fingerprint).toBe(true);
    const drafts = draftIssues(tmp.path);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.count).toBe(2);
  });

  it("scrubs hosts, urls, paths and ids from what is filed", () => {
    rec(tmp.path, {
      reason: "slow on shop.example.com, see /Users/someone/work/repo/.parity/x",
      evidence: "run deadbeef1234 https://shop.example.com/a",
    });
    const body = draftIssues(tmp.path)[0]?.body ?? "";
    expect(body).not.toMatch(/example\.com|someone|deadbeef1234/);
    expect(body).toContain("<path>");
    expect(body).toContain("parity-feedback:");
  });

  it("false-positive fixture: clean prose passes through untouched", () => {
    const clean = "the gate reports 3 regressions on an unchanged build";
    expect(cleanForFiling(clean)).toBe(clean);
    expect(secretShape(clean)).toBeNull();
  });

  it("a secret-shaped string blocks the group and nothing is filed for it", () => {
    // Assembled at runtime: a literal bearer token in the file trips the repo's own secret scan.
    const bearer = ["Bear", "er ", "abcdef0123456789abcdef"].join("");
    rec(tmp.path, { evidence: `request with ${bearer} took 40s` });
    const { t, tracker } = fakeTracker();
    const res = fileFeedback(tmp.path, tracker);
    expect(res.blocked).toHaveLength(1);
    expect(t.created).toEqual([]);
  });

  it("an existing issue gets a comment, not a duplicate; filed lines are not re-filed", () => {
    const a = rec(tmp.path);
    if (!a.ok) throw new Error("setup");
    const { t, tracker } = fakeTracker();
    t.known.set(a.value.fingerprint, "issue-9");
    const res = fileFeedback(tmp.path, tracker);
    expect(res.filed).toEqual([
      { fingerprint: a.value.fingerprint, issue: "issue-9", action: "commented" },
    ]);
    expect(t.created).toEqual([]);
    expect(JSON.parse(readFileSync(join(tmp.path, "feedback-filed.json"), "utf8"))).toHaveProperty(
      a.value.fingerprint,
    );
    expect(fileFeedback(tmp.path, tracker).filed).toEqual([]);
  });

  it("caps per run and defers the rest; another repository's defect is never filed here", () => {
    for (let i = 0; i < 4; i++)
      rec(tmp.path, { trigger: "broken-command", reason: `flag ${"x".repeat(i + 1)} ignored` });
    rec(tmp.path, { trigger: "transform-defect", reason: "same output class repaired twice" });
    const { t, tracker } = fakeTracker();
    const res = fileFeedback(tmp.path, tracker, 2);
    expect(t.created).toHaveLength(2);
    expect(res.deferred.map((d) => d.trigger)).toContain("transform-defect");
    expect(res.deferred).toHaveLength(3);
  });
});

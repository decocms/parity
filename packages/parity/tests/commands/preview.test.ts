import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewUp } from "../../src/commands/preview.ts";
import { PREVIEW_ASK, answerPreviewAsks } from "../../src/hub/preview-ask.ts";
import type { PreviewAnswer } from "../../src/hub/preview-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const FULL: PreviewAnswer = { refused: "the machine has no room", full: true };
const UP: PreviewAnswer = { url: "http://127.0.0.1:1", sha: "a".repeat(40), log: "", reused: true };

describe("parity preview up, with the machine full", () => {
  let t: ReturnType<typeof makeTmpDir>;
  let end = () => {};
  let out: string[];
  let err: string[];
  /** The hub's answers, in order; the last one repeats. */
  const hub = (...answers: PreviewAnswer[]) => {
    const asked = { times: 0 };
    const at = mkdtempSync(join(t.path, "asks-"));
    vi.stubEnv(PREVIEW_ASK, at);
    end = answerPreviewAsks(
      at,
      async () => answers[Math.min(asked.times++, answers.length - 1)] as PreviewAnswer,
      5,
    );
    return asked;
  };
  const up = (o: object = {}, rest: () => Promise<unknown> = async () => {}) =>
    previewUp({ dir: t.path, key: "task:x", sha: "a".repeat(40), ...o }, rest);

  beforeEach(() => {
    t = makeTmpDir();
    writeFileSync(
      join(t.path, "previews.json"),
      JSON.stringify({ previews: [{ key: "task:x", kind: "task", port: 1, url: "u" }] }),
    );
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((s) => void out.push(String(s)));
    vi.spyOn(console, "error").mockImplementation((s) => void err.push(String(s)));
  });
  afterEach(() => {
    end();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    t.cleanup();
  });

  it("waits for its place by itself, and says once that it waits and for what", async () => {
    const asked = hub(FULL, FULL, UP);
    expect(await up()).toBe(0);
    expect(asked.times).toBe(3);
    expect(err).toEqual(["waiting up to 60 s for a place: the machine has no room"]);
    expect(out.join("\n")).toMatch(/^serving: preview up · exit 0 · \S+ serves aaaaaaaa/);
  });

  it("gives up at its limit: exit 2, no preview claimed, and what to do", async () => {
    const asked = hub(FULL);
    const rest = () => new Promise((r) => setTimeout(r, 40));
    expect(await up({ wait: "0.5" }, rest)).toBe(2);
    expect(asked.times).toBeGreaterThan(1);
    expect(out.join("\n")).toMatch(
      /^could not judge: preview up · exit 2 · no place for this preview after 0\.5 s, nothing is served/,
    );
    expect(out.join("\n")).toMatch(/Run the same command once more/);
  });

  it("--no-wait answers at once; with --json stdout is still one JSON line", async () => {
    const asked = hub(FULL);
    expect(await up({ wait: false, json: true })).toBe(2);
    expect(asked.times).toBe(1);
    expect(err).toEqual([]);
    expect(out.map((l) => JSON.parse(l))).toEqual([{ answer: "could not judge", ...FULL }]);
  });

  it("does not wait for what a place would not change", async () => {
    for (const no of [{ refused: "no recipe" }, { failed: "it broke", log: "l" }, UP]) {
      const asked = hub(no);
      const rest = async () => {
        throw new Error("it must not wait");
      };
      expect(await up({}, rest)).toBe("url" in no ? 0 : "failed" in no ? 1 : 2);
      expect(asked.times).toBe(1);
      // Nothing served is never said as a served page, and never as `same`.
      expect(out.pop()).toMatch(
        "url" in no ? /^serving: / : "failed" in no ? /^error: .*not served/ : /^could not judge: /,
      );
      end();
    }
    expect(err).toEqual([]);
  });

  it("a wait that is no number starts nothing", async () => {
    const asked = hub(UP);
    for (const wait of ["soon", "-1", "Infinity"]) expect(await up({ wait })).toBe(2);
    expect(asked.times).toBe(0);
    expect(out.every((l) => l.startsWith("error: preview up · exit 2 · --wait "))).toBe(true);
  });
});

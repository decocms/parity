import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerQuestion, parkQuestion, readQuestions } from "../src/questions.ts";
import { makeTmpDir } from "./helpers/tmp-dir.ts";

// The Stop hook's own parser: what the CLI writes must read exactly as before.
const { parseQuestions, openQuestions } = await import(
  resolve(__dirname, "..", "..", "..", "hooks", "lib", "questions.mjs")
);

const park = {
  kind: "judgement",
  phase: "parity",
  question: "accept the milestone without the mega-menu?",
  options: ["yes", "no"],
  applied: "no",
  blocks: "milestone 2",
};

describe("questions.jsonl writer", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-q-");
  });
  afterEach(() => tmp.cleanup());
  const lines = () => readFileSync(join(tmp.path, "questions.jsonl"), "utf8").trim().split("\n");

  it("parks with the next free id, answers with by + via, and the hook reads it as before", () => {
    const a = parkQuestion(tmp.path, park);
    const b = parkQuestion(tmp.path, { ...park, kind: "hard-stop", applied: "blocked" });
    expect(a.ok && a.value.id).toBe("q-parity-1");
    expect(b.ok && b.value.id).toBe("q-parity-2");

    let parsed = parseQuestions(readFileSync(join(tmp.path, "questions.jsonl"), "utf8"));
    expect(parsed.malformed).toBe(0);
    expect(openQuestions(parsed).map((q: { id: string }) => q.id)).toEqual([
      "q-parity-1",
      "q-parity-2",
    ]);

    const r = answerQuestion(tmp.path, "q-parity-1", "yes", { by: "owner", via: "cockpit" });
    expect(r.ok).toBe(true);
    parsed = parseQuestions(readFileSync(join(tmp.path, "questions.jsonl"), "utf8"));
    expect(openQuestions(parsed).map((q: { id: string }) => q.id)).toEqual(["q-parity-2"]);
    expect(parsed.questions.find((q: { id: string }) => q.id === "q-parity-1")).toMatchObject({
      question: park.question,
      status: "answered",
      answer: "yes",
      by: "owner",
      via: "cockpit",
    });
    const events = readFileSync(join(tmp.path, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"question-parked"');
    expect(events).toContain('"type":"question-answered"');
  });

  it("refuses an invalid park, a reused id, an unknown via and a double answer, writing nothing", () => {
    expect(parkQuestion(tmp.path, { ...park, kind: "maybe" }).ok).toBe(false);
    expect(parkQuestion(tmp.path, { ...park, question: "  " }).ok).toBe(false);
    expect(parkQuestion(tmp.path, { ...park, id: "q-x" }).ok).toBe(true);
    expect(parkQuestion(tmp.path, { ...park, id: "q-x" }).ok).toBe(false);
    expect(answerQuestion(tmp.path, "q-x", "yes", { via: "email" }).ok).toBe(false);
    expect(answerQuestion(tmp.path, "q-nope", "yes").ok).toBe(false);
    expect(answerQuestion(tmp.path, "q-x", "yes").ok).toBe(true);
    expect(answerQuestion(tmp.path, "q-x", "no").ok).toBe(false);
    expect(lines()).toHaveLength(2);
    expect(readQuestions(tmp.path)).toHaveLength(1);
  });
});

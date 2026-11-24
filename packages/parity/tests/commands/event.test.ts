import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eventCommand } from "../../src/commands/event.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir();
afterEach(() => tmp.cleanup());

describe("parity event round-summary", () => {
  it("appends the data unchanged", () => {
    const dir = tmp.path;
    const data = {
      round: 3,
      score: 94,
      prs: [{ n: 41, title: "fix header" }],
      hunt: { tested: 17, found: 4, filed: 4 },
      next: ["a", "b", "c"],
      text: "Done.",
    };
    expect(eventCommand("round-summary", { dir, data: JSON.stringify(data) })).toBe(0);
    const line = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim());
    const { ts, type, ...rest } = line;
    expect(ts).toBeTruthy();
    expect(type).toBe("round-summary");
    expect(rest).toEqual(data);
  });
});

describe("parity event: the learning events' contract", () => {
  const last = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").at(-1) as string);

  it("card-followup: needs card and of, normalises foundBy", () => {
    const dir = tmp.path;
    const ok = { card: "B04b-3", of: "B04b", foundBy: "Reviewer", reason: "srcset lost widths" };
    expect(eventCommand("card-followup", { dir, data: JSON.stringify(ok) })).toBe(0);
    expect(last(dir)).toMatchObject({ type: "card-followup", card: "B04b-3", of: "B04b", foundBy: "review" });
    for (const bad of [
      { card: "B04b-3", foundBy: "review" },
      { card: "B04b", of: "B04b", foundBy: "review" },
      { card: "B04b-3", of: "B04b", foundBy: "a hunch" },
    ])
      expect(eventCommand("card-followup", { dir, data: JSON.stringify(bad) }), JSON.stringify(bad)).toBe(1);
    expect(readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("review-verdict: approve|changes, a by, reasons as a list", () => {
    const dir = tmp.path;
    const v = { card: "B04b", verdict: "changes", by: "human", reasons: "keep the widths" };
    expect(eventCommand("review-verdict", { dir, data: JSON.stringify(v) })).toBe(0);
    expect(last(dir)).toMatchObject({ verdict: "changes", by: "human", reasons: ["keep the widths"] });
    expect(eventCommand("review-verdict", { dir, data: '{"card":"B04b","verdict":"lgtm","by":"x"}' })).toBe(1);
    expect(eventCommand("review-verdict", { dir, data: '{"card":"B04b","verdict":"approve"}' })).toBe(1);
  });
});

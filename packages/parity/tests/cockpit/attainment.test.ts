import { describe, expect, it } from "vitest";
import type { Attainment } from "../../../cockpit/src/lib/hub.ts";
import { attainmentView } from "../../../cockpit/src/lib/time.ts";

const att = (scores: Array<number | null>, target = 97): Attainment => ({
  target,
  together: { runId: null, atTarget: 0, total: scores.length },
  pages: scores.map((score, i) => ({
    path: `/blog/p${i + 1}`,
    score,
    runId: score === null ? null : "r1",
    atTarget: score !== null && score >= target,
  })),
  complete: {
    atTarget: scores.filter((s) => s !== null && s >= target).length,
    total: scores.length,
    measured: scores.filter((s) => s !== null).length,
    pct: 0,
  },
  done: false,
});

describe("attainmentView: what the milestone card lists", () => {
  it("puts the pages below target first (lowest on top), then the unmeasured, then the ones at target", () => {
    const v = attainmentView(att([100, null, 80, 97, 60, null, 96]));
    expect(v.rows).toHaveLength(7); // floor
    expect(v.rows.map((r) => `${r.state}:${r.score}`)).toEqual([
      "below:60",
      "below:80",
      "below:96",
      "unmeasured:null",
      "unmeasured:null",
      "ok:97",
      "ok:100",
    ]);
    expect(v).toMatchObject({ below: 3, unmeasured: 2 });
  });

  it("a page nobody measured is `unmeasured`, never `ok`, whatever the flag says", () => {
    const a = att([null, null, null]);
    a.pages[0]!.atTarget = true; // a lying server must not turn it green
    const v = attainmentView(a);
    expect(v.rows).toHaveLength(3);
    for (const r of v.rows) expect(r.state).toBe("unmeasured");
  });
});

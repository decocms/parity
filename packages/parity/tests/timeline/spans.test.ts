import { describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { readEvents } from "../../src/hub/data.ts";
import { openSpan, readSpans, spanLine, timed } from "../../src/timeline/spans.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const ev = (min: number, type: string, data: Record<string, unknown> = {}): MigrationEvent => ({
  ts: new Date(T0 + min * 60_000).toISOString(),
  type,
  ...data,
});

describe("writing spans", () => {
  it("closes a span once, with a monotonic duration and its result", async () => {
    const tmp = makeTmpDir();
    try {
      const close = openSpan(tmp.path, "install", { task: "t-1", cache: "tree" });
      close("ok");
      close("failed");
      spanLine(tmp.path, "wait:slot", 1234.6, { task: "t-1" });
      await expect(
        timed(tmp.path, "build", { task: "t-1" }, async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      const events = readEvents(tmp.path);
      expect(events.map((e) => e.type)).toEqual([
        "span-start",
        "span-stop",
        "span",
        "span-start",
        "span-stop",
      ]);
      const { spans } = readSpans(events);
      expect(spans).toHaveLength(3);
      expect(spans.find((s) => s.kind === "install")).toMatchObject({
        result: "ok",
        cache: "tree",
        task: "t-1",
      });
      expect(spans.find((s) => s.kind === "wait:slot")?.ms).toBe(1235);
      expect(spans.find((s) => s.kind === "build")?.result).toBe("failed");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("reading spans", () => {
  it("reads a start with no stop as not closed, never as a step that ran until now (a killed process)", () => {
    const { spans } = readSpans([
      ev(0, "span-start", { spanId: "a", kind: "task", task: "t-1" }),
      ev(600, "span-start", { spanId: "b", kind: "task", task: "t-2" }),
      ev(601, "span-stop", { spanId: "b", kind: "task", result: "done", ms: 60_000 }),
    ]);
    expect(spans).toHaveLength(2);
    const killed = spans.find((s) => s.task === "t-1");
    expect(killed).toBeDefined();
    expect(killed?.stopMs).toBeUndefined();
    expect(killed?.ms).toBeUndefined();
    expect(spans.find((s) => s.task === "t-2")?.ms).toBe(60_000);
  });

  it("takes the monotonic duration when the wall clock went back, and says a stop without one is unknown", () => {
    const r = readSpans([
      ev(10, "span-start", { spanId: "a", kind: "build" }),
      // The clock went back five minutes between the two: the stop's own `ms` is the truth.
      ev(5, "span-stop", { spanId: "a", kind: "build", result: "ok", ms: 90_000 }),
      ev(10, "span-start", { spanId: "b", kind: "build" }),
      ev(4, "span-stop", { spanId: "b", kind: "build", result: "ok" }),
      ev(20, "agent-start", { id: "d-1", agent: "parity:fixer" }),
      ev(19, "agent-stop", { id: "d-1", agent: "parity:fixer", ok: true }),
    ]);
    expect(r.spans.find((s) => s.kind === "build" && s.ms !== undefined)?.ms).toBe(90_000);
    const back = r.spans.filter((s) => s.clockBack);
    expect(back.map((s) => s.kind).sort()).toEqual(["agent", "build"]);
    for (const s of back) expect(s.ms).toBeUndefined();
    expect(r.notes.join(" ")).toMatch(/2 span\(s\) closed with a timestamp before their start/);
  });

  it("gives an old log without any span line its agents, steps, measurements and waits, and says what it lacks", () => {
    const r = readSpans([
      ev(0, "phase-change", { phase: "porting" }),
      ev(1, "agent-start", { id: "d-1", agent: "parity:porter", card: "hero", attempt: 1 }),
      ev(11, "agent-stop", { id: "d-1", agent: "parity:porter", ok: true }),
      ev(12, "step-start", { id: "s-1", step: "build", page: "/", cards: ["hero"], sha: "abc" }),
      ev(15, "step-stop", { id: "s-1", step: "build", page: "/", outcome: "failed" }),
      ev(16, "measure", { command: "run", seconds: 30, exit: 0 }),
      ev(17, "halt-start", { haltId: "h-1", reason: "usage-limit" }),
      ev(47, "halt-end", { haltId: "h-1" }),
      ev(50, "question-parked", { id: "q-1", kind: "hard-stop", step: "merge" }),
      ev(70, "question-answered", { id: "q-1" }),
      ev(71, "question-parked", { id: "q-2", kind: "judgement" }),
    ]);
    expect(r.emitted).toBe(false);
    expect(r.notes[0]).toMatch(/worker, slot, checkout and install times were not recorded/);
    const kinds = r.spans.map((s) => s.kind);
    expect(kinds).toHaveLength(6);
    expect(kinds).toEqual([
      "agent",
      "build",
      "capture",
      "wait:usage-limit",
      "wait:review",
      "wait:person",
    ]);
    expect(r.spans[0]).toMatchObject({
      role: "porter",
      card: "hero",
      attempt: 1,
      phase: "porting",
      ms: 600_000,
      result: "ok",
    });
    expect(r.spans[1]).toMatchObject({ result: "failed", sha: "abc", card: "hero", ms: 180_000 });
    expect(r.spans[3]?.ms).toBe(30 * 60_000);
    expect(r.spans[5]?.stopMs).toBeUndefined();
  });
});

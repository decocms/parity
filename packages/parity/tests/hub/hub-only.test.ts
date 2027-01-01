import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { startOf } from "../../src/hub/dir-lock.ts";
import { hubOnlyNow } from "../../src/hub/hub-only.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let t: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  t = makeTmpDir("hub-only-");
  writeFileSync(join(t.path, "migration.json"), "{}");
});
afterEach(() => t.cleanup());

/** A live run loop's lease, held by a process of this test. */
function leased(): () => void {
  const p = spawn("sleep", ["60"], { stdio: "ignore" });
  const pid = p.pid as number;
  writeFileSync(
    join(t.path, "run-loop.lock"),
    JSON.stringify({ pid, start: Date.now(), pst: startOf(pid), token: "t" }),
  );
  return () => p.kill();
}
const ev = (type: string, data: Record<string, unknown> = {}) => emitEvent(t.path, type, data);

describe("a joined computer with no task, because what runs now runs on the hub", () => {
  it("is the setup while only setup steps are open, and nothing once pages or porting start", () => {
    const stop = leased();
    try {
      ev("run-loop-start", { id: "r1" });
      ev("run-step-start", { step: "plan" });
      ev("plan-end", { status: "planned" });
      ev("run-step-start", { step: "golden" });
      ev("run-step-start", { step: "template" });
      expect(hubOnlyNow(t.path)).toEqual({ steps: ["golden", "template"], setup: true });
      // Pages may start beside the recording: then there is work to hand out, whatever the phase.
      ev("page-loop-start", { page: "/" });
      expect(hubOnlyNow(t.path)).toBeNull();
      ev("page-loop-end", { page: "/", end: "stop" });
      ev("porting-start", { id: "p1" });
      expect(hubOnlyNow(t.path)).toBeNull();
      ev("porting-end", { id: "p1", end: "stop" });
      ev("golden-end", { status: "recorded" });
      ev("template-end", { status: "bootstrapped" });
      // Nothing open: the router is between steps, or waits; the usual words hold.
      expect(hubOnlyNow(t.path)).toBeNull();
      ev("run-step-start", { step: "verification" });
      expect(hubOnlyNow(t.path)).toEqual({ steps: ["verification"], setup: false });
    } finally {
      stop();
    }
  });

  it("says nothing of a run that does not run, nor of what an earlier run left open", () => {
    ev("run-loop-start", { id: "r1" });
    ev("run-step-start", { step: "golden" });
    expect(hubOnlyNow(t.path)).toBeNull();
    const stop = leased();
    try {
      expect(hubOnlyNow(t.path)).toEqual({ steps: ["golden"], setup: true });
      ev("run-loop-start", { id: "r2" });
      expect(hubOnlyNow(t.path)).toBeNull();
    } finally {
      stop();
    }
  });
});

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { alive } from "../../src/hub/dir-lock.ts";
import { MARK_ENV, UNMARKED, endMarked, hubMark, marked } from "../../src/hub/hub-mark.ts";

const kids: ChildProcess[] = [];
afterEach(() => {
  for (const k of kids.splice(0))
    if (k.exitCode === null && k.signalCode === null) k.kill("SIGKILL");
});
const sleeper = (env: NodeJS.ProcessEnv) => {
  // Not `sleep`: macOS hides the environment of the binaries it ships, and `ps` would show no mark.
  const k = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { env: { PATH: process.env.PATH, ...env }, stdio: "ignore" });
  kids.push(k);
  return k;
};

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "a dead hub's mark",
  () => {
    it("ends the processes that carry it, and not one that carries another or none", async () => {
      const mark = `0-${Date.now().toString(16)}`;
      const ours = [sleeper({ [MARK_ENV]: mark }), sleeper({ [MARK_ENV]: mark })];
      const others = [sleeper({ [MARK_ENV]: `${mark}0` }), sleeper({})];
      expect(marked(mark)?.sort()).toEqual(ours.map((k) => k.pid).sort());
      const got = await endMarked(mark, 1000);
      expect(got).toMatchObject({ status: "ok" });
      expect(got.status === "ok" && got.ended).toHaveLength(2);
      await Promise.all(
        ours.map((k) => (k.exitCode === null && k.signalCode === null ? once(k, "exit") : null)),
      );
      for (const k of ours) expect(alive(k.pid as number)).toBe(false);
      for (const k of others) expect(alive(k.pid as number)).toBe(true);
    });

    it("is not on a chat or a task, started to outlive the hub", () => {
      const mark = hubMark();
      const [run, chat] = [sleeper({ ...process.env }), sleeper({ ...process.env, ...UNMARKED })];
      expect(marked(mark)).toContain(run.pid);
      expect(marked(mark)).not.toContain(chat.pid);
    });
  },
);

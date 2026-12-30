/**
 * One fake agent for both workers of container-worker.test.ts: in this process for the local worker, inside the
 * fake container (container-entry.fixture.ts) for the other. It records what it was given in `<state>/agent.json`,
 * leaves an event, and commits and pushes `fix.txt` on its branch; `slow` waits for its stop instead.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { emitEvent } from "../../src/events.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

export const fakeAgent =
  (state: string, mode?: string) =>
  async (i: DispatchInput): Promise<DispatchResult> => {
    const end = (status: DispatchResult["status"]): DispatchResult => ({
      ...{ status, dispatchId: String(i.id), sessionId: null },
      ...{ costUsd: null, stepsLost: 0 },
    });
    writeFileSync(
      join(state, "agent.json"),
      JSON.stringify({
        credential: i.credential?.() ?? null,
        tools: i.tools?.(i.agent) ?? null,
        env: i.env ?? null,
        approvals: i.approvals?.closed ?? null,
      }),
    );
    emitEvent(i.dir, "agent-start", { id: i.id, agent: i.agent });
    if (mode === "slow") {
      await new Promise((stop) => i.signal?.addEventListener("abort", stop, { once: true }));
      return end("aborted");
    }
    const branch = git(i.cwd, "symbolic-ref", "--short", "-q", "HEAD");
    writeFileSync(join(i.cwd, "fix.txt"), "x\n");
    git(i.cwd, "add", "-A");
    git(i.cwd, "-c", "user.name=qa", "-c", "user.email=qa@example.com", "commit", "-qm", "fix");
    git(i.cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return end("done");
  };

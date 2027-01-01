import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decideCapacity } from "../../src/commands/capacity.ts";
import { emitEvent } from "../../src/events.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";

/** A machine with room for `slots` more agents, or full. The real formula, on made-up readings. */
export const report = (slots: number) => {
  const r = decideCapacity({
    ...{ cores: 64, load1: 0, availableGB: slots ? 64 : 1 },
    ...{ swapUsedGB: 0, swapTotalGB: 0, freeDiskGB: 500 },
  });
  return { ...r, slots: Math.min(r.slots, slots) };
};

/** One line per porter that ran, on whichever machine: where, which component, from when to when. */
export interface Ran {
  at: string;
  component: string;
  from: number;
  to: number;
  login: boolean;
}

/**
 * A porter with no model: it takes `ms`, commits the component's file and says so. `together`: the first ones also wait
 * (20 s at most) until that many started on all machines, so a slow start is not read as a lower ceiling.
 */
export const port =
  (at: string, state: string, ms: number, together = 1) =>
  async (i: DispatchInput): Promise<DispatchResult> => {
    const from = Date.now();
    emitEvent(i.dir, "agent-start", { id: i.id, agent: `parity:${i.agent}` });
    const lent = i.credential?.();
    writeFileSync(join(state, `started-${at}-${i.id}`), "");
    const started = () => readdirSync(state).filter((f) => f.startsWith("started-")).length;
    while (started() < together && Date.now() - from < 20_000)
      await new Promise((next) => setTimeout(next, 50));
    await new Promise((next) => setTimeout(next, ms));
    const file = /^target_file: (.*)$/m.exec(i.prompt)?.[1] as string;
    mkdirSync(dirname(join(i.cwd, file)), { recursive: true });
    writeFileSync(join(i.cwd, file), `export const x = "${i.task?.component}";\n`);
    const git = (...args: string[]) => execFileSync("git", ["-C", i.cwd, ...args]);
    git("add", "-A");
    git("-c", "user.name=qa", "-c", "user.email=qa@example.com", "commit", "-qm", "port");
    git("push", "-q", "origin", "HEAD");
    const ran: Ran = {
      ...{ at, component: String(i.task?.component), from, to: Date.now() },
      login: !!lent && "env" in lent && !!lent.env.CLAUDE_CODE_OAUTH_TOKEN,
    };
    appendFileSync(join(state, "ran.jsonl"), `${JSON.stringify(ran)}\n`);
    emitEvent(i.dir, "agent-stop", { id: i.id, agent: `parity:${i.agent}`, status: "done" });
    return {
      ...{ status: "done", dispatchId: String(i.id), sessionId: "s", stepsLost: 0, ok: true },
      ...{ costUsd: 0.25, turns: 2, text: 'PARITY_RESULT: {"ok": true, "provenance": "built"}' },
    };
  };

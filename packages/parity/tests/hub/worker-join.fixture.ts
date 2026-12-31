/**
 * One joined worker, as its own process, for worker-join.drive.test.ts: the real `joinWorker` with a fake agent in
 * place of the model. The agent writes `<id>.txt` on its task's branch, commits and pushes it to the remote it was
 * given (the bare repository its task came in). A task whose id starts with `hold` waits, the first time it is seen,
 * until `release-<id>` exists in the state folder or its task is stopped: the moment the test kills or stops this
 * process.
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { joinWorker } from "../../src/commands/worker-join.ts";
import { emitEvent } from "../../src/events.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";

const env = process.env;
const state = env.DRIVE_STATE as string;
const name = env.DRIVE_NAME as string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

async function agent(i: DispatchInput): Promise<DispatchResult> {
  const end = (status: DispatchResult["status"]): DispatchResult => ({
    ...{ status, dispatchId: String(i.id), sessionId: null },
    ...{ costUsd: null, stepsLost: 0 },
  });
  emitEvent(i.dir, "agent-start", { id: i.id, agent: `parity:${i.agent}` });
  writeFileSync(join(state, `started-${i.id}-${name}`), String(process.pid));
  const held = join(state, `held-${i.id}`);
  if (String(i.id).startsWith("hold") && !existsSync(held)) {
    writeFileSync(held, name);
    while (!existsSync(join(state, `release-${i.id}`)) && !i.signal?.aborted)
      await new Promise((next) => setTimeout(next, 50));
  }
  const branch = git(i.cwd, "symbolic-ref", "--short", "-q", "HEAD");
  writeFileSync(join(i.cwd, `${i.id}.txt`), `${name}\n`);
  git(i.cwd, "add", "-A");
  git(
    i.cwd,
    "-c",
    "user.name=qa",
    "-c",
    "user.email=qa@example.com",
    "commit",
    "-qm",
    `${i.id} by ${name}`,
  );
  git(i.cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  emitEvent(i.dir, "agent-stop", { id: i.id, agent: `parity:${i.agent}`, status: "done" });
  return end("done");
}

process.exit(
  await joinWorker({
    hub: env.DRIVE_HUB as string,
    migration: "acme",
    name,
    root: env.DRIVE_ROOT,
    dispatch: agent,
    probeBrowser: async () => true,
    waitMs: 1_000,
    log: (l) => console.error(`[${name}] ${l}`),
  }),
);

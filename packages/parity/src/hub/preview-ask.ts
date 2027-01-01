/**
 * How an agent's `parity preview up` gets a preview it cannot start itself: it asks the hub's process, which builds
 * and serves outside the agent's shell, and waits for the answer.
 *
 * On Linux Claude Code's env scrub runs each command of the agent in its own process namespace with parts of the
 * repository read-only (measured with 2.1.326): `.git/worktrees` and `node_modules/.bin` cannot be written, so the
 * preview has neither a checkout nor an install, and every process a command leaves behind ends with the command, so
 * no server outlives it. Without this the self check measured nothing at all on a Linux machine.
 *
 * Two files in a folder of the dispatch's scratch directory: `<id>.ask` in, `<id>.answer` out. What the agent may ask
 * is one thing, its own task's preview (`dispatch.ts` checks the key); what runs is what the hub already runs for the
 * gates of the same branch, with the same environment (`commandEnv`).
 */
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PreviewAnswer } from "./preview-run.ts";

/** The folder to ask in. Set by the dispatch; absent = this process starts the preview itself. */
export const PREVIEW_ASK = "PARITY_PREVIEW_ASK";

export interface PreviewAsk {
  key: string;
  sha: string;
}

/** The hub's half. Returns its end: after it nothing more is answered. */
export function answerPreviewAsks(
  at: string,
  serve: (ask: PreviewAsk) => Promise<PreviewAnswer>,
  pollMs = 300,
): () => void {
  mkdirSync(at, { recursive: true });
  let ended = false;
  const one = async (file: string) => {
    const path = join(at, file);
    let got: PreviewAnswer;
    try {
      // The agent writes here: a pipe in the file's place would hold the hub's one thread for ever.
      const s = lstatSync(path);
      if (!s.isFile() || s.size > 4_096) throw new Error("not a request");
      const ask = JSON.parse(readFileSync(path, "utf8")) as Partial<PreviewAsk>;
      got = await serve({ key: String(ask.key), sha: String(ask.sha) });
    } catch (e) {
      got = { refused: `the hub could not serve it: ${(e as Error).message}` };
    }
    if (ended) return;
    const tmp = join(at, `${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify(got), { flag: "wx" });
    renameSync(tmp, path.replace(/\.ask$/, ".answer"));
  };
  const seen = new Set<string>();
  const timer = setInterval(() => {
    let names: string[] = [];
    try {
      names = readdirSync(at);
    } catch {} // the agent removed it: nobody waits there
    for (const n of names)
      if (n.endsWith(".ask") && !seen.has(n)) {
        seen.add(n);
        one(n).catch((e) => console.error(`[preview] ${n}: ${(e as Error).message}`));
      }
  }, pollMs);
  timer.unref();
  return () => {
    ended = true;
    clearInterval(timer);
  };
}

/** The agent's half. No deadline of its own: the build has one, and this process ends with its command. */
export async function askPreview(
  at: string,
  ask: PreviewAsk,
  pollMs = 300,
): Promise<PreviewAnswer> {
  const id = join(at, randomUUID());
  writeFileSync(`${id}.tmp`, JSON.stringify(ask));
  renameSync(`${id}.tmp`, `${id}.ask`);
  for (;;) {
    try {
      const got = JSON.parse(readFileSync(`${id}.answer`, "utf8")) as PreviewAnswer;
      rmSync(`${id}.answer`, { force: true });
      return got;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await delay(pollMs);
  }
}

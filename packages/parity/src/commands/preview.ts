/**
 * `parity preview up|down|list`: the previews the hub serves itself (`hub/preview-run.ts`). The hub reserves a task's
 * preview and puts its URL in the brief; the porter or fixer runs `up` after each commit, which rebuilds that same URL
 * at its commit. Nothing here decides anything: it carries out what the registry says and prints where it stands.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { git } from "../hub/dispatch-git.ts";
import { PREVIEW_ASK, askPreview } from "../hub/preview-ask.ts";
import {
  type PreviewAnswer,
  ensurePreview,
  readPreviews,
  stopPreview,
} from "../hub/preview-run.ts";
import { type Answer, headline } from "./short-output.ts";

export interface PreviewFlags {
  dir: string;
  key?: string;
  sha?: string;
  json?: boolean;
  /** Seconds to wait for a place when the machine is full; `--no-wait` gives false. */
  wait?: string | false;
}

/**
 * Claude Code ends a shell command at 120 s unless the agent asks for more, and nothing in the dispatch changes that.
 * A minute of waiting leaves the other one for the build; what it cuts short the hub finishes, for the next call.
 */
export const WAIT_S = 60;
/** Not one fixed beat: several tasks wait at once, and the same one would win each freed place. */
const nap = () => delay(4_000 + Math.random() * 4_000);

const say = (json: boolean | undefined, obj: Record<string, unknown>, text: string) =>
  console.log(json ? JSON.stringify(obj) : text);

/**
 * `up` compares nothing, so a served preview is `serving`: `same` would read as a page that matches production.
 * Not started is `could not judge`: nothing is there to measure, and nothing is wrong with the commit. A build that
 * fails, or a call that names no preview, is `error`.
 */
const answer = (
  f: PreviewFlags,
  word: Answer | "serving",
  exit: number,
  obj: Record<string, unknown>,
  text: string,
): number => {
  // The log's end keeps its lines, so only what comes before it goes through `headline`.
  const [first = "", ...rest] = text.split("\n");
  say(
    f.json,
    { answer: word, ...obj },
    [headline(word, "preview up", exit, first), ...rest].join("\n"),
  );
  return exit;
};

/**
 * Exit 0 = served, 1 = its build or start failed (the log names why), 2 = not started (no recipe, or no place within
 * the wait). Only this command waits: the hub's own steps call `ensurePreview` and have their own (`previewWithRoom`).
 */
export async function previewUp(
  f: PreviewFlags,
  rest: () => Promise<unknown> = nap,
): Promise<number> {
  const dir = resolve(f.dir);
  const wait = f.wait === false ? 0 : Number(f.wait ?? WAIT_S);
  if (!(wait >= 0 && wait < 3_600)) {
    return answer(
      f,
      "error",
      2,
      { error: "bad-wait" },
      `--wait ${f.wait} is not a number of seconds under an hour`,
    );
  }
  const rec = readPreviews(dir).find((p) => p.key === f.key);
  if (!f.key || !rec) {
    return answer(
      f,
      "error",
      2,
      { error: "unknown-key" },
      `no preview is reserved under ${f.key ?? "(no --key)"}: the brief names the key`,
    );
  }
  // The commit the caller sits on: its worktree belongs to the same clone, so its local commit is there.
  const head = f.sha ?? (await git(process.cwd(), ["rev-parse", "HEAD"])).out.trim();
  const asks = process.env[PREVIEW_ASK];
  const ask = () =>
    (asks
      ? askPreview(asks, { key: rec.key, sha: head })
      : ensurePreview(dir, {
          ...{ key: rec.key, kind: rec.kind, branch: rec.branch, sha: head },
          // In a container or on a joined computer `.parity/` is beside the clone, not in it: the caller's checkout is its.
          repoDir: existsSync(join(dirname(dir), ".git")) ? dirname(dir) : process.cwd(),
        })
    ).catch(
      // Uncaught it was a stack and exit 1: the same code, as an answer.
      (e: Error): PreviewAnswer => ({
        failed: `it could not be asked for: ${e.message}`,
        log: rec.log,
      }),
    );
  // Each try is a whole question and its answer: nothing is held between two (`ensurePreview` has let its lock go).
  const until = Date.now() + wait * 1_000;
  let got = await ask();
  for (let first = true; "refused" in got && got.full && Date.now() < until; first = false) {
    // On stderr: with `--json` stdout is the one answer.
    if (first) console.error(`waiting up to ${wait} s for a place: ${got.refused}`);
    await rest();
    got = await ask();
  }
  if ("url" in got) {
    return answer(
      f,
      "serving",
      0,
      got,
      `${got.url} serves ${got.sha.slice(0, 8)}${got.reused ? " (already did)" : ""}; log: ${got.log}`,
    );
  }
  if ("failed" in got) {
    return answer(f, "error", 1, got, `not served: ${got.failed}\nlog: ${got.log}`);
  }
  return answer(
    f,
    "could not judge",
    2,
    got,
    got.full
      ? `no place for this preview${wait ? ` after ${wait} s` : ""}, nothing is served: ${got.refused}\nRun the same command once more: it waits by itself, so no loop. Still no place: hand over with "not measured: no room for a preview".`
      : `not started, nothing is served: ${got.refused}`,
  );
}

export async function previewDown(f: PreviewFlags): Promise<number> {
  if (!f.key) return 2;
  // The hub's server cannot be seen from an agent's shell on Linux: it would read as gone and lose its record alive.
  if (process.env[PREVIEW_ASK]) {
    say(f.json, { error: "hub-owned" }, "the hub serves this preview and stops it with the task");
    return 2;
  }
  const stopped = await stopPreview(resolve(f.dir), f.key);
  say(
    f.json,
    { key: f.key, stopped },
    stopped ? `${f.key} stopped` : `${f.key}: nothing of ours was running`,
  );
  return 0;
}

export function previewList(f: PreviewFlags): number {
  const all = readPreviews(resolve(f.dir));
  if (f.json) console.log(JSON.stringify(all));
  else if (!all.length) console.log("no preview is on record");
  else
    for (const p of all)
      console.log(`${p.key}  ${p.url}  ${p.sha ? p.sha.slice(0, 8) : "(not built)"}  ${p.log}`);
  return 0;
}

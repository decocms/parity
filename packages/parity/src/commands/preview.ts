/**
 * `parity preview up|down|list`: the previews the hub serves itself (`hub/preview-run.ts`). The hub reserves a task's
 * preview and puts its URL in the brief; the porter or fixer runs `up` after each commit, which rebuilds that same URL
 * at its commit. Nothing here decides anything: it carries out what the registry says and prints where it stands.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git } from "../hub/dispatch-git.ts";
import { PREVIEW_ASK, askPreview } from "../hub/preview-ask.ts";
import { ensurePreview, readPreviews, stopPreview } from "../hub/preview-run.ts";

export interface PreviewFlags {
  dir: string;
  key?: string;
  sha?: string;
  json?: boolean;
}

const say = (json: boolean | undefined, obj: Record<string, unknown>, text: string) =>
  console.log(json ? JSON.stringify(obj) : text);

/** Exit 0 = served, 1 = its build or start failed (the log names why), 2 = not started (no recipe, no room). */
export async function previewUp(f: PreviewFlags): Promise<number> {
  const dir = resolve(f.dir);
  const rec = readPreviews(dir).find((p) => p.key === f.key);
  if (!f.key || !rec) {
    say(
      f.json,
      { error: "unknown-key" },
      `no preview is reserved under ${f.key ?? "(no --key)"}: the brief names the key`,
    );
    return 2;
  }
  // The commit the caller sits on: its worktree belongs to the same clone, so its local commit is there.
  const head = f.sha ?? (await git(process.cwd(), ["rev-parse", "HEAD"])).out.trim();
  const asks = process.env[PREVIEW_ASK];
  const got = asks
    ? await askPreview(asks, { key: rec.key, sha: head })
    : await ensurePreview(dir, {
        ...{ key: rec.key, kind: rec.kind, branch: rec.branch, sha: head },
        // In a container or on a joined computer `.parity/` is beside the clone, not in it: the caller's checkout is its.
        repoDir: existsSync(join(dirname(dir), ".git")) ? dirname(dir) : process.cwd(),
      });
  if ("url" in got) {
    say(
      f.json,
      got,
      `${got.url} serves ${got.sha.slice(0, 8)}${got.reused ? " (already did)" : ""}; log: ${got.log}`,
    );
    return 0;
  }
  if ("failed" in got) {
    say(f.json, got, `not served: ${got.failed}\nlog: ${got.log}`);
    return 1;
  }
  say(f.json, got, `not started: ${got.refused}`);
  return 2;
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

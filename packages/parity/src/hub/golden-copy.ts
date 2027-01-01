/**
 * Production's recording on a joined computer (`joined-workers.ts`): kept there once, for as long as it is joined.
 *
 * A container on the hub's own machine gets the recording as a tar inside its task (`taskInput`), under a cap. A joined
 * worker does not: a large store's recording passes that cap, and the hub runs on somebody's laptop, where a few hundred
 * MB per task, held in memory and sent through a tunnel each time, is the wrong price. So a joined task names the
 * recording by an identity (`goldenId`), and the worker fetches it through its door (`/api/worker/golden`) only when it
 * does not already hold that one. The hub streams it from disk (`sendGolden`): `tar` into the response, with the
 * response's own backpressure, so neither side ever holds it whole.
 *
 * On the worker (`goldenStore`):
 *   - two tasks that ask for one identity at once share one download;
 *   - a download lands under a temporary name and becomes the copy only once `tar` ended well and what it wrote adds up
 *     to the count and bytes the hub announced: a body cut at a file boundary reads as a clean end of archive to `tar`;
 *   - the copy is made read-only (files 0444, folders 0555), and each task gets a symlink to it. An agent runs as the
 *     worker's own user, so no view it gets can be made unwritable to a determined `chmod`; what this stops is every
 *     ordinary write, `rm -rf` and `--record` into it, which is the damage an agent does by mistake. A hard-link farm
 *     would stop nothing more (the files are the same inodes) and costs a walk per task;
 *   - an older copy goes once no task uses it, and every copy goes when the worker leaves.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import { GOLDEN_AT } from "./container-brief.ts";

const ID = /^[0-9a-f]{24}$/;

/**
 * Which recording `.parity/golden` holds now, from two `stat`s and no read: the folder and its `context.json`. A new
 * recording is a new folder moved into place (`replaceGolden`) with a new `context.json`, so both change; one edited in
 * place changes the file's. Null when there is none.
 */
export function goldenId(dir: string): string | null {
  const root = join(dir, GOLDEN_AT);
  const d = statSync(root, { throwIfNoEntry: false });
  if (!d?.isDirectory()) return null;
  const c = statSync(join(root, CONTEXT_FILE), { throwIfNoEntry: false });
  const key = [d.dev, d.ino, c?.ino ?? 0, c?.size ?? 0, c ? Math.trunc(c.mtimeMs) : 0].join(":");
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** Regular files and their bytes, each path once (a hard link twice, on both sides alike). Links are not followed. */
function tally(root: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (p: string) => {
    const st = lstatSync(p);
    if (st.isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
    else if (st.isFile()) {
      files++;
      bytes += st.size;
    }
  };
  walk(root);
  return { files, bytes };
}

/**
 * The hub's recording, streamed as a tar, if it is still `want`. What was sent, or why not, goes to `said` once the
 * response ends: the migration's log then tells a recording that reached a worker from one that did not.
 */
export function sendGolden(
  dir: string,
  want: unknown,
  res: ServerResponse,
  said: (e: { golden: string; ok: boolean; files?: number; bytes?: number }) => void,
): void {
  const id = goldenId(dir);
  if (!id) {
    res.writeHead(404, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ error: "this migration has no recording" }));
  }
  // Replaced since the task was built: this one is not the one its brief was written for.
  if (want !== id) {
    res.writeHead(409, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ error: "the hub's recording is another one now" }));
  }
  const root = join(dir, GOLDEN_AT);
  const { files, bytes } = tally(root);
  res.writeHead(200, {
    "content-type": "application/x-tar",
    "cache-control": "no-store",
    "x-parity-golden": id,
    "x-parity-golden-files": String(files),
    "x-parity-golden-bytes": String(bytes),
  });
  const tar = spawn("tar", ["-c", "-C", root, "."], {
    stdio: ["ignore", "pipe", "ignore"],
    // A Mac's tar adds a `._` file beside each one that has attributes, which every file there has: on a Linux worker
    // they land as files, and the count would never match what was announced.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  // `end: false`: the response ends only when `tar` ended well. Otherwise it is cut, and the worker sees a body that
  // did not end, never a short archive that reads as whole.
  tar.stdout.pipe(res, { end: false });
  const hangUp = () => tar.kill();
  res.once("close", hangUp);
  tar.once("error", () => res.destroy());
  tar.once("close", (code) => {
    res.off("close", hangUp);
    const ok = code === 0 && !res.destroyed;
    if (ok) res.end();
    else res.destroy();
    said({ golden: id, ok, files, bytes });
  });
}

/** Writable again, so it can be removed: a folder of 0555 keeps its entries. */
function unfreeze(p: string) {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return;
  chmodSync(p, 0o755);
  for (const f of readdirSync(p)) unfreeze(join(p, f));
}
function freeze(p: string) {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const f of readdirSync(p)) freeze(join(p, f));
    chmodSync(p, 0o555);
  } else chmodSync(p, 0o444);
}
function remove(p: string) {
  unfreeze(p);
  rmSync(p, { recursive: true, force: true, maxRetries: 3 });
}

export type GoldenTaken = { at: string; release: () => void } | { missing: string };

export interface GoldenStore {
  /** The copy of `id`, fetched if this worker does not hold it. Each `at` is released when its task is gone. */
  take(id: string): Promise<GoldenTaken>;
  /** Every copy removed: the worker leaves. */
  clear(): Promise<void>;
}

/**
 * The worker's copies, under `<root>/golden`. `download` asks the hub for one identity (`POST …/api/worker/golden`).
 * What a worker killed before it cleaned up left there is removed first: the folder is this store's alone.
 */
export function goldenStore(
  root: string,
  download: (id: string, signal?: AbortSignal) => Promise<Response>,
): GoldenStore {
  const at = join(root, "golden");
  if (existsSync(at)) remove(at);
  // The store's, not a task's: a download two tasks wait for must not end because one of them was stopped.
  const leaving = new AbortController();
  const copies = new Map<string, { ready: Promise<string | { missing: string }>; users: number }>();
  /** The last one asked for: the hub's newest. Any other goes once no task holds it. */
  let newest = "";
  const sweep = async () => {
    for (const [id, c] of [...copies]) {
      if (id === newest || c.users) continue;
      copies.delete(id);
      const got = await c.ready;
      if (typeof got === "string") remove(got);
    }
  };

  async function fetchInto(id: string): Promise<string | { missing: string }> {
    mkdirSync(at, { recursive: true });
    const part = mkdtempSync(join(at, `.${id}.part-`));
    try {
      const r = await download(id, leaving.signal);
      if (r.status !== 200) {
        const j = (await r.json().catch(() => ({}))) as { error?: unknown };
        return { missing: typeof j.error === "string" ? j.error : `the hub answered ${r.status}` };
      }
      const files = Number(r.headers.get("x-parity-golden-files"));
      const bytes = Number(r.headers.get("x-parity-golden-bytes"));
      if (r.headers.get("x-parity-golden") !== id || !r.body || !(files >= 0) || !(bytes >= 0)) {
        await r.body?.cancel();
        return { missing: "the hub's answer does not say which recording it is, or its size" };
      }
      const tar = spawn("tar", ["-x", "-C", part], { stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      tar.stderr.on("data", (b: Buffer) => {
        err = (err + b).slice(-300);
      });
      const exited = new Promise<number | null>((done) => {
        tar.once("error", () => done(-1));
        tar.once("close", done);
      });
      // An error here is not yet a cut download: GNU tar ends at the archive's own end and leaves the padding after
      // it unread, so the last write fails on a copy that is whole. `tar` and the count say which one it was.
      const cut = await pipeline(
        Readable.fromWeb(r.body as import("node:stream/web").ReadableStream),
        tar.stdin,
      ).then(
        () => false,
        () => true,
      );
      const code = await exited;
      const got = tally(part);
      const whole = got.files === files && got.bytes === bytes;
      if (cut && (code !== 0 || !whole)) return { missing: "the download was cut" };
      if (code !== 0) return { missing: `tar -x exited ${code}: ${err.trim()}` };
      if (!whole)
        return {
          missing: `the download is incomplete: ${got.files} files and ${got.bytes} bytes of ${files} and ${bytes}`,
        };
      freeze(part);
      const copy = join(at, id);
      renameSync(part, copy);
      return copy;
    } catch (e) {
      // Never the error's text whole: a fetch error can carry the hub's address.
      return { missing: `the download failed (${(e as Error).name})` };
    } finally {
      if (existsSync(part)) remove(part);
    }
  }

  return {
    async take(id) {
      if (!ID.test(id)) return { missing: "the task names no recording this worker can ask for" };
      newest = id;
      let c = copies.get(id);
      if (!c) {
        c = { ready: fetchInto(id), users: 0 };
        copies.set(id, c);
      }
      c.users++;
      const got = await c.ready;
      if (typeof got !== "string") {
        c.users--;
        // A later task asks again: the hub may have it by then.
        if (copies.get(id) === c && !c.users) copies.delete(id);
        return got;
      }
      await sweep();
      let released = false;
      return {
        at: got,
        release: () => {
          if (released) return;
          released = true;
          c.users--;
          void sweep();
        },
      };
    },
    async clear() {
      leaving.abort();
      await Promise.allSettled([...copies.values()].map((c) => c.ready));
      copies.clear();
      if (existsSync(at)) remove(at);
    },
  };
}

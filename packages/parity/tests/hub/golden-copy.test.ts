/**
 * A joined computer's one copy of production's recording (`golden-copy.ts`): the hub streams it from disk, the worker
 * fetches it once per recording, never uses a download that was cut, and hands each task a view it cannot write.
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { goldenId, goldenStore, sendGolden } from "../../src/hub/golden-copy.ts";
import { type TaskInput, runWorkerTask } from "../../src/hub/worker-task.ts";
import { getPackageVersion } from "../../src/util/version.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
const servers: Server[] = [];
beforeEach(() => {
  tmp = makeTmpDir("parity-golden-copy-");
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  // The copies are read-only: the store's own `clear` is what removes them, and each test calls it.
  tmp.cleanup();
});

/** A `.parity/` with a recording of two pages whose screenshots are byte-equal. */
function hubDir(marker = "first") {
  const dir = join(tmp.path, "hub", ".parity");
  const g = join(dir, "golden");
  mkdirSync(join(g, "files"), { recursive: true });
  writeFileSync(join(g, "context.json"), JSON.stringify({ recordedAt: marker }));
  writeFileSync(join(g, "files", "0001-a.png"), "png".repeat(1000));
  writeFileSync(join(g, "files", "0002-b.png"), "png".repeat(1000));
  writeFileSync(join(g, "marker.txt"), marker);
  return dir;
}

/** The hub's route, alone: each request counted. */
async function serve(dir: string, handle = sendGolden) {
  const asked: string[] = [];
  const sent: Array<{ ok: boolean }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const want = JSON.parse(body || "{}").golden;
    asked.push(want);
    handle(dir, want, res, (e) => sent.push(e));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const download = (id: string, signal?: AbortSignal) =>
    fetch(url, { method: "POST", body: JSON.stringify({ golden: id }), signal });
  return { asked, sent, url, download };
}

const rootRuns = process.getuid?.() === 0;

describe("a joined worker's copy of the recording", () => {
  it("downloads it once for two tasks that start together, and each gets a copy it cannot write", async () => {
    const dir = hubDir();
    const id = goldenId(dir) as string;
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    const hub = await serve(dir);
    const store = goldenStore(join(tmp.path, "worker"), hub.download);
    const [a, b] = await Promise.all([store.take(id), store.take(id)]);
    expect(hub.asked).toEqual([id]);
    if (!("at" in a) || !("at" in b)) throw new Error(`no copy: ${JSON.stringify([a, b])}`);
    expect(a.at).toBe(b.at);
    expect(readFileSync(join(a.at, "marker.txt"), "utf8")).toBe("first");
    expect(readdirSync(join(a.at, "files")).sort()).toEqual(["0001-a.png", "0002-b.png"]);
    // A third, later, finds it there.
    const c = await store.take(id);
    expect(hub.asked).toHaveLength(1);
    expect(hub.sent).toEqual([expect.objectContaining({ ok: true, files: 4 })]);
    if (!rootRuns) {
      expect(() => writeFileSync(join(a.at, "marker.txt"), "changed")).toThrow(/EACCES/);
      expect(() => writeFileSync(join(a.at, "new.txt"), "x")).toThrow(/EACCES/);
      expect(() => rmSync(join(a.at, "files"), { recursive: true })).toThrow(/EACCES/);
    }
    for (const x of [a, b, c]) if ("at" in x) x.release();
    await store.clear();
    expect(existsSync(join(tmp.path, "worker", "golden"))).toBe(false);
  });

  it("fetches a new recording again, and drops the old one once no task holds it", async () => {
    const dir = hubDir("first");
    const first = goldenId(dir) as string;
    const hub = await serve(dir);
    const store = goldenStore(join(tmp.path, "worker"), hub.download);
    const old = await store.take(first);
    if (!("at" in old)) throw new Error(old.missing);
    // `replaceGolden`: a new folder renamed into place.
    const g = join(dir, "golden");
    renameSync(g, `${g}.old`);
    hubDir("second");
    const second = goldenId(dir) as string;
    expect(second).not.toBe(first);
    // A task built for the first one, asked for after the swap, is told so.
    const stale = goldenStore(join(tmp.path, "late"), hub.download);
    expect(await stale.take(first)).toEqual({ missing: "the hub's recording is another one now" });
    await stale.clear();
    const now = await store.take(second);
    if (!("at" in now)) throw new Error(now.missing);
    expect(readFileSync(join(now.at, "marker.txt"), "utf8")).toBe("second");
    expect(hub.asked.filter((x) => x === second)).toHaveLength(1);
    // The old copy is still a task's until it ends.
    expect(existsSync(old.at)).toBe(true);
    old.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(old.at)).toBe(false);
    expect(readdirSync(join(tmp.path, "worker", "golden"))).toEqual([second]);
    now.release();
    await store.clear();
  });

  it.each([
    ["cut mid-file", "destroy"],
    ["ended cleanly at a file boundary, one file short", "short"],
  ] as const)("never uses a download %s", async (_, how) => {
    const dir = hubDir();
    const id = goldenId(dir) as string;
    // The real answer's bytes and headers, then the body given short.
    const real = await serve(dir);
    const answer = await real.download(id);
    const whole = Buffer.from(await answer.arrayBuffer());
    const cut = await serve(dir, (_d, _w, res) => {
      res.writeHead(200, {
        "x-parity-golden": id,
        "x-parity-golden-files": String(answer.headers.get("x-parity-golden-files")),
        "x-parity-golden-bytes": String(answer.headers.get("x-parity-golden-bytes")),
      });
      if (how === "destroy") {
        res.write(whole.subarray(0, 1024 + 700));
        setTimeout(() => res.destroy(), 20);
      } else {
        // The first member's header and its one block: a clean tar of fewer files.
        res.end(whole.subarray(0, 1024));
      }
    });
    const root = join(tmp.path, "worker");
    const store = goldenStore(root, cut.download);
    const got = await store.take(id);
    expect(got).toEqual({ missing: expect.stringMatching(/cut|incomplete|tar -x/) });
    // Nothing of it is left to be taken for a copy, under its name or a temporary one.
    expect(readdirSync(join(root, "golden"))).toEqual([]);
    // Asked again, it downloads again: a failure is not kept.
    await store.take(id);
    expect(cut.asked).toHaveLength(2);
    await store.clear();
  });

  it("keeps a whole download whose padding `tar` leaves unread (GNU tar ends at the archive's own end)", async () => {
    const dir = hubDir();
    const id = goldenId(dir) as string;
    const real = await serve(dir);
    const answer = await real.download(id);
    const whole = Buffer.from(await answer.arrayBuffer());
    const padded = await serve(dir, (_d, _w, res) => {
      res.writeHead(200, {
        "x-parity-golden": id,
        "x-parity-golden-files": String(answer.headers.get("x-parity-golden-files")),
        "x-parity-golden-bytes": String(answer.headers.get("x-parity-golden-bytes")),
      });
      // Far more than a pipe holds, so the writer always meets a reader that has gone.
      res.end(Buffer.concat([whole, Buffer.alloc(8 << 20)]));
    });
    const store = goldenStore(join(tmp.path, "worker"), padded.download);
    const got = await store.take(id);
    if (!("at" in got)) throw new Error(got.missing);
    expect(readFileSync(join(got.at, "marker.txt"), "utf8")).toBe("first");
    got.release();
    await store.clear();
  });

  it("streams a 200 MB recording without the hub's memory growing by its size", async () => {
    const dir = hubDir();
    const big = openSync(join(dir, "golden", "files", "big.png"), "w");
    ftruncateSync(big, 200 << 20);
    closeSync(big);
    const id = goldenId(dir) as string;
    const hub = await serve(dir);
    const gc = (globalThis as { gc?: () => void }).gc;
    gc?.();
    const before = process.memoryUsage();
    let peak = 0;
    let buffers = 0;
    const sample = setInterval(() => {
      const m = process.memoryUsage();
      peak = Math.max(peak, m.rss - before.rss);
      buffers = Math.max(buffers, m.arrayBuffers - before.arrayBuffers);
    }, 10);
    // The worker is another process: only the hub's side is in this one.
    const drained = await new Promise<string>((done, fail) => {
      const child = spawn(
        process.execPath.includes("bun") ? process.execPath : "node",
        [
          "-e",
          `fetch(process.argv[1],{method:"POST",body:JSON.stringify({golden:process.argv[2]})}).then(async r=>{let n=0;for await(const c of r.body)n+=c.length;console.log(r.status+" "+n)})`,
          hub.url,
          id,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      let out = "";
      child.stdout.on("data", (b) => {
        out += b;
      });
      child.once("error", fail);
      child.once("close", () => done(out.trim()));
    });
    clearInterval(sample);
    const [status = 0, bytes = 0] = drained.split(" ").map(Number);
    expect(status).toBe(200);
    expect(bytes).toBeGreaterThan(200 << 20);
    expect(hub.sent).toEqual([expect.objectContaining({ ok: true })]);
    const mb = (n: number) => (n / 2 ** 20).toFixed(1);
    console.info(`hub: rss +${mb(peak)} MB, buffers +${mb(buffers)} MB, sending ${mb(bytes)} MB`);
    // A hub that held it grows by its whole size at least: 409 MB here, the tar and its copy. Streaming costs what
    // garbage Node lets pile up before it collects external buffers: about 100 MB under vitest whether 200, 600 or
    // 1200 MB go through (under bun, 36-46 MB). Three quarters of the size tells the two apart on a busy machine.
    expect(peak).toBeLessThan(150 << 20);
  }, 60_000);
});

describe("a joined task and its recording", () => {
  const line = (prompt: string) =>
    Buffer.from(
      `${JSON.stringify({
        ...{ v: 1, version: getPackageVersion(), base: "main", files: {} },
        author: { name: "qa", email: "qa@example.com" },
        remote: "/nonexistent/acme.git",
        goldenCopy: "a".repeat(24),
        task: {
          ...{ id: "d-1", isolation: "component:hero", branch: "parity/hero", write: true },
          job: { agent: "fixer", prompt, maxTurns: 1, maxBudgetUsd: 0.01 },
        },
      } satisfies Partial<TaskInput>)}\n`,
    );
  const run = (prompt: string, golden: string | { missing: string }) => {
    let seen = "";
    const ran = runWorkerTask(line(prompt), {
      ...{ root: tmp.path, signal: new AbortController().signal, say: () => {} },
      golden,
      dispatch: async (i) => {
        seen = i.prompt;
        return {
          ...{ status: "done", dispatchId: String(i.id), sessionId: null },
          ...{ costUsd: null, stepsLost: 0 },
        };
      },
    });
    return { ran, seen: () => seen };
  };

  it("reads live production, and says so, when the recording could not be had", async () => {
    const r = run(
      "Fix it\ngolden_dir: /parity-task/.parity/golden\nprod_url: https://example.com\n",
      {
        missing: "the download was cut",
      },
    );
    const out = await r.ran;
    expect(out.goldenMissing).toEqual({ reason: "the download was cut", instead: "live" });
    // Reached the dispatch (or failed at the nonexistent remote after it): the line is gone either way.
    if (r.seen()) expect(r.seen()).not.toContain("golden_dir");
  });

  it("does not run a brief that needs the recording past its golden_dir line", async () => {
    const r = run("Run parity probe --golden /parity-task/.parity/golden --page /\n", {
      missing: "the download was cut",
    });
    const out = await r.ran;
    expect(out.result).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("the brief needs it"),
    });
    expect(out.goldenMissing).toEqual({ reason: "the download was cut", instead: "refused" });
    expect(r.seen()).toBe("");
  });
});

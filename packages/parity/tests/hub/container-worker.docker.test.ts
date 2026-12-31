/**
 * The container worker against a real Docker and a real worker image (`Dockerfile.worker`). It needs both, so
 * it runs only when `PARITY_WORKER_TEST_IMAGE` names an image this machine has:
 *
 *   docker build -t parity-worker:local -f packages/parity/Dockerfile.worker .
 *   PARITY_WORKER_TEST_IMAGE=parity-worker:local bunx vitest run tests/hub/container-worker.docker.test.ts
 *
 * An agent needs a remote the container reaches: a git HTTP server this test starts on the Docker bridge's address
 * of this machine, and stops. Its agent is fake (no model): the image's real entry runs it in place of the dispatch.
 *
 * Given an image, it never skips: a guard that is skipped where it is meant to run stops guarding unseen.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerPreflight, containerWorker, ownerOf } from "../../src/hub/container-worker.ts";
import type { WorkerTask } from "../../src/hub/worker.ts";
import { git, rig } from "./dispatch.rig.ts";

const image = process.env.PARITY_WORKER_TEST_IMAGE?.trim();
const why = image
  ? await containerPreflight(image)
  : "PARITY_WORKER_TEST_IMAGE is not set, so there is no worker image to run";
if (image && why) throw new Error(`PARITY_WORKER_TEST_IMAGE=${image}, and it cannot run: ${why}`);
if (why) console.warn(`container-worker.docker.test.ts skipped: ${why}`);

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("trunk", "trunk");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const mine = () =>
  execFileSync("docker", ["ps", "-aq", "--filter", `label=parity.worker.owner=${ownerOf(r.dir)}`], {
    encoding: "utf8",
  }).trim();
const argv = (cmd: string[]): WorkerTask => ({
  ...{ id: "d-1", isolation: "gate", branch: null, write: false },
  job: { argv: cmd },
});

describe.skipIf(!!why)(`a real container${why ? ` (skipped: ${why})` : ""}`, () => {
  const make = () =>
    containerWorker({
      dir: r.dir,
      repoDir: r.work,
      image: image as string,
      stopSeconds: 2,
      beatMs: 500,
    });

  it("runs the target's code on a checkout it got as a bundle, as the sandbox user, and leaves nothing", async () => {
    vi.stubEnv("GH_TOKEN", `ghp_${"Zz9".repeat(12)}`);
    let beats = 0;
    const script = "git log -1 --format=%s; id -un; cat a.txt; env | grep -c -i token || true";
    const out = await make().run(argv(["sh", "-c", script]), {
      signal: new AbortController().signal,
      beat: () => beats++,
    });
    expect(out).toMatchObject({ status: "done", exit: 0 });
    expect(out.output?.split("\n")).toEqual(["first", "sandbox", "a", "0"]);
    expect(beats).toBeGreaterThan(0);
    expect(mine()).toBe("");
  }, 180_000);

  it("stops and removes a container whose lease ends", async () => {
    const stop = new AbortController();
    const run = make().run(argv(["sleep", "600"]), { signal: stop.signal, beat: () => {} });
    for (let i = 0; i < 120 && !mine(); i++) await new Promise((f) => setTimeout(f, 500));
    expect(mine()).not.toBe("");
    stop.abort();
    expect((await run).status).toBe("aborted");
    expect(mine()).toBe("");
  }, 180_000);

  it("ends an agent task it cannot fetch for as a failure that names none of its credentials", async () => {
    const token = `ghp_${"Yy8".repeat(12)}`;
    const key = `sk-ant-test-${"w".repeat(24)}`;
    vi.stubEnv("GH_TOKEN", token);
    const w = containerWorker({
      ...{ dir: r.dir, repoDir: r.work, image: image as string },
      credential: () => ({ label: "org", env: { ANTHROPIC_API_KEY: key } }),
    });
    const out = await w.run(
      {
        ...{ id: "d-2", isolation: "component:hero", branch: "parity/hero", write: true },
        job: { agent: "fixer", prompt: "Fix it", maxTurns: 1, maxBudgetUsd: 0.01 },
      },
      { signal: new AbortController().signal, beat: () => {} },
    );
    expect(out).toMatchObject({ status: "failed", reason: expect.stringContaining("git fetch") });
    expect(JSON.stringify(out)).not.toContain(token);
    expect(JSON.stringify(out)).not.toContain(key);
    expect(mine()).toBe("");
  }, 180_000);
});

/**
 * `git http-backend` behind a server bound to `host` only, serving the bare repos under `root`. Anonymous, and
 * pushes allowed: it exists for one test, on an address only this machine's containers reach.
 */
async function gitServer(root: string, host: string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "test",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      },
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let sent = false;
    cgi.stdout.on("data", (c: Buffer) => {
      if (sent) return void res.write(c);
      head = Buffer.concat([head, c]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers = Object.fromEntries(
        head
          .subarray(0, end)
          .toString()
          .split("\r\n")
          .map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]),
      );
      const status = Number.parseInt(headers.Status ?? "200", 10);
      delete headers.Status;
      res.writeHead(status, headers);
      sent = true;
      res.write(head.subarray(end + 4));
    });
    cgi.stdout.on("end", () => res.end());
  });
  await new Promise<void>((done) => server.listen(0, host, done));
  return { url: `http://${host}:${(server.address() as AddressInfo).port}`, server };
}

describe.skipIf(!!why)(`a fake agent in a real container${why ? ` (skipped: ${why})` : ""}`, () => {
  let served: Server | undefined;
  afterEach(async () => {
    await new Promise((done) => (served ? served.close(done) : done(null)));
    served = undefined;
  });

  /**
   * The fixture, bundled with the image's own dependencies left out, and put back together inside under a folder
   * that finds them and the image's `package.json` (its version is checked against the hub's). One argument cannot
   * hold it all, so it goes in pieces.
   */
  function fakeEntry(): string[] {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8"));
    const out = join(r.path, "fake.js");
    execFileSync("bun", [
      ...[
        "build",
        join(__dirname, "container-entry.docker.fixture.ts"),
        "--target=bun",
        "--minify",
      ],
      ...Object.keys(pkg.dependencies).map((d) => `--external=${d}`),
      ...["--outfile", out],
    ]);
    const js = readFileSync(out, "utf8");
    const pieces = js.match(/[\s\S]{1,100000}/g) ?? [];
    expect(pieces.length).toBeGreaterThan(0);
    const at = "/opt/parity/packages/parity";
    const put = [
      "mkdir -p /tmp/p/dist",
      `ln -s ${at}/package.json ${at}/node_modules /tmp/p/`,
      'printf %s "$@" > /tmp/p/dist/fake.js',
      "exec bun /tmp/p/dist/fake.js",
    ].join(" && ");
    return ["sh", "-c", put, "fake", ...pieces];
  }

  it("reads its brief's files, the source at the cut included, and pushes to a remote the container reaches", async () => {
    const host = execFileSync(
      "docker",
      ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
      { encoding: "utf8" },
    ).trim();
    const s = await gitServer(r.path, host);
    served = s.server;
    git(r.remote, "config", "http.receivepack", "true");
    git(r.work, "remote", "set-url", "origin", `${s.url}/remote.git`);
    const source = join(r.path, "source-repo");
    mkdirSync(join(source, "sections"), { recursive: true });
    execFileSync("git", ["init", "-q", source]);
    writeFileSync(join(source, "sections", "Hero.tsx"), "export default 'cut'\n");
    git(source, "add", "-A");
    git(source, "-c", "user.name=qa", "-c", "user.email=qa@example.com", "commit", "-qm", "cut");
    const sha = git(source, "rev-parse", "HEAD");
    writeFileSync(join(source, "sections", "Hero.tsx"), "export default 'later'\n");
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ source: { repo: source, snapshot: { sha } }, target: { branch: "trunk" } }),
    );
    writeFileSync(join(r.dir, "migration-plan.json"), '{"pages":[]}');
    vi.stubEnv("GH_TOKEN", `ghp_${"Xx7".repeat(12)}`);
    const w = containerWorker({
      ...{ dir: r.dir, repoDir: r.work, image: image as string, beatMs: 500 },
      credential: () => ({
        label: "org",
        env: { ANTHROPIC_API_KEY: `sk-ant-test-${"v".repeat(24)}` },
      }),
      entry: fakeEntry(),
    });
    const prompt = [
      `plan_path: ${join(r.dir, "migration-plan.json")}`,
      `source_dir: ${source}`,
    ].join("\n");
    const out = await w.run(
      {
        ...{ id: "d-3", isolation: "component:hero", branch: "parity/hero", write: true },
        job: { agent: "porter", prompt, maxTurns: 1, maxBudgetUsd: 0.01 },
      },
      { signal: new AbortController().signal, beat: () => {} },
    );
    expect(out, out.reason).toMatchObject({ status: "done" });
    expect(git(r.remote, "show", "parity/hero:proof.txt").split("\n")).toEqual([
      '{"pages":[]}',
      "export default 'cut'",
      "sandbox",
    ]);
    expect(mine()).toBe("");
  }, 300_000);
});

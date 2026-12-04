import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  partitionPages,
  readWorkers,
  workersDownCommand,
  workersStatusCommand,
  workersUpCommand,
} from "../../src/commands/workers.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("parity workers up", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => {
    tmp.cleanup();
    vi.unstubAllEnvs();
  });

  it("local spawns N detached workers, each told to work under the lease", async () => {
    tmp = makeTmpDir();
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    const bin = join(tmp.path, "fake-claude.sh");
    writeFileSync(bin, `#!/bin/sh\necho "$PARITY_AGENT $*" > "${tmp.path}/$PARITY_AGENT.argv"\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv("PARITY_CLAUDE_BIN", bin);
    expect(workersUpCommand({ backend: "local", n: 3, dir })).toBe(0);
    const argv = () => readdirSync(tmp.path).filter((f) => f.endsWith(".argv"));
    const end = Date.now() + 5000;
    while (argv().length < 3 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    expect(argv().sort()).toEqual(["worker-1.argv", "worker-2.argv", "worker-3.argv"]);
    const one = readFileSync(join(tmp.path, "worker-2.argv"), "utf8");
    expect(one).toContain("--permission-mode acceptEdits -p");
    expect(one).toContain("parity plan claim --by worker-2");
    expect(one).toContain("--token");
    expect(readWorkers(dir).map((w) => w.id)).toEqual(["worker-1", "worker-2", "worker-3"]);
  });

  it("an unwired backend starts nothing and does not report success", () => {
    tmp = makeTmpDir();
    const dir = join(tmp.path, ".parity");
    expect(workersUpCommand({ backend: "deco-sandbox", n: 2, dir })).toBe(1);
    expect(workersUpCommand({ backend: "deco-sandbox", n: 2, dir, dryRun: true })).toBe(0);
    expect(existsSync(join(dir, "workers"))).toBe(false);
    expect(existsSync(join(dir, "workers.json"))).toBe(false);
    expect(workersUpCommand({ backend: "k8s", n: 2, dir })).toBe(1);
  });
});

// The transport is the `conductor` CLI; a fake script stands in for it (no network). It logs its
// argv and answers like `conductor --json`, or fails when FAKE_FAIL_AT matches the call number.
describe("parity workers — conductor-cloud", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let calls: string;
  afterEach(() => {
    tmp.cleanup();
    vi.unstubAllEnvs();
  });

  function setup(pages: { path: string; status?: string }[]) {
    tmp = makeTmpDir();
    dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ pages: pages.map((p) => ({ kind: "plp", ...p })), components: [] }),
    );
    calls = join(tmp.path, "calls");
    const bin = join(tmp.path, "fake-conductor.sh");
    writeFileSync(
      bin,
      `#!/bin/sh
n=$(( $(cat "${calls}.n" 2>/dev/null || echo 0) + 1 )); echo $n > "${calls}.n"
printf '%s\\n' "$*" >> "${calls}"
if [ "$n" = "$FAKE_FAIL_AT" ]; then echo "error: No API token found." >&2; exit 3; fi
case "$*" in
  *"workspace create"*) echo "{\\"id\\":\\"ws-$n\\"}" ;;
  *"workspace status"*) echo '{"status":"running"}' ;;
esac
`,
    );
    chmodSync(bin, 0o755);
    vi.stubEnv("PARITY_CONDUCTOR_BIN", bin);
  }
  // Each call is one line only up to the multi-line prompt; key on the command prefix.
  const log = () =>
    readFileSync(calls, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("--json workspace") || l.startsWith("workspace archive"));
  const raw = () => readFileSync(calls, "utf8");

  it("partitions open pages disjointly, pending before code, skipping done ones", () => {
    setup([
      { path: "/a" },
      { path: "/b", status: "done" },
      { path: "/c", status: "code" },
      { path: "/d", status: "pending" },
    ]);
    expect(partitionPages(dir, 2)).toEqual([["/a", "/c"], ["/d"]]);
    expect(partitionPages(dir, 5)).toEqual([["/a"], ["/d"], ["/c"]]);
  });

  it("up records the workspace ids, status reads them, down archives them", () => {
    setup([{ path: "/a" }, { path: "/b" }, { path: "/c" }]);
    expect(
      workersUpCommand({ backend: "conductor-cloud", n: 2, dir, projectId: "p1", branch: "main" }),
    ).toBe(0);
    const recorded = readWorkers(dir);
    expect(recorded.length).toBe(2);
    expect(recorded.map((w) => [w.id, w.ref, w.pages])).toEqual([
      ["worker-1", "ws-1", ["/a", "/c"]],
      ["worker-2", "ws-2", ["/b"]],
    ]);
    const creates = log();
    expect(creates.length).toBe(2);
    expect(creates[0]).toContain("--json workspace create --project-id p1 --branch main");
    expect(raw()).toContain('Port ONLY these pages, in order, and nothing else: "/a", "/c".');
    expect(raw()).toContain('Port ONLY these pages, in order, and nothing else: "/b".');

    expect(workersStatusCommand({ dir })).toBe(0);
    expect(log().slice(2)).toEqual([
      "--json workspace status ws-1",
      "--json workspace status ws-2",
    ]);

    expect(workersDownCommand({ dir })).toBe(0);
    expect(log().slice(4)).toEqual(["workspace archive ws-1", "workspace archive ws-2"]);
    expect(readWorkers(dir)).toEqual([]);
  });

  it("a failed create exits non-zero, stops there, and keeps what did start for down", () => {
    setup([{ path: "/a" }, { path: "/b" }, { path: "/c" }]);
    vi.stubEnv("FAKE_FAIL_AT", "2");
    expect(workersUpCommand({ backend: "conductor-cloud", n: 3, dir, projectId: "p1" })).toBe(1);
    expect(log().length).toBe(2);
    expect(readWorkers(dir).map((w) => w.ref)).toEqual(["ws-1"]);
  });

  it("a failed archive exits non-zero and stays recorded", () => {
    setup([{ path: "/a" }]);
    expect(workersUpCommand({ backend: "conductor-cloud", n: 1, dir, projectId: "p1" })).toBe(0);
    vi.stubEnv("FAKE_FAIL_AT", "2");
    expect(workersDownCommand({ dir })).toBe(1);
    expect(readWorkers(dir).map((w) => w.ref)).toEqual(["ws-1"]);
  });

  it("a create that answers without a workspace id is a failure, not a started worker", () => {
    setup([{ path: "/a" }]);
    const bin = join(tmp.path, "fake-conductor.sh");
    writeFileSync(bin, "#!/bin/sh\necho '{}'\n");
    expect(workersUpCommand({ backend: "conductor-cloud", n: 1, dir, projectId: "p1" })).toBe(1);
    expect(readWorkers(dir)).toEqual([]);
  });

  it("no open page starts nothing and fails", () => {
    setup([{ path: "/a", status: "done" }]);
    expect(workersUpCommand({ backend: "conductor-cloud", n: 2, dir, projectId: "p1" })).toBe(1);
    expect(existsSync(calls)).toBe(false);
  });
});

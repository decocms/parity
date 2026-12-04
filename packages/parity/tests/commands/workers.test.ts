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
import { workersUpCommand } from "../../src/commands/workers.ts";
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
  });

  it("an unwired backend starts nothing and does not report success", () => {
    tmp = makeTmpDir();
    const dir = join(tmp.path, ".parity");
    expect(workersUpCommand({ backend: "deco-sandbox", n: 2, dir })).toBe(1);
    expect(workersUpCommand({ backend: "conductor-cloud", n: 2, dir, dryRun: true })).toBe(0);
    expect(existsSync(join(dir, "workers"))).toBe(false);
    expect(workersUpCommand({ backend: "k8s", n: 2, dir })).toBe(1);
  });
});

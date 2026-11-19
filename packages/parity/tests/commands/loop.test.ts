import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loopStateCommand } from "../../src/commands/loop.ts";

function migration(loop?: string) {
  const root = mkdtempSync(join(tmpdir(), "parity-loop-"));
  mkdirSync(join(root, ".parity"));
  writeFileSync(join(root, ".parity", "migration.json"), "{}");
  if (loop !== undefined) writeFileSync(join(root, ".parity", "loop.json"), loop);
  const sub = join(root, "apps", "web");
  mkdirSync(sub, { recursive: true });
  return { root, sub };
}
const run = (dir: string) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const code = loopStateCommand({ dir, json: true });
  const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  return { code, out };
};

describe("parity loop state", () => {
  afterEach(() => vi.restoreAllMocks());
  it("reads the loop.json next to the nearest migration.json, even from a subdirectory", () => {
    const { sub } = migration(JSON.stringify({ drainForRestart: true, drainTurns: 2 }));
    expect(run(sub)).toMatchObject({ code: 1, out: { drainForRestart: true, drainTurns: 2 } });
  });
  it("not draining is exit 0, with or without a loop.json", () => {
    expect(run(migration(JSON.stringify({ drainForRestart: false })).sub).code).toBe(0);
    expect(run(migration().sub).code).toBe(0);
  });
  it("false-positive fixture: unreadable is never 'not draining'", () => {
    expect(run(migration("{nope").sub).code).toBe(2);
    expect(run(mkdtempSync(join(tmpdir(), "parity-nomig-"))).code).toBe(2);
  });
});

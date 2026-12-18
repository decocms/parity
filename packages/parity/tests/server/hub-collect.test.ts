import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectForHub } from "../../src/server/hub-migration.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const jl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

describe("the hub's collection throttle is per migration directory", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("hub-collect-");
  });
  afterEach(() => tmp.cleanup());

  const migration = (name: string, rows: unknown[]) => {
    const dir = join(tmp.path, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "events.jsonl"), jl(rows));
    return dir;
  };
  const ts = "2026-01-01T10:00:00Z";

  it("one directory's pending count is not served for another, and each throttles itself", () => {
    const a = migration("a", [
      { type: "agent-start", ts, id: "x", agent: "parity:porter" },
      {
        type: "agent-stop",
        ts,
        id: "x",
        agentId: "ag-x",
        agentTranscript: join(tmp.path, "missing.jsonl"),
        ok: true,
      },
    ]);
    const b = migration("b", [{ type: "agent-start", ts, id: "y", agent: "parity:porter" }]);
    expect(collectForHub(a)).toBe(1); // stopped, transcript not there
    expect(collectForHub(b)).toBe(0); // a global throttle would answer a's 1 here
    expect(collectForHub(a)).toBe(1); // throttled: same answer without re-reading
  });
});

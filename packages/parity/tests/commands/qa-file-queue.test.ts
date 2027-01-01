import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qaFileCommand } from "../../src/commands/qa.ts";
import { readEvents } from "../../src/hub/data.ts";
import { addCards } from "../../src/hub/page-loop-record.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const issue = (id: string, more: object = {}) => ({
  ...{ id, severity: "low", category: "functional", check: "links", page: "/", summary: id },
  ...{ verify: "parity nav-modes", ...more },
});

describe("parity qa file, for a migration whose contract keeps its cards off Studio", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let fetched: ReturnType<typeof vi.fn>;
  let out: string[];
  beforeEach(() => {
    tmp = makeTmpDir();
    out = [];
    fetched = vi.fn(async () => {
      throw new Error("Studio was called");
    });
    vi.stubGlobal("fetch", fetched);
    vi.spyOn(console, "log").mockImplementation((x) => void out.push(String(x)));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    tmp.cleanup();
  });
  const file = join("qa", "nav-strategy", "findings.json");
  const setup = (state: object) => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify(state));
    mkdirSync(join(tmp.path, "qa", "nav-strategy"), { recursive: true });
    const issues = [issue("new"), issue("open"), issue("closed"), issue("bare", { verify: "" })];
    writeFileSync(join(tmp.path, file), JSON.stringify({ issues }));
  };
  const run = () =>
    qaFileCommand({
      ...{ issues: join(tmp.path, file), url: "https://cand.example.com", yes: true, json: true },
      ...{ dir: tmp.path, round: 2, source: "nav-strategy", minSeverity: "low" },
    });
  const queue = [
    { id: "open", status: "todo" },
    { id: "closed", status: "done" },
  ];

  it("calls no Studio, and tells new, open and closed findings apart as the queue's writer does", async () => {
    setup({ board: { destination: "terminal" }, queue });
    expect(await run()).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      ...{ board: "queue", created: 1, updated: 1, regressions: 1 },
      unproven: [{ id: "bare" }],
    });
    expect(readEvents(tmp.path).filter((e) => e.type === "findings-filed")).toMatchObject([
      { round: 2, source: "nav-strategy", created: 1, updated: 1, regressions: 1, unproven: 1 },
    ]);
    expect(addCards(tmp.path, join(tmp.path, file), "/", 2)).toEqual(["new", "closed@r2"]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("with no destination recorded and no login, the queue is the board too; with Studio chosen, the login is asked for", async () => {
    vi.stubEnv("PARITY_STUDIO_URL", "");
    vi.stubEnv("PARITY_STUDIO_TOKEN", "");
    vi.stubEnv("HOME", tmp.path);
    vi.stubEnv("DATA_DIR", tmp.path);
    setup({ queue });
    expect(await run()).toBe(0);
    setup({ board: { destination: "studio" }, queue });
    expect(await run()).toBe(2);
  });
});

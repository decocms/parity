import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeFindingReason } from "../../src/board/store-findings.ts";
import type { SiteKindRecord } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * `parity sweep file` and `parity qa file` end to end on a content portal's sweep report, with the
 * board stubbed: the filing plan (dry run) is exactly what would land on the board.
 */
const boardCalls: { name: string; args: Record<string, unknown> }[] = [];
vi.mock("../../src/board/studio.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/board/studio.ts")>()),
  studioConfigFromEnv: () => ({ url: "https://studio.example/mcp", token: "t" }),
  callTool: async (_c: unknown, name: string, args: Record<string, unknown>) => {
    boardCalls.push({ name, args });
    if (name === "TASK_BOARD_ITEM_LIST") return { items: [], repos: [], columns: [] };
    if (name === "AUTOMATION_LIST") return { automations: [] };
    return {};
  },
}));

const { sweepFileCommand } = await import("../../src/commands/sweep.ts");
const { qaFileCommand } = await import("../../src/commands/qa.ts");

const FIXTURE = join(__dirname, "../fixtures/qa/content-portal.sweep.report.json");
const RUN_ID = "2026-12-29T09-00-00-000Z";
const STORE_FINDINGS = 11;

interface FilingJson {
  siteKind?: SiteKindRecord;
  storeFindingsSkipped: { id: string; check: string; reason: string }[];
  entries: { action: string; id?: string; title: string }[];
  created: number;
}

describe("a content site files no store cards", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let output: string;
  let dir: string;
  let logs: string[];
  const cwd = process.cwd();

  beforeEach(() => {
    tmp = makeTmpDir("sweep-file-kind-");
    // The filing reads ./.parityrc.json and ./.parity: run where neither belongs to the repo.
    process.chdir(tmp.path);
    output = join(tmp.path, "parity-output");
    dir = join(tmp.path, ".parity");
    mkdirSync(join(output, "runs", RUN_ID), { recursive: true });
    mkdirSync(dir, { recursive: true });
    boardCalls.length = 0;
    logs = [];
    vi.spyOn(console, "log").mockImplementation((m: unknown) => {
      logs.push(String(m));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    tmp.cleanup();
  });

  const writeReport = (over: Record<string, unknown> = {}) => {
    const r = { ...JSON.parse(readFileSync(FIXTURE, "utf8")), ...over };
    writeFileSync(join(output, "runs", RUN_ID, "report.json"), JSON.stringify(r));
    return r as { allIssues: { id: string; check: string }[] };
  };
  const writeQa = (kind: string) =>
    writeFileSync(
      join(dir, "qa.json"),
      JSON.stringify({
        version: 1,
        profile: "new-site",
        candUrl: "https://portal.example",
        site: { kind, evidence: "stated by the owner (--site)" },
        createdAt: "2026-12-01T00:00:00Z",
      }),
    );
  const fileSweep = async (o: Record<string, unknown> = {}): Promise<FilingJson> => {
    const code = await sweepFileCommand({ output, run: RUN_ID, json: true, dir, ...o });
    expect(code).toBe(0);
    return JSON.parse(logs.find((l) => l.startsWith("{")) ?? "null");
  };
  const storeCards = (f: FilingJson, issues: { id: string; check: string }[]) =>
    f.entries.filter((e) => {
      const i = issues.find((x) => x.id === e.id);
      return i && storeFindingReason(i);
    });

  it("owner said content in qa.json, on a report written before the run knew the kind: 0 store cards, each listed", async () => {
    writeQa("content");
    const report = writeReport();
    const f = await fileSweep();
    expect(f.siteKind).toMatchObject({ kind: "content", source: "qa.json" });
    // Floor: the filing filed something (the portal's real defects), so "0 store cards" is not "0 cards".
    expect(f.entries.length).toBeGreaterThanOrEqual(5);
    expect(storeCards(f, report.allIssues)).toEqual([]);
    expect(f.storeFindingsSkipped).toHaveLength(STORE_FINDINGS);
    for (const s of f.storeFindingsSkipped)
      expect(s.reason).toMatch(/^site kind is content \(qa\.json: .+\); .+/);
  });

  it("false-positive guard: a DETECTED content kind drops nothing; the store cards are filed with a note", async () => {
    // A headless store misread as content: the store findings left are the ones that contradict the
    // detection (an explicit --flows, the sweeper's own), exactly the broken add-to-cart card.
    const report = writeReport({
      siteKind: { kind: "content", source: "detected", evidence: "no commerce signal" },
    });
    const f = (await fileSweep()) as FilingJson & { siteKindNote?: string };
    expect(f.storeFindingsSkipped).toEqual([]);
    expect(storeCards(f, report.allIssues)).toHaveLength(STORE_FINDINGS);
    expect(f.siteKindNote).toMatch(/detected as content.+filed anyway/);
  });

  it("the run recorded an ANSWERED content kind: filtered, listed on the console and on the summary card", async () => {
    const report = writeReport({
      siteKind: {
        kind: "content",
        source: "flag",
        evidence: "stated on the command line (--profile content)",
      },
    });
    const code = await sweepFileCommand({ output, run: RUN_ID, dir, yes: true });
    expect(code).toBe(0);
    // Not --json: the console names every finding left off the board.
    expect(logs.filter((l) => l.includes("  not filed  ")).length).toBe(STORE_FINDINGS);
    const created = boardCalls.filter((c) => c.name === "TASK_BOARD_ITEM_CREATE");
    const summary = created.find((c) => String(c.args.title).includes("Sweep portal.example"));
    expect(summary?.args.description).toMatch(/## Fora do escopo/);
    for (const c of created)
      expect(String(c.args.title)).not.toMatch(/carrinho|Jornada de compra|checkout/i);
    logs.length = 0;
    const f = await fileSweep();
    expect(storeCards(f, report.allIssues)).toEqual([]);
    expect(f.storeFindingsSkipped).toHaveLength(STORE_FINDINGS);
  });

  it("false-positive guard: a store keeps every store finding as a card", async () => {
    const report = writeReport({
      siteKind: { kind: "commerce", source: "detected", evidence: "vtexassets" },
    });
    const f = await fileSweep();
    expect(f.storeFindingsSkipped).toEqual([]);
    expect(storeCards(f, report.allIssues)).toHaveLength(STORE_FINDINGS);
  });

  it("an owner's commerce answer is never overridden by a detected content kind", async () => {
    writeQa("commerce");
    const report = writeReport({
      siteKind: { kind: "content", source: "detected", evidence: "no commerce signal" },
    });
    const f = await fileSweep();
    expect(f.siteKind).toMatchObject({ kind: "commerce", source: "qa.json" });
    expect(storeCards(f, report.allIssues)).toHaveLength(STORE_FINDINGS);
  });

  it("qa file takes the same filter: --site content drops the store findings before the proof gate", async () => {
    const report = writeReport();
    const issuesFile = join(tmp.path, "findings.json");
    // Every finding carries a verify command, so only the kind can keep one off the board.
    writeFileSync(
      issuesFile,
      JSON.stringify(
        report.allIssues.map((i) => ({
          ...i,
          evidence: [],
          verify: "curl -sI https://portal.example/",
        })),
      ),
    );
    const code = await qaFileCommand({
      issues: issuesFile,
      url: "https://portal.example",
      json: true,
      site: "content",
    });
    expect(code).toBe(0);
    const f: FilingJson & { unproven: unknown[] } = JSON.parse(
      logs.find((l) => l.startsWith("{")) ?? "null",
    );
    expect(f.entries.length).toBeGreaterThanOrEqual(5);
    expect(storeCards(f, report.allIssues)).toEqual([]);
    expect(f.storeFindingsSkipped).toHaveLength(STORE_FINDINGS);
    for (const s of f.storeFindingsSkipped) expect(s.reason).toMatch(/--site commerce/);
    expect(f.unproven).toEqual([]);
  });
});

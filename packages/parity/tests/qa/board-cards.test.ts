import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioConfig, StudioTask, ToolCaller } from "../../src/board/studio.ts";
import { type SweepRunInfo, filedCardBody, issueCardTitle, summaryCardTitle } from "../../src/board/sweep-cards.ts";
import { qaCardsSyncCommand } from "../../src/commands/qa.ts";
import { patchOverlay } from "../../src/hub/queue-overlay.ts";
import { readiness } from "../../src/hub/readiness.ts";
import { BOARD_FROM, boardRows, readBoardSync, syncBoardCards } from "../../src/qa/board-cards.ts";
import type { Issue } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/*
 * Fixtures are built with the code that files real cards (`filedCardBody`, `issueCardTitle`,
 * `summaryCardTitle`), so the marker, the `Severidade:` line and the summary title the sync parses
 * are byte for byte what `parity sweep --board` / `parity qa file` put on the board.
 */

const CAND = "https://cand.example";
const OTHER = "https://other-store.example";
const CFG: StudioConfig = { url: "https://studio.example/api/org_example/mcp/self", token: "t" };

const issue = (over: Partial<Issue> = {}): Issue =>
  ({
    id: "visual-diff:hero",
    check: "visual-diff",
    category: "visual",
    severity: "high",
    summary: "hero banner missing on the home",
    page: "/",
    evidence: [],
    ...over,
  }) as Issue;

const runInfo = (url = CAND, runId = "2026-12-20T10-00-00"): SweepRunInfo => ({
  runId,
  url,
  timestamp: "2026-12-20T10:00:00Z",
  totals: { pages: 3, issues: 1, critical: 0, high: 1, medium: 0, low: 0 },
});

let seq = 470;
/** A board item as TASK_BOARD_ITEM_LIST returns it for a card parity filed. */
const filed = (i: Issue, status: string, url = CAND, statusSince = "2026-12-20T13:00:00Z", runId?: string): StudioTask => ({
  id: `board_${++seq}`,
  keySeq: String(seq),
  title: issueCardTitle(i),
  description: filedCardBody(i, runInfo(url, runId)),
  status,
  priority: "none",
  type: "task",
  repo: "acme/storefront",
  statusSince,
  updatedAt: statusSince,
});
const summary = (url = CAND): StudioTask => ({
  id: `board_${++seq}`,
  keySeq: String(seq),
  title: summaryCardTitle(runInfo(url)),
  description: "Site: …",
  status: "triage",
});
const typed = (title: string, status = "todo", priority = "high"): StudioTask => ({
  id: `board_${++seq}`,
  keySeq: String(seq),
  title,
  description: "Typed by a person on the board, no marker.",
  status,
  priority,
});

const caller =
  (items: unknown): ToolCaller =>
  async <T>() =>
    ({ items, repos: [], columns: [] }) as T;

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};

describe("qa cards sync (board -> queue-sync.json)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const site = { candHost: "cand.example" };
  const file = () => JSON.parse(readFileSync(join(dir, "queue-sync.json"), "utf8"));

  beforeEach(() => {
    tmp = makeTmpDir("qa-board-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  it("keeps only the candidate's marked cards, reads severity and lane, and counts what it could not attribute", () => {
    const items = [
      filed(issue(), "in_progress"),
      filed(issue({ id: "a", severity: "critical", summary: "checkout button does nothing", page: "/cart" }), "done"),
      filed(issue({ id: "b", severity: "medium", summary: "footer link 404", page: "/sobre" }), "post_deploy_validation"),
      filed(issue({ id: "c", severity: "critical", summary: "another store's card" }), "todo", OTHER),
      typed("Banner errado na home"),
      summary(),
    ];
    const { rows, unattributed, otherHosts, filed: wasFiled } = boardRows(items, site);
    expect(rows.length).toBe(3); // a floor: the rows below are not an empty scan
    expect(unattributed).toBe(1);
    expect(otherHosts).toBe(1);
    // the finding id rides on the card; only a closed card carries when it was closed
    expect(rows.map((r) => [r.findingId, r.closedAt])).toEqual([
      ["visual-diff:hero", undefined],
      ["a", "2026-12-20T13:00:00Z"],
      ["b", undefined],
    ]);
    expect(wasFiled).toBe(true);
    expect(rows.map((r) => [r.severity, r.status, r.boardStatus, r.page])).toEqual([
      ["high", "in_progress", "in_progress", "/"],
      ["critical", "done", "done", "/cart"],
      // a lane the reader does not know is open, never closed
      ["medium", "in_review", "post_deploy_validation", "/sobre"],
    ]);
    for (const r of rows) expect(r.from).toBe(BOARD_FROM);
  });

  it("a marked card with no severity line reads `unknown`, never a severity guessed from its title", () => {
    const t = filed(issue({ summary: "high CLS on the home" }), "todo");
    t.description = String(t.description).replace(/^Severidade:.*$/m, "");
    expect(boardRows([t], site).rows[0]?.severity).toBe("unknown");
    // its own priority is read when the body names none
    expect(boardRows([{ ...t, priority: "urgent" }], site).rows[0]?.severity).toBe("critical");
  });

  it("writes rows and the read's record, replacing earlier board rows and keeping other writers' rows", async () => {
    json(join(dir, "queue-sync.json"), {
      cards: {
        "CARD-1": { pr: "12", status: "in_review" },
        board_old: { observed: { id: "board_old", title: "gone", status: "todo", from: BOARD_FROM } },
      },
    });
    const now = () => new Date("2026-12-21T00:00:00Z");
    const { record } = await syncBoardCards(dir, site, { cfg: CFG, call: caller([filed(issue(), "todo"), summary()]), now });
    expect(record).toMatchObject({ ok: true, site: "cand.example", read: 2, matched: 1, filed: true, syncedAt: "2026-12-21T00:00:00.000Z" });
    const f = file();
    expect(Object.keys(f.cards).length).toBe(2);
    expect(f.cards["CARD-1"]).toEqual({ pr: "12", status: "in_review" });
    expect(f.cards.board_old).toBeUndefined(); // deleted from the board, gone from the overlay
    // a migration-side writer keeps the `board` record it does not own
    patchOverlay(dir, { "CARD-1": { status: "done" } });
    expect(file().board).toMatchObject({ ok: true, matched: 1 });
    expect(readBoardSync(dir)?.cards.length).toBe(1);
  });

  it("EMPTY-READ guard: a failed read is recorded as failed and drops the earlier rows, never written as zero cards", async () => {
    await syncBoardCards(dir, site, { cfg: CFG, call: caller([filed(issue(), "todo")]) });
    expect(readBoardSync(dir)?.cards.length).toBe(1);
    const boom: ToolCaller = async () => {
      throw new Error("TASK_BOARD_ITEM_LIST: HTTP 503");
    };
    const { record } = await syncBoardCards(dir, site, { cfg: CFG, call: boom });
    expect(record).toMatchObject({ ok: false, error: expect.stringContaining("503") });
    expect(record.read).toBeUndefined();
    const read = readBoardSync(dir);
    expect(read?.record.ok).toBe(false);
    expect(read?.cards).toEqual([]);
  });

  it("EMPTY-READ guard: a response with no items list is a failed read (listTasks), not an empty board", async () => {
    const { record } = await syncBoardCards(dir, site, { cfg: CFG, call: (async () => ({})) as ToolCaller });
    expect(record.ok).toBe(false);
    expect(record.error).toContain("no items list");
  });

  it("a board that never answers is a failed read within the timeout, not a wait without end", async () => {
    const hang: ToolCaller = () => new Promise(() => {});
    const t0 = Date.now();
    const { record } = await syncBoardCards(dir, site, { cfg: CFG, call: hang, timeoutMs: 50 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(record).toMatchObject({ ok: false, error: expect.stringContaining("did not answer") });
  });

  it("an HTTP error body (a gateway's HTML page) is stored short and without markup", async () => {
    const html = `<html><head><title>502 Bad Gateway</title></head><body>${"<p>upstream gone</p>".repeat(200)}</body></html>`;
    const { record } = await syncBoardCards(dir, site, {
      cfg: CFG,
      call: async () => {
        throw new Error(`TASK_BOARD_ITEM_LIST: HTTP 502 ${html}`);
      },
    });
    expect(record.error?.length).toBeLessThanOrEqual(240);
    expect(record.error).toContain("HTTP 502");
    expect(record.error).not.toContain("<");
    expect(file().board.error).toBe(record.error);
  });

  it("an empty board that was read is a successful sync with zero cards (and nothing filed)", async () => {
    const { record } = await syncBoardCards(dir, site, { cfg: CFG, call: caller([]) });
    expect(record).toMatchObject({ ok: true, read: 0, matched: 0, filed: false });
  });

  describe("command", () => {
    const qa = (over: Record<string, unknown> = {}) =>
      json(join(dir, "qa.json"), {
        version: 1,
        profile: "fresh-to-tanstack",
        prodUrl: "https://prod.example",
        candUrl: CAND,
        pages: ["/"],
        target: 90,
        createdAt: "2026-12-01T00:00:00Z",
        ...over,
      });
    beforeEach(() => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it("exits 0 on a read, 2 with no Studio login (recorded), 2 without qa.json or in a migration dir", async () => {
      qa();
      expect(await qaCardsSyncCommand({ dir }, { cfg: CFG, call: caller([filed(issue(), "todo")]) })).toBe(0);
      expect(await qaCardsSyncCommand({ dir }, { cfg: null })).toBe(2);
      expect(readBoardSync(dir)?.record).toMatchObject({ ok: false, error: "Studio not configured" });
      const bare = join(tmp.path, "bare");
      mkdirSync(bare);
      expect(await qaCardsSyncCommand({ dir: bare }, { cfg: CFG, call: caller([]) })).toBe(2);
      json(join(bare, "migration.json"), { phase: "parity" });
      expect(await qaCardsSyncCommand({ dir: bare }, { cfg: CFG, call: caller([]) })).toBe(2);
    });

    it("is wired as `parity qa cards sync` (exit 2 with no qa.json, before any network)", async () => {
      vi.resetModules();
      const { program } = await import("../../src/cli.ts");
      let code: number | undefined;
      vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
        code = c;
      }) as never);
      program.exitOverride();
      await program.parseAsync(["node", "parity", "qa", "cards", "sync", "--dir", dir, "--timeout", "5"]);
      expect(code).toBe(2);
    });

    it("a qa.json with no candidate attributes no card: a failed read, exit 2", async () => {
      qa({ profile: "fresh-to-tanstack", candUrl: undefined });
      expect(await qaCardsSyncCommand({ dir }, { cfg: CFG, call: caller([filed(issue(), "todo")]) })).toBe(2);
      expect(readBoardSync(dir)?.record.ok).toBe(false);
    });
  });
});

describe("standalone readiness `cards` from the board", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const both = (path: string) =>
    [
      ["prod", "prod.example"],
      ["cand", "cand.example"],
    ].map(([side, host]) => ({ flow: "pages", side, viewport: "desktop", pages: [{ url: `https://${host}${path}`, status: 200 }] }));
  const qa = (over: Record<string, unknown> = {}) =>
    json(join(dir, "qa.json"), {
      version: 1,
      profile: "fresh-to-tanstack",
      prodUrl: "https://prod.example",
      candUrl: CAND,
      site: { kind: "commerce", evidence: "stated by the owner (--site)" },
      pages: ["/", "/cart"],
      target: 90,
      createdAt: "2026-12-01T00:00:00Z",
      ...over,
    });
  /** A paired run report of both pages; `at` is its file's mtime (what freshness compares). */
  const report = (id: string, issues: unknown[] = [], at = new Date("2026-12-20T12:00:00Z")) => {
    const p = join(dir, "parity-output", "runs", id, "report.json");
    json(p, {
      timestamp: id,
      prodUrl: "https://prod.example",
      candUrl: CAND,
      flows: ["pages"],
      viewports: ["desktop"],
      verdict: { status: "pass", score: 95 },
      issues,
      checks: [],
      flowCaptures: [...both("/"), ...both("/cart")],
    });
    utimesSync(p, at, at);
  };
  const AFTER = () => new Date("2026-12-21T00:00:00Z");
  const sync = (items: StudioTask[], now = AFTER, call: ToolCaller = caller(items)) =>
    syncBoardCards(dir, { candHost: "cand.example" }, { cfg: CFG, call, now });
  const cards = () => readiness(dir, { now: new Date("2026-12-22T00:00:00Z") }).items.find((i) => i.id === "cards");

  beforeEach(() => {
    tmp = makeTmpDir("qa-board-readiness-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    qa();
  });
  afterEach(() => tmp.cleanup());

  it("with no sync, the run's findings stay the reading, labeled provisional and pointing at the sync", () => {
    report("2026-12-20T12-00-00");
    const c = cards();
    expect(c).toMatchObject({ status: "pass", label: "Nenhum achado alto/crítico no último run" });
    expect(c?.detail).toContain("leitura provisória");
    expect(c?.detail).toContain("parity qa cards sync");
  });

  it("passes on a fresh read with this site's cards all closed and the run's high findings filed", async () => {
    const hi = issue();
    report("2026-12-20T12-00-00", [hi]);
    // the owner archived it (a decision): the board's state wins over the run's finding
    await sync([filed(hi, "archived"), summary()]);
    const c = cards();
    expect(c).toMatchObject({ status: "pass", label: "Nenhum card alto/crítico aberto no board" });
    expect(c?.detail).toContain("1 card(s) de cand.example");
    expect(c?.detail).toContain("estão no board, arquivados");
    expect(c?.evidence).toContain("queue-sync.json");
  });

  it("fails on an open high card the newest run does not reproduce (what the run-only reading missed)", async () => {
    report("2026-12-20T12-00-00");
    await sync([filed(issue({ id: "s", summary: "checkout to Pix fails on mobile", page: "/cart" }), "todo")]);
    const c = cards();
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("checkout to Pix fails on mobile");
    expect(c?.link).toMatch(/^card:board_/);
  });

  it("FALSE POSITIVE guard: an open critical card of another store, or one a person typed, does not fail this site", async () => {
    report("2026-12-20T12-00-00");
    await sync([
      filed(issue({ severity: "critical", summary: "another store's checkout broken" }), "todo", OTHER),
      typed("Checkout quebrado", "todo", "urgent"),
      summary(),
    ]);
    expect(cards()?.status).toBe("pass");
  });

  it("FALSE POSITIVE guard: a grouped card (page dropped because the defect hit several pages) still files the finding", async () => {
    const hi = issue({ page: "/cart" });
    report("2026-12-20T12-00-00", [hi]);
    await sync([filed({ ...hi, page: undefined }, "archived"), summary()]);
    expect(cards()?.status).toBe("pass");
  });

  it("FALSE POSITIVE guard: a card the card-reviewer rewrote (new summary, so a new fingerprint) still files its finding by id, from the same run", async () => {
    const hi = issue();
    report("2026-12-20T12-00-00", [hi]);
    const rewritten = { ...hi, summary: "Home: hero banner absent on the candidate, the slot renders empty" };
    await sync([filed(rewritten, "archived", CAND, "2026-12-20T13:00:00Z", "2026-12-20T12-00-00")]);
    expect(readBoardSync(dir)?.cards[0]?.runId).toBe("2026-12-20T12-00-00");
    expect(cards()?.status).toBe("pass");
  });

  it("FALSE PASS guard: the same finding id on an OLD archived card of another defect does not answer for a new one", async () => {
    // ids are check + page: `vitals:/::mobile` named an LCP defect archived months ago, and names a
    // different high defect today. The id says "filed", never "decided".
    const old = issue({ id: "vitals:/::mobile", check: "web-vitals", summary: "LCP 4.1s on the home (mobile)" });
    const today = issue({ id: "vitals:/::mobile", check: "web-vitals", summary: "CLS 0.42 on the home: the banner pushes the grid (mobile)" });
    report("2026-12-20T12-00-00", [today]);
    await sync([filed(old, "archived", CAND, "2026-09-01T00:00:00Z", "2026-08-30T10-00-00")]);
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("só casam por id");
    // an open lower-severity card of the old defect does not answer for it either
    await sync([filed({ ...old, severity: "medium" }, "todo", CAND, "2026-09-01T00:00:00Z", "2026-08-30T10-00-00")]);
    expect(cards()?.status).toBe("unknown");
  });

  it("REGRESSION guard: a card marked done BEFORE the run, whose finding the run still reproduces, fails", async () => {
    const hi = issue();
    // run at 2026-12-20T12:00Z (report mtime); the card went done at 10:00, before it
    report("2026-12-20T12-00-00", [hi]);
    await sync([filed(hi, "done", CAND, "2026-12-20T10:00:00Z")]);
    const c = cards();
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("voltaram");
    expect(c?.detail).toContain("hero banner missing");
    // merged says the same as done
    await sync([filed(hi, "merged", CAND, "2026-12-20T10:00:00Z")]);
    expect(cards()?.status).toBe("fail");
  });

  it("UNVERIFIED guard: a card marked done AFTER the run is a fix no run has verified yet (unknown, not a pass)", async () => {
    const hi = issue();
    report("2026-12-20T12-00-00", [hi]);
    await sync([filed(hi, "done", CAND, "2026-12-20T13:00:00Z")]);
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("correção não verificada por um run");
    // a done card with no date on the board cannot be placed before the run either
    const undated = { ...filed(hi, "done"), statusSince: null, updatedAt: undefined };
    await sync([undated]);
    expect(cards()?.status).toBe("unknown");
  });

  it("EMPTY-READ guard: a failed read is unknown with its reason, never 'no open cards' and never the run fallback", async () => {
    report("2026-12-20T12-00-00");
    await sync([], AFTER, async () => {
      throw new Error("TASK_BOARD_ITEM_LIST: HTTP 401");
    });
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("falhou");
    expect(c?.detail).toContain("401");
  });

  it("a read board with no card of this site passes only on a run with no high finding, and says the basis is the run", async () => {
    report("2026-12-20T12-00-00");
    await sync([]);
    expect(readBoardSync(dir)?.record).toMatchObject({ ok: true, read: 0 });
    const c = cards();
    expect(c?.status).toBe("pass");
    expect(c?.detail).toContain("base: o run 2026-12-20T12-00-00");
    expect(c?.detail).toContain("não havia o que arquivar");
    expect(c?.link).toBe("run:2026-12-20T12-00-00");
  });

  it("EMPTY-BOARD guard: a board with no card of this site never passes over a high finding of the run", async () => {
    report("2026-12-20T12-00-00", [issue()]);
    await sync([]);
    expect(cards()?.status).toBe("unknown");
    // another store's card with the same words is not this site's filing
    await sync([filed(issue(), "archived", OTHER)]);
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("não estão no board");
  });

  it("OLD READ guard: a sync older than 48 h is unknown even with no run since", async () => {
    report("2026-12-20T12-00-00");
    await sync([summary()]);
    const late = readiness(dir, { now: new Date("2026-12-24T00:00:01Z") }).items.find((i) => i.id === "cards");
    expect(late?.status).toBe("unknown");
    expect(late?.detail).toContain("leitura do board antiga");
  });

  it("STALE guard: a read older than the newest run of the site is unknown", async () => {
    report("2026-12-20T12-00-00");
    await sync([summary()], () => new Date("2026-12-20T11:00:00Z"));
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("antes do run mais novo");
  });

  it("UNFILED guard: a high finding of the newest run with no card keeps the board from vouching", async () => {
    report("2026-12-20T12-00-00", [issue({ id: "n", summary: "search returns nothing for any term", page: "/cart" })]);
    await sync([filed(issue(), "done"), summary()]);
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("não estão no board");
    expect(c?.detail).toContain("search returns nothing");
    expect(c?.detail).toContain("gate de prova");
  });

  it("an unfiled finding the card-reviewer held names the hold's reason", async () => {
    report("2026-12-20T12-00-00", [issue({ id: "held-1", summary: "search returns nothing for any term", page: "/cart" })]);
    json(join(dir, "parity-output", "runs", "2026-12-20T12-00-00", "card-review.json"), {
      issues: [],
      hold: [{ id: "held-1", reason: "flaky on the staging search index" }],
    });
    await sync([summary()]);
    const c = cards();
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("retido pela revisão de cards: flaky on the staging search index");
  });

  it("a read of another candidate, or an open card of unreadable severity, is unknown", async () => {
    report("2026-12-20T12-00-00");
    await sync([summary()]);
    expect(cards()?.status).toBe("pass");
    qa({ candUrl: "https://cand-2.example" });
    expect(cards()?.detail).toContain("lido para a candidata cand.example");
    expect(cards()?.status).toBe("unknown");
    qa();
    const t = filed(issue({ severity: "medium" }), "todo");
    t.description = String(t.description).replace(/^Severidade:.*$/m, "");
    await sync([t]);
    expect(cards()?.status).toBe("unknown");
    expect(cards()?.detail).toContain("sem severidade legível");
  });

  it("a milestone reads only the board cards on its pages (a card with no page counts)", async () => {
    report("2026-12-20T12-00-00");
    await sync([filed(issue({ id: "s", summary: "cart total wrong", page: "/cart" }), "todo"), summary()]);
    const scoped = readiness(dir, { pages: ["/"], now: new Date("2026-12-22T00:00:00Z") }).items.find((i) => i.id === "cards");
    expect(scoped).toMatchObject({ status: "pass", label: "Nenhum card alto/crítico aberto no board, nas páginas do marco" });
    expect(readiness(dir, { pages: ["/cart"], now: new Date("2026-12-22T00:00:00Z") }).items.find((i) => i.id === "cards")?.status).toBe("fail");
  });
});

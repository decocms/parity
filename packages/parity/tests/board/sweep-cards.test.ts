import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type StudioConfig,
  type StudioTask,
  type ToolCaller,
  uploadToLibrary,
} from "../../src/board/studio.ts";
import {
  CARD_BODY_MAX,
  type SweepRunInfo,
  fileSweepCards,
  filedCardBody,
  issueCardBody,
  issueFingerprint,
  issueCardTitle,
  lintSummary,
  planCards,
  selectIssues,
  summaryCardBody,
  summaryCardTitle,
} from "../../src/board/sweep-cards.ts";
import type { Issue } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const cfg: StudioConfig = { url: "https://studio.example", token: "t" };

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: "sweep:adversarial:plp-page-overflow:/vestidos?page=9999",
    severity: "high",
    category: "functional",
    page: "/vestidos?page=9999",
    check: "sweep-flows",
    summary: "[desktop] PLP ?page=9999: HTTP 500",
    details: "Esperado: página vazia amigável\nObtido: HTTP 500",
    reproduction: "1. Abrir https://shop.example/vestidos?page=9999",
    evidence: [
      {
        kind: "screenshot",
        path: "/out/runs/r1/screenshots/sweep-plp-page-overflow-desktop-cand.png",
      },
    ],
    ...over,
  };
}

const run: SweepRunInfo = {
  runId: "2026-10-16T06-00-00-000Z",
  url: "https://shop.example/",
  timestamp: "2026-10-16T06:00:00.000Z",
  totals: { pages: 40, issues: 3, critical: 0, high: 1, medium: 1, low: 1 },
  crawl: { visited: 40, discovered: 900, skippedByCap: 860 },
  unverified: ["checkout/select-payment"],
  trend: null,
};

function task(title: string, status = "triage", keySeq = 7): StudioTask {
  return { id: `board_${keySeq}`, keySeq, title, status };
}

function recorder(items: StudioTask[] = [], automations: string[] = []) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const call: ToolCaller = async <T>(_c: StudioConfig, name: string, args: unknown) => {
    calls.push({ name, args: args as Record<string, unknown> });
    if (name === "TASK_BOARD_ITEM_LIST") return { items, repos: [], columns: [] } as T;
    if (name === "AUTOMATION_LIST")
      return {
        automations: automations.map((column_key) => ({
          active: true,
          board_triggers: [{ type: "board_column_transition", column_key }],
        })),
      } as T;
    if (name === "TASK_BOARD_ITEM_CREATE")
      return {
        item: {
          id: `board_new_${calls.length}`,
          keySeq: 100 + calls.length,
          title: (args as { title: string }).title,
          status: "triage",
        },
      } as T;
    return {} as T;
  };
  return { calls, call };
}

describe("card text", () => {
  it("title carries the page and the check, without the viewport tag, and stays short", () => {
    const t = issueCardTitle(issue());
    expect(t).toBe("[QA] [/vestidos?page=9999] sweep-flows: PLP ?page=9999: HTTP 500");
    expect(t.length).toBeLessThanOrEqual(140);
    expect(issueCardTitle(issue({ page: undefined }))).toBe(
      "[QA] sweep-flows: PLP ?page=9999: HTTP 500",
    );
  });

  it("body has severity, absolute page URL, reproduction, evidence and the run id, and respects the cap", () => {
    const b = issueCardBody(issue(), run);
    expect(b).toContain("Severidade: high");
    expect(b).toContain("Página: https://shop.example/vestidos?page=9999");
    expect(b).toContain("## Como reproduzir");
    expect(b).toContain("sweep-plp-page-overflow-desktop-cand.png");
    expect(b).toContain(run.runId);
    const long = issueCardBody(issue({ details: "x".repeat(3000) }), run);
    expect(long.length).toBeLessThanOrEqual(CARD_BODY_MAX);
    expect(long).toContain("cortado");
    // The verification step is what the board's agent acts on; a long details block must not push it out.
    expect(b).toContain("## Como verificar");
    expect(long).toContain("## Como verificar");
  });

  it("evidence paths become links when an artifacts URL is given; recurring is called out", () => {
    const b = issueCardBody(issue({ recurring: true }), {
      ...run,
      artifactsUrl: "https://cdn.example/r1/",
    });
    expect(b).toContain(
      "https://cdn.example/r1/screenshots/sweep-plp-page-overflow-desktop-cand.png",
    );
    expect(b).toContain("RECORRENTE");
  });

  it("summary card is one per host-month and lists coverage gaps", () => {
    expect(summaryCardTitle(run)).toBe("[QA] Sweep shop.example 2026-10");
    const b = summaryCardBody(run, [{ title: "[QA] x", ref: "#9", severity: "high" }], 2);
    expect(b).toContain("40 página(s) visitada(s) de 900");
    expect(b).toContain("#9 [high] x");
    expect(b).toContain("checkout/select-payment");
    expect(b).toContain("2 achado(s) abaixo do limiar");
    expect(b).toContain("Primeiro sweep");
  });
});

describe("selectIssues / planCards", () => {
  it("filters by severity and drops inconclusive/accepted — those are not bugs to file", () => {
    // Distinct summaries: identical ones would (correctly) collapse into one card.
    const list = [
      issue({ id: "a", severity: "low", summary: "a" }),
      issue({ id: "b", severity: "medium", summary: "b" }),
      issue({ id: "c", severity: "critical", inconclusive: true, summary: "c" }),
      issue({ id: "d", severity: "high", accepted: { note: "known" }, summary: "d" }),
      issue({ id: "e", severity: "critical", summary: "e" }),
    ];
    expect(selectIssues(list).map((i) => i.id)).toEqual(["e", "b"]);
    expect(selectIssues(list, "low").map((i) => i.id)).toEqual(["e", "b", "a"]);
  });

  it("creates new, updates open, and files a regression when the old card is closed", () => {
    const open = issue({ summary: "[desktop] still open", page: "/a" });
    const closed = issue({ summary: "[desktop] was fixed", page: "/b" });
    const fresh = issue({ summary: "[desktop] brand new", page: "/c" });
    const board = [
      task(issueCardTitle(open), "in_progress", 1),
      task(issueCardTitle(closed), "done", 2),
    ];
    const plan = planCards([open, closed, fresh], board, run);
    expect(plan.map((p) => p.action)).toEqual(["update", "regression", "create"]);
    expect(plan[1]!.title).toContain("(regressão 2026-10)");
  });
});

describe("planCards: decisions and identity across sweeps", () => {
  const withBody = (t: StudioTask, i: Issue, r = run): StudioTask => ({
    ...t,
    description: filedCardBody(i, r),
  });

  it("an ARCHIVED card is a decision: skipped with a reason, never re-filed as a regression", () => {
    const i = issue({ summary: "[desktop] menu-links: categoria vazia", page: "/especialidades" });
    const plan = planCards([i], [task(issueCardTitle(i), "archived", 3)], run);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ action: "skip" });
    expect(plan[0]!.reason).toMatch(/archived/);
  });

  it("FALSE POSITIVE: done/merged is still a regression (fixed, then it came back)", () => {
    const i = issue({ summary: "[desktop] was fixed", page: "/b" });
    for (const status of ["done", "merged"]) {
      expect(planCards([i], [task(issueCardTitle(i), status, 3)], run)[0]!.action).toBe(
        "regression",
      );
    }
  });

  it("a card whose title moved (CLS value changed) is UPDATED by fingerprint, not duplicated", () => {
    const before = issue({ check: "cls", summary: "[mobile] CLS 0.31 em /sobre", page: "/sobre" });
    const now = issue({ check: "cls", summary: "[mobile] CLS 0.28 em /sobre", page: "/sobre" });
    expect(issueCardTitle(before)).not.toBe(issueCardTitle(now)); // the premise
    const board = [withBody(task(issueCardTitle(before), "todo", 4), before)];
    const plan = planCards([now], board, run);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ action: "update" });
    expect(plan[0]!.existing!.id).toBe("board_4");
  });

  it("an archived card is also found by fingerprint after its title moved", () => {
    const before = issue({ check: "cls", summary: "[mobile] CLS 0.31 em /sobre", page: "/sobre" });
    const now = issue({ check: "cls", summary: "[mobile] CLS 0.28 em /sobre", page: "/sobre" });
    const board = [withBody(task(issueCardTitle(before), "archived", 4), before)];
    expect(planCards([now], board, run)[0]!.action).toBe("skip");
  });

  it("a same-titled card of ANOTHER host is not our earlier card (no cross-site regression)", () => {
    const i = issue({ summary: "[desktop] canonical ausente", page: "/" });
    const other = { ...run, url: "https://other.example/" };
    const board = [withBody(task(issueCardTitle(i), "done", 9), i, other)];
    const plan = planCards([i], board, run);
    expect(plan[0]!.action).toBe("create");
  });

  it("legacy cards without a marker still match by title", () => {
    const i = issue({ summary: "[desktop] still open", page: "/a" });
    expect(planCards([i], [task(issueCardTitle(i), "todo", 1)], run)[0]!.action).toBe("update");
  });

  it("fingerprint ignores measurements and viewport but not host or page", () => {
    const a = issue({ summary: "[mobile] LCP 4.2 s", page: "/a" });
    const b = issue({ summary: "[desktop] LCP 3.9 s", page: "/a" });
    expect(issueFingerprint(a, "x.test")).toBe(issueFingerprint(b, "x.test"));
    expect(issueFingerprint(a, "y.test")).not.toBe(issueFingerprint(a, "x.test"));
    expect(issueFingerprint({ ...a, page: "/b" }, "x.test")).not.toBe(issueFingerprint(a, "x.test"));
  });
});

describe("dedup across finding sources (rootCause)", () => {
  // The hunter and the measurement see one dead sort button through different checks and words.
  const hunt = issue({
    id: "hunt:plp:sort:price-asc:no-change:desktop",
    check: "price-asc",
    page: "/plp",
    summary: "Ordenação: menor preço não reordena",
    rootCause: "plp|sort|price-asc|no-change|desktop",
  });
  const measured = issue({
    id: "triage:functional:/plp:sortby",
    check: "SortBy",
    page: "/plp",
    summary: "SortBy: ordem igual antes e depois do clique",
    rootCause: "plp|sort|price-asc|no-change|desktop",
  });

  it("two sources naming one rootCause are one card, and one board fingerprint", () => {
    expect(selectIssues([hunt, measured], "low")).toHaveLength(1);
    expect(issueFingerprint(hunt, "x.test")).toBe(issueFingerprint(measured, "x.test"));
    // a card filed from the hunt is updated, not duplicated, when the triager files its twin
    const filed = task(issueCardTitle(hunt), "todo", 3);
    filed.description = `<!-- parity-sweep fp=${issueFingerprint(hunt, "shop.example")} host=shop.example -->`;
    expect(planCards([measured], [filed], run)[0]!.action).toBe("update");
  });

  it("false positive: different checks without a rootCause, or with different ones, stay apart", () => {
    const bare = (x: Issue) => ({ ...x, rootCause: undefined });
    expect(selectIssues([bare(hunt), bare(measured)], "low")).toHaveLength(2);
    const other = { ...measured, rootCause: "plp|sort|price-asc|no-change|mobile" };
    expect(selectIssues([hunt, other], "low")).toHaveLength(2);
    expect(issueFingerprint(hunt, "x.test")).not.toBe(issueFingerprint(other, "x.test"));
  });
});

describe("fileSweepCards", () => {
  it("dry run touches nothing on the board but still reports the plan", async () => {
    const r = recorder();
    const res = await fileSweepCards([issue()], run, cfg, { dryRun: true, call: r.call });
    expect(res.created).toBe(1);
    expect(r.calls.map((c) => c.name)).toEqual(["TASK_BOARD_ITEM_LIST", "AUTOMATION_LIST"]);
  });

  it("files cards in triage, comments on recurring open cards, and upserts the summary card", async () => {
    const open = issue({ summary: "[desktop] still open", page: "/a" });
    const r = recorder([task(issueCardTitle(open), "todo", 5)]);
    const res = await fileSweepCards([open, issue()], run, cfg, {
      call: r.call,
      repo: "acme/shop",
    });
    expect(res.updated).toBe(1);
    expect(res.created).toBe(1);
    const creates = r.calls.filter((c) => c.name === "TASK_BOARD_ITEM_CREATE");
    expect(creates).toHaveLength(2); // the finding + the summary
    for (const c of creates) {
      expect(c.args.status).toBe("triage");
      expect(c.args.repo).toBe("acme/shop");
    }
    const comment = r.calls.find((c) => c.name === "TASK_BOARD_COMMENT_CREATE");
    expect(String(comment?.args.body)).toMatch(/^\[parity\] ainda reproduz no sweep 2026-10/);
    expect(res.summaryRef).toBeDefined();
  });

  it("refuses to file into an automated triage column unless told to", async () => {
    const r = recorder([], ["triage"]);
    await expect(fileSweepCards([issue()], run, cfg, { call: r.call })).rejects.toThrow(
      /automation/,
    );
    const ok = await fileSweepCards([issue()], run, cfg, {
      call: r.call,
      allowAutomation: true,
      dryRun: true,
    });
    expect(ok.created).toBe(1);
  });

  it("only an active column-transition trigger counts as automation — not a paused one, not a PR trigger", async () => {
    const call: ToolCaller = async <T>(_c: StudioConfig, name: string) => {
      if (name === "TASK_BOARD_ITEM_LIST") return { items: [], repos: [], columns: [] } as T;
      if (name === "AUTOMATION_LIST")
        return {
          automations: [
            {
              active: false,
              board_triggers: [{ type: "board_column_transition", column_key: "triage" }],
            },
            { active: true, board_triggers: [{ type: "board_pr_ready", column_key: "triage" }] },
          ],
        } as T;
      return {} as T;
    };
    const res = await fileSweepCards([issue()], run, cfg, { call, dryRun: true });
    expect(res.created).toBe(1);
  });

  it("scopes cards and the automation lookup to the Studio project when one is configured", async () => {
    const r = recorder();
    await fileSweepCards([issue()], run, { ...cfg, project: "vir_abc" }, { call: r.call });
    const creates = r.calls.filter((c) => c.name === "TASK_BOARD_ITEM_CREATE");
    expect(creates.length).toBeGreaterThan(0);
    for (const c of creates) expect(c.args.virtualMcpId).toBe("vir_abc");
    expect(r.calls.find((c) => c.name === "AUTOMATION_LIST")?.args).toEqual({
      virtual_mcp_id: "vir_abc",
    });
  });
});

describe("selectIssues dedup", () => {
  it("collapses the same defect seen on several captures/viewports into one card", () => {
    const base = issue({
      check: "audit-console",
      page: "/::desktop",
      summary: "[desktop] [hydration] Minified React error #418 (×3)",
    });
    const list = [
      base,
      issue({
        ...base,
        id: "dup-1",
        page: "/::mobile",
        summary: "[mobile] [hydration] Minified React error #418",
      }),
      issue({ ...base, id: "dup-2", page: "/::desktop" }),
      issue({ ...base, id: "other", page: "/vestidos::desktop" }),
    ];
    const picked = selectIssues(list.slice(0, 3), "low");
    expect(picked.map((i) => i.page)).toEqual(["/::desktop"]);
    expect(issueCardTitle(picked[0]!)).toBe(
      "[QA] [/] audit-console: [hydration] Minified React error #418",
    );
    expect(issueCardBody(picked[0]!, run)).toContain("Página: https://shop.example/");
  });

  it("collapses the same defect across pages into one card that lists them, with a page-free title", () => {
    const at = (page: string, mb: string) =>
      issue({
        id: page,
        check: "audit-network",
        page: `${page}::desktop`,
        summary: `[desktop] Page peso ${mb}MB total — acima de 5MB`,
      });
    const picked = selectIssues([at("/", "18.9"), at("/men", "17.1"), at("/women", "16.7")], "low");
    expect(picked).toHaveLength(1);
    expect(picked[0]!.page).toBeUndefined();
    expect(issueCardTitle(picked[0]!)).toBe(
      "[QA] audit-network: Page peso 18.9MB total — acima de 5MB",
    );
    const body = issueCardBody(picked[0]!, run);
    expect(body).toContain("Páginas afetadas (3):");
    for (const p of ["- /", "- /men", "- /women"]) expect(body).toContain(p);
  });

  it("reads the page from every spelling a check uses, so titles name a path and they dedup", () => {
    const spell = (id: string, page: string) =>
      issue({
        id,
        check: "picture-missing-dims",
        page,
        summary: "[desktop] 4 <Picture><img/> sem width/height",
      });
    const picked = selectIssues(
      [
        spell("a", "desktop:https://shop.example/men"),
        spell("b", "mobile:https://shop.example/men"),
        spell("c", "/men::desktop"),
      ],
      "low",
    );
    expect(picked).toHaveLength(1);
    expect(issueCardTitle(picked[0]!)).toBe(
      "[QA] [/men] picture-missing-dims: 4 <Picture><img/> sem width/height",
    );
    expect(
      issueCardTitle(issue({ page: "https://shop.example/products/onsen-robe-48014290813105" })),
    ).toContain("[/products/onsen-robe-48014290813105]");
  });

  it("keeps different defects apart even when only a number differs", () => {
    const picked = selectIssues(
      [
        issue({
          id: "a",
          check: "audit-console",
          page: "/::desktop",
          summary: "[desktop] Minified React error #418",
        }),
        issue({
          id: "b",
          check: "audit-console",
          page: "/men::desktop",
          summary: "[desktop] Minified React error #423",
        }),
      ],
      "low",
    );
    expect(picked).toHaveLength(2);
  });

  it("lists a flow video as evidence", () => {
    const b = issueCardBody(
      issue({
        evidence: [{ kind: "video", path: "/out/runs/r1/videos/adversarial-desktop-1.webm" }],
      }),
      { ...run, artifactsUrl: "https://cdn.example/r1" },
    );
    expect(b).toContain("vídeo: https://cdn.example/r1/videos/adversarial-desktop-1.webm");
  });
});

describe("evidence on the board", () => {
  it("uploads each screenshot once and the card shows it inline instead of a local path", async () => {
    const tmp = makeTmpDir();
    try {
      const shots = join(tmp.path, "runs", "r1", "screenshots");
      mkdirSync(shots, { recursive: true });
      const shot = join(shots, "pdp-desktop.png");
      writeFileSync(shot, "png");
      const missing = join(shots, "gone.png");
      const uploads: string[] = [];
      const r = recorder();
      await fileSweepCards(
        [
          issue({
            evidence: [
              { kind: "screenshot", path: shot },
              { kind: "screenshot", path: missing },
            ],
          }),
          issue({
            id: "b",
            check: "other",
            summary: "[desktop] other",
            evidence: [{ kind: "screenshot", path: shot }],
          }),
        ],
        run,
        cfg,
        {
          call: r.call,
          upload: async (_local, lib) => {
            uploads.push(lib);
            return `https://studio.example/api/acme/fs/org/read?path=${encodeURIComponent(lib)}`;
          },
        },
      );
      expect(uploads).toEqual([
        `parity-sweep/shop.example/${run.runId}/screenshots/pdp-desktop.png`,
      ]);
      const body = r.calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE")!.args
        .description as string;
      expect(body).toContain("![screenshot](https://studio.example/api/acme/fs/org/read?path=");
      expect(body).not.toContain(shot);
      expect(body).toContain(missing); // not uploaded → the path stays, as before
    } finally {
      tmp.cleanup();
    }
  });

  it("dry run uploads nothing", async () => {
    let n = 0;
    await fileSweepCards(
      [issue({ evidence: [{ kind: "screenshot", path: "/x.png" }] })],
      run,
      cfg,
      {
        call: recorder().call,
        dryRun: true,
        upload: async () => {
          n++;
          return null;
        },
      },
    );
    expect(n).toBe(0);
  });

  it("uploadToLibrary reads the org from the endpoint, and gives up without one", async () => {
    const tmp = makeTmpDir();
    try {
      const f = join(tmp.path, "a.png");
      writeFileSync(f, "png");
      const call: ToolCaller = async <T>() => ({ url: "https://studio.example/upload/tok" }) as T;
      const put = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
      const org = { url: "https://studio.example/api/acme/mcp/self", token: "t" };
      expect(await uploadToLibrary(org, f, "parity-sweep/h/r/a.png", call, put)).toBe(
        "https://studio.example/api/acme/fs/org/read?path=parity-sweep%2Fh%2Fr%2Fa.png",
      );
      const bare = { url: "https://studio.example/mcp/self", token: "t" };
      expect(await uploadToLibrary(bare, f, "x.png", call, put)).toBeNull();
      const failing = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
      expect(await uploadToLibrary(org, f, "x.png", call, failing)).toBeNull();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("regression spec on the card", () => {
  it("carries the whole test outside the body cap, with where to commit it", async () => {
    const tmp = makeTmpDir();
    try {
      const spec = join(tmp.path, "variant-image.spec.ts");
      const src = `import { test, expect } from "@playwright/test";\ntest("lilac shows lilac", async ({ page }) => {\n  ${"// step\n  ".repeat(60)}await expect(page.getByRole("img").first()).toHaveAttribute("src", /lila/);\n});\n`;
      writeFileSync(spec, src);
      const r = recorder();
      await fileSweepCards(
        [issue({ details: "x".repeat(3000), evidence: [{ kind: "spec", path: spec }] })],
        run,
        cfg,
        { call: r.call, upload: async () => null },
      );
      const body = r.calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE")!.args
        .description as string;
      expect(body).toContain("## Teste de regressão");
      expect(body).toContain("tests/qa/variant-image.spec.ts");
      expect(body).toContain('toHaveAttribute("src", /lila/)'); // the end of the test survived
      expect(body).toContain("cortado"); // the details were still capped
    } finally {
      tmp.cleanup();
    }
  });
});

describe("card-reviewer hooks", () => {
  it("holding one id drops its whole card — siblings on other pages/viewports do not rebuild it", () => {
    const at = (id: string, page: string) =>
      issue({ id, check: "audit-seo", page, summary: "[desktop] <link rel=canonical> ausente" });
    const all = [at("a", "/::desktop"), at("b", "/men::mobile"), at("c", "/women::desktop")];
    expect(selectIssues(all, "low")).toHaveLength(1);
    expect(selectIssues(all, "low", new Set(["b"]))).toEqual([]);
  });

  it("expected and verify written by the reviewer replace the generic sections", () => {
    const b = issueCardBody(
      issue({
        expected: '200 com {"productIDs":[]}',
        verify:
          "curl -s -o /dev/null -w '%{http_code}' -X POST <base>/deco/invoke/site/loaders/wishlist → 200",
      }),
      run,
    );
    expect(b).toContain("## Esperado\n200 com");
    expect(b).toContain("## Como verificar\ncurl -s");
    expect(b).not.toContain("Com o build de produção (local");
  });
});

describe("pipeline fixes from the second card review", () => {
  it("the dry run renders the Library URLs the filing would embed, without uploading", async () => {
    const tmp = makeTmpDir();
    try {
      const shots = join(tmp.path, "screenshots");
      mkdirSync(shots, { recursive: true });
      const shot = join(shots, "a.png");
      writeFileSync(shot, "png");
      let uploads = 0;
      const r = await fileSweepCards(
        [issue({ evidence: [{ kind: "screenshot", path: shot }] })],
        run,
        { url: "https://studio.example/api/acme/mcp/self", token: "t" },
        {
          call: recorder().call,
          dryRun: true,
          upload: async () => {
            uploads++;
            return null;
          },
        },
      );
      expect(uploads).toBe(0);
      expect(r.entries[0]?.body).toContain(
        "![screenshot](https://studio.example/api/acme/fs/org/read?path=parity-sweep",
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("picture-missing-dims on desktop and mobile is one card", () => {
    const dims = (vp: string) =>
      issue({
        id: vp,
        check: "picture-missing-dims",
        page: `${vp}:https://shop.example/`,
        summary: `4 <Picture><img/> sem width/height em ${vp}:https://shop.example/`,
      });
    expect(selectIssues([dims("desktop"), dims("mobile")], "low")).toHaveLength(1);
  });
});

describe("qa file (non-sweep findings)", () => {
  it("summary: false files the cards and no 'Sweep <host> <month>' card", async () => {
    const r = recorder();
    await fileSweepCards([issue()], run, cfg, { call: r.call, summary: false });
    const titles = r.calls
      .filter((c) => c.name === "TASK_BOARD_ITEM_CREATE")
      .map((c) => c.args.title as string);
    expect(titles).toHaveLength(1);
    expect(titles[0]).not.toMatch(/^\[QA\] Sweep /);
  });
});

describe("body cap protects what the board's agent acts on", () => {
  it("long details, hint and repro shrink; Esperado, Evidência and Como verificar survive whole", () => {
    const b = issueCardBody(
      issue({
        details: "d".repeat(2000),
        suggestedFix: "h".repeat(900),
        reproduction: "1. r".repeat(300),
        expected: "Trocar a variante não remonta o header.",
        verify: "parity rerender --url <base>/p --text Adult --json → flashes: []",
      }),
      run,
    );
    expect(b).toContain("## Esperado\nTrocar a variante não remonta o header.");
    expect(b).toContain(
      "## Como verificar\nparity rerender --url <base>/p --text Adult --json → flashes: []",
    );
    expect(b).toContain("## Evidência");
    expect(b).toContain("cortado");
    expect(b.length).toBeLessThanOrEqual(CARD_BODY_MAX);
    expect(b).not.toContain("report.html"); // no report for this run: no dead link
  });
});

describe("lintSummary", () => {
  const w = (check: string, summary: string) => lintSummary(issue({ check, summary }));
  it.each([
    ["Header", "header spacing"],
    ["ProductShelf", "shelf null products"],
    ["login", "login proxy"],
    ["lcp", "LCP home"],
    ["fixed-style-parity", "fixed-style-parity"],
    ["ProductShelf", "ProductShelf"],
    ["x", "spacing"],
    ["x", `Header: ${"a very long description ".repeat(5)}`],
  ])("flags %s / %s", (check, summary) => {
    expect(w(check, summary).length).toBeGreaterThan(0);
  });
  it.each([
    "Header: 24 px more space above the menu (desktop, every page)",
    "Product shelf breaks when a product comes back empty",
    "Login impossible: /login does not open VTEX ID",
    "Home slow: LCP 4.1 s vs 2.3 s on prod (mobile)",
    "Store locator: list of stores is empty",
    "Mobile menu: CONTATO row misaligned",
    "[mobile] Home slow: LCP 4.1 s vs 2.3 s on prod (×3)",
  ])("passes %s", (summary) => {
    expect(w("Header", summary)).toEqual([]);
  });
  it("warns in the plan without touching the title", () => {
    const bad = issue({ check: "Header", summary: "header spacing" });
    const [e] = planCards([bad], [], run);
    expect(e?.warnings?.length).toBe(1);
    expect(e?.title).toBe(issueCardTitle(bad));
  });
});

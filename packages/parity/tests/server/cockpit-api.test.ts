import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CockpitContext, cockpitApi, listBenchResults } from "../../src/server/cockpit-api.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PLAN = {
  url: "https://shop.example",
  timestamp: "2026-01-01T00:00:00.000Z",
  source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [{ path: "/", kind: "home", status: "pending", components: ["Hero"] }],
  components: [
    {
      name: "Hero",
      role: "hero",
      scope: "page",
      origin: "live-only",
      status: "pending",
      file: null,
      selector: ".hero",
      reference: null,
      verified: null,
    },
  ],
};

const bench = (over: Record<string, unknown> = {}) => ({
  component: "Header",
  viewport: "desktop",
  clean: false,
  geometry: { deltas: [{ key: "header", prop: "rect.height", prod: "72px", cand: "64px", deltaPx: -8 }] },
  motion: { findings: [] },
  ...over,
});

describe("cockpitApi", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let ctx: CockpitContext;
  const call = (path: string, qs = "") =>
    cockpitApi(path, new URLSearchParams(qs), ctx);

  beforeEach(() => {
    tmp = makeTmpDir("parity-cockpit-");
    mkdirSync(join(tmp.path, "bench"), { recursive: true });
    ctx = {
      planDir: tmp.path,
      output: join(tmp.path, "out"),
      benchDir: join(tmp.path, "bench"),
    };
  });
  afterEach(() => tmp.cleanup());

  it("returns null for a path that is not an API route, so the server can fall through", () => {
    expect(call("/")).toBeNull();
    expect(call("/proxy")).toBeNull();
    expect(call("/api/nope")).toBeNull();
  });

  // An empty board and an absent plan look identical from the client, and the
  // second one has a different thing to say — so the server states it rather
  // than letting the page infer it.
  it("tells the client whether a plan exists at all", () => {
    expect((call("/api/context")?.body as { hasPlan: boolean }).hasPlan).toBe(false);
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(PLAN));
    expect((call("/api/context")?.body as { hasPlan: boolean }).hasPlan).toBe(true);
  });

  it("explains a missing plan with what to run", () => {
    const r = call("/api/plan");
    expect(r?.status).toBe(404);
    expect(JSON.stringify(r?.body)).toContain("parity migrate");
  });

  it("serves plan status with the reuse and touch numbers", () => {
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(PLAN));
    const body = call("/api/plan")?.body as Record<string, unknown>;
    expect(body.target).toBe("faststore-v4");
    expect(body.provenance).toEqual({ library: 0, built: 0, unrecorded: 1 });
    expect(body.touches).toBe(0);
  });

  it("serves the board and the page worksheet", () => {
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(PLAN));
    expect(call("/api/board")?.status).toBe(200);
    expect(call("/api/page", "path=/")?.status).toBe(200);
    expect(call("/api/page", "path=/nope")?.status).toBe(404);
    expect(call("/api/page")?.status).toBe(400);
  });

  it("says there is no migration.json rather than inventing state", () => {
    expect(call("/api/state")?.status).toBe(404);
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ phase: "triage" }));
    expect(call("/api/state")?.body).toEqual({ phase: "triage" });
  });

  it("treats a corrupt migration.json as absent rather than throwing", () => {
    writeFileSync(join(tmp.path, "migration.json"), "{ not json");
    expect(call("/api/state")?.status).toBe(404);
  });

  it("returns an empty run list and a 404 for the latest run when there are none", () => {
    expect(call("/api/runs")?.body).toEqual([]);
    expect(call("/api/run")?.status).toBe(404);
  });

  // The query decides WHICH bench result, never which directory. A traversal
  // string on a loopback server is still a file read, and the server is pointed
  // at a client's repo.
  it("refuses a bench file name that is not a bench file name", () => {
    for (const file of [
      "../../../etc/passwd",
      "..%2Fescape.json",
      "sub/bench-a.json",
      "bench-a.json.txt",
      "notbench.json",
      "bench-a.json\\..\\x",
    ]) {
      const r = call("/api/bench/result", `file=${file}`);
      expect(r?.status, file).toBe(400);
    }
    expect(call("/api/bench/result")?.status).toBe(400);
  });

  it("serves a bench result by name", () => {
    writeFileSync(join(tmp.path, "bench", "bench-header-desktop.json"), JSON.stringify(bench()));
    const r = call("/api/bench/result", "file=bench-header-desktop.json");
    expect(r?.status).toBe(200);
    expect((r?.body as { component: string }).component).toBe("Header");
    expect(call("/api/bench/result", "file=bench-gone-desktop.json")?.status).toBe(404);
  });
});

describe("listBenchResults", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const write = (name: string, body: unknown) =>
    writeFileSync(join(tmp.path, name), JSON.stringify(body));

  beforeEach(() => {
    tmp = makeTmpDir("parity-bench-list-");
  });
  afterEach(() => tmp.cleanup());

  it("returns nothing for a directory that does not exist", () => {
    expect(listBenchResults(join(tmp.path, "nope"))).toEqual([]);
  });

  it("summarises delta and motion counts", () => {
    write("bench-header-desktop.json", bench({ motion: { findings: [{}, {}] } }));
    const [row] = listBenchResults(tmp.path);
    expect(row).toMatchObject({ component: "Header", viewport: "desktop", deltas: 1, motionFindings: 2 });
  });

  // A clean component is not what anyone opened the cockpit for.
  it("sorts dirty before clean, then by delta count", () => {
    write("bench-a-desktop.json", bench({ component: "A", clean: true, geometry: { deltas: [] } }));
    write("bench-b-desktop.json", bench({ component: "B" }));
    write("bench-c-desktop.json", {
      ...bench({ component: "C" }),
      geometry: { deltas: [{}, {}, {}] },
    });
    expect(listBenchResults(tmp.path).map((r) => r.component)).toEqual(["C", "B", "A"]);
  });

  it("skips unreadable and unrelated files instead of failing the list", () => {
    write("bench-ok-desktop.json", bench());
    writeFileSync(join(tmp.path, "bench-broken-desktop.json"), "{ not json");
    writeFileSync(join(tmp.path, "notes.txt"), "hello");
    write("bench-nameless-desktop.json", { viewport: "desktop" });
    expect(listBenchResults(tmp.path).map((r) => r.component)).toEqual(["Header"]);
  });
});

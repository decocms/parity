import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BROWSER_ONLY,
  bridgeSource,
  httpSource,
  routeToTool,
  useSource,
} from "../../../cockpit/src/lib/api.ts";
import { loadOlderChat } from "../../../cockpit/src/lib/hub.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { initChecklist } from "../../src/qa/checklist.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The machine is measured on every request: its load may change between the route's answer and the tool's.
vi.mock("../../src/commands/capacity.ts", async (original) => {
  const real = await original<typeof import("../../src/commands/capacity.ts")>();
  let once: ReturnType<typeof real.measure> | undefined;
  return { ...real, measure: (dir: string) => (once ??= real.measure(dir)) };
});

const SERVER = join(import.meta.dirname, "..", "..", "src", "server");

/** Every `/api/…` path the server's code names, in a string or in a regex. Comments do not count. */
function routesIn(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "")
    .replaceAll("\\/", "/");
  return [...code.matchAll(/\/api\/[\w-]+(?:\/[\w-]+)*\/?/g)].map((m) => m[0]);
}
const files = readdirSync(SERVER).filter((f) => f.endsWith(".ts"));
const serverRoutes = [
  ...new Set(files.flatMap((f) => routesIn(readFileSync(join(SERVER, f), "utf8")))),
].sort();

/** They take a POST (or PUT) and nothing else; the GET test below holds this list to that. */
const WRITES = [
  "/api/budget",
  "/api/capabilities/preview",
  "/api/chat/bot",
  "/api/chat/say",
  "/api/claude-accounts/",
  "/api/component-shot",
  "/api/contract/confirm",
  "/api/coverage/waive",
  "/api/inventory/app",
  "/api/live/",
  "/api/live/start",
  "/api/live/stop",
  "/api/loop/page",
  "/api/loop/run/pause",
  "/api/loop/run/start",
  "/api/plan/component/selector",
  "/api/plan/openings",
  "/api/plan/page",
  "/api/plan/redo",
  "/api/plan/redo/preview",
  "/api/qa/checklist/record",
  "/api/reindex",
  "/api/routes/preview",
  "/api/shot",
  "/api/tool/",
  "/api/tool/CARDS",
  // A joined worker's own doors (join, poll, renew, deliver, leave), behind its machine credential.
  "/api/worker/",
  "/api/workers/remove",
];
/** Not routes: a prefix the server hands to a function that names each route in full, and deco Studio's own API. */
const GROUPS = ["/api/design/", "/api/_me/organizations"];

const concrete = (r: string) => (r.endsWith("/") ? `${r}x` : r);
const isWrite = (r: string) => WRITES.includes(r) || GROUPS.includes(r);
const browserOnly = (r: string) =>
  r in BROWSER_ONLY || Object.keys(BROWSER_ONLY).some((k) => k.endsWith("/") && r.startsWith(k));
const unlisted = (routes: string[]) =>
  routes.filter((r) => !isWrite(r) && !routeToTool(concrete(r)) && !browserOnly(r));

describe("every read route has a tool or a reason", () => {
  const reads = serverRoutes.filter((r) => !isWrite(r));

  it("counts the routes, then finds each in the map or on the browser-only list", () => {
    expect(files.length).toBeGreaterThanOrEqual(15);
    expect(reads.length).toBeGreaterThanOrEqual(45);
    expect(reads.filter((r) => routeToTool(concrete(r))).length).toBeGreaterThanOrEqual(19);
    expect(unlisted(serverRoutes)).toEqual([]);
  });

  it("goes red on a route nobody listed, however the server spells it", () => {
    for (const added of [
      'if (path === "/api/brand-new" && req.method === "GET") return x;',
      '      case "/api/sessions/brand-new":',
      "const r = /^(?:\\/m\\/[^/]+)?\\/api\\/brand-new$/.exec(path);",
      'if (path.startsWith("/api/design/brand-new")) return x;',
    ]) {
      const found = routesIn(added);
      expect(found, added).toHaveLength(1);
      expect(unlisted([...serverRoutes, ...found]), added).toEqual(found);
    }
    expect(routesIn("// GET /api/only-a-comment\n/* /api/another */")).toEqual([]);
  });

  it("lists nothing twice, nothing the server does not have, and nothing without a reason", () => {
    const keys = Object.keys(BROWSER_ONLY);
    expect(keys.length).toBeGreaterThanOrEqual(20);
    for (const k of keys) {
      expect(serverRoutes, k).toContain(k);
      expect(routeToTool(concrete(k)), k).toBeNull();
      expect(BROWSER_ONLY[k]?.length, k).toBeGreaterThan(15);
    }
    for (const w of [...WRITES, ...GROUPS]) expect(serverRoutes, w).toContain(w);
  });
});

describe("the tool answers what the route answers", () => {
  const NOW = new Date("2026-03-01T12:00:00Z");
  const at = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
  const tmp = makeTmpDir("hub-reads-");
  const dir = join(tmp.path, ".parity");
  const output = join(dir, "parity-output");
  let hub: Awaited<ReturnType<typeof startHub>>;
  const write = (f: string, v: unknown) =>
    writeFileSync(join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  const lines = (...o: unknown[]) => `${o.map((x) => JSON.stringify(x)).join("\n")}\n`;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const claude = join(tmp.path, "claude");
    const project = join(claude, "projects", "acme");
    mkdirSync(join(dir, "rounds"), { recursive: true });
    mkdirSync(join(output, "runs", "run-1"), { recursive: true });
    mkdirSync(project, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", claude);
    const transcript = join(project, "main.jsonl");
    writeFileSync(
      transcript,
      lines({
        type: "assistant",
        uuid: "u1",
        timestamp: at(9),
        message: {
          content: [
            { type: "text", text: "porting the Header" },
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } },
          ],
        },
      }),
    );
    write("migration.json", {
      phase: "fix",
      round: 2,
      source: { prodUrl: "https://prod.example.com/" },
    });
    write("migration-plan.json", {
      url: "https://prod.example.com/",
      timestamp: at(100),
      source: { kind: "deco-fresh" },
      target: { name: "tanstack-deco" },
      pages: [{ path: "/", kind: "home", status: "pending", components: ["Header"] }],
      components: [{ name: "Header", scope: "global", status: "done" }],
    });
    write(
      "events.jsonl",
      lines(
        { ts: at(10), type: "agent-start", id: "d1", agent: "porter", task: "Header", transcript },
        { ts: at(8), type: "agent-stop", id: "d1", agent: "porter", ok: true },
        { ts: at(7), type: "commit", message: "port the Header" },
      ),
    );
    write(
      "questions.jsonl",
      lines({
        id: "q-approval-aaaa-1",
        ts: at(6),
        status: "open",
        question: "porter wants to deploy",
      }),
    );
    write("routes.json", { allow: ["/", "/shoes/**"], deny: [] });
    write("milestones.json", {});
    write(
      "llm-usage.jsonl",
      lines({
        ts: at(5),
        kind: "agent",
        agent: "porter",
        dispatchId: "d0",
        model: "m-1",
        outcome: "ok",
        models: { "m-1": { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 } },
      }),
    );
    // A price list on the hub's machine: the tool must price the ledger as the route does.
    const prices = join(tmp.path, "prices.json");
    writeFileSync(prices, JSON.stringify({ "m-1": { input: 0.5, output: 1 } }));
    vi.stubEnv("PARITY_PRICES", prices);
    writeFileSync(join(dir, "rounds", "round-2.md"), "# Round 2\n");
    const cap = (side: string) => ({
      scenario: "slow-3g",
      key: "/::mobile::slow-3g",
      viewport: "mobile",
      side,
      status: 200,
      finalUrl: `https://${side}.example.com/`,
    });
    writeFileSync(
      join(output, "runs", "run-1", "report.json"),
      JSON.stringify({
        id: "run-1",
        timestamp: at(60),
        prodUrl: "https://prod.example.com/",
        candUrl: "https://cand.example.com/",
        issues: [],
        checks: [],
        scenarioRun: { requested: ["slow-3g"], captures: [cap("prod"), cap("cand")] },
      }),
    );
    initChecklist(dir);
    hub = await startHub({
      port: 0,
      uiDir: "",
      migrations: [{ id: "acme", name: "Acme", dir, output, candUrl: "https://cand.example.com/" }],
    });
    // The first read starts a pass over the worktrees in the background; compare once that is done.
    await vi.waitFor(
      async () =>
        expect(
          (await (await fetch(`${hub.url}/api/sessions`)).json()).unpublishedReadAt,
        ).not.toBeNull(),
      { timeout: 8000 },
    );
  });
  afterAll(async () => {
    await hub?.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    tmp.cleanup();
  });

  /** What a host does: one JSON-RPC request to /mcp. */
  const rpc = async (method: string, params: unknown) => {
    const r = await fetch(`${hub.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await r.json()) as { result: unknown }).result;
  };

  /** One request per route with a tool, and something of the fixture its body must carry: two empty answers are equal too. */
  const SAMPLES: Record<string, string> = {
    "/api/agents": "porter",
    "/api/approvals": "porter wants to deploy",
    "/api/capabilities": "purchase-journey",
    "/api/capacity": "slots",
    "/api/card?name=Header": "Header",
    "/api/components": "Header",
    "/api/context": "cand.example.com",
    "/api/coverage": "rows",
    "/api/events": "port the Header",
    "/api/hub": '"phase":"fix"',
    // No inventory in the fixture: the route says so, never an empty one.
    "/api/inventory": '"inventory":null',
    "/api/migrations": "Acme",
    "/api/milestones": "milestones",
    "/api/overview": "Header",
    "/api/qa/checklist": '"state":"ok"',
    "/api/readiness": "items",
    "/api/rounds/round-2.md": "# Round 2",
    "/api/routes": "/shoes/**",
    "/api/scenarios": "slow-3g",
    "/api/sessions": "porter",
    "/api/sessions/chat?key=orchestrator": "porting the Header",
    "/api/sessions/chat?key=orchestrator&call=t1": "command: bun test",
    "/api/sessions/chat?key=orchestrator&before=0:main:t": '"older":null',
    "/api/time": "porter",
    "/api/cost?by=role": '"by":"role"',
    "/api/usage": '"costUsd":0.00051',
  };
  /** Fields the route has and the tool must not, each with its reason. */
  const ROUTE_ONLY: Record<string, string[]> = {
    // `parity cockpit`'s switch for write controls: none renders in a host.
    "/api/context": ["writes"],
    // Whether this address takes the admin token: a change is a PUT, and no tool carries one.
    "/api/capabilities": ["canEdit"],
    // The route first files finished dispatches into the ledger and counts the rest; the tool only reads it.
    "/api/usage": ["uncollected"],
    // What the computers run and which joined live in the hub process: a tool may run in another (`parity mcp`).
    "/api/capacity": ["running", "others"],
  };

  it("has a sample for every route with a tool", () => {
    const withTool = serverRoutes.filter((r) => !isWrite(r) && routeToTool(concrete(r)));
    expect(withTool.length).toBeGreaterThanOrEqual(19);
    const sampled = Object.keys(SAMPLES).map((s) => new URL(s, "http://x").pathname);
    expect(
      withTool.filter((r) => !sampled.some((s) => (r.endsWith("/") ? s.startsWith(r) : s === r))),
    ).toEqual([]);
  });

  it.each(Object.entries(SAMPLES))("%s", async (path, contains) => {
    const r = await fetch(`${hub.url}${path}`);
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain(contains);
    const app = bridgeSource(rpc, () => null);
    if (path.startsWith("/api/rounds/")) return expect(await app.text(path)).toBe(body);
    const want = JSON.parse(body);
    for (const k of ROUTE_ONLY[path] ?? []) {
      expect(want).toHaveProperty(k);
      delete want[k];
    }
    expect(await app.json(path)).toEqual(want);
  });

  it("the routes listed as writes answer no GET, on the server that has all of them", async () => {
    const cockpit = await startHub({
      port: 0,
      uiDir: "",
      migrations: [{ id: "acme", dir, writes: true }],
    });
    try {
      expect(WRITES.length).toBeGreaterThanOrEqual(12);
      for (const w of WRITES) {
        const url = `${cockpit.url}${w === "/api/claude-accounts/" ? `${w}lease` : concrete(w)}`;
        expect([404, 405], w).toContain((await fetch(url)).status);
      }
    } finally {
      await cockpit.close();
    }
  });

  it("lists the App's own tools for the App only", async () => {
    const { tools } = (await rpc("tools/list", {})) as {
      tools: Array<{ name: string; _meta?: { ui?: { visibility?: string[] } } }>;
    };
    const appOnly = tools
      .filter((t) => t._meta?.ui?.visibility)
      .map((t) => [t.name, t._meta?.ui?.visibility]);
    expect(appOnly.map(([n]) => n)).toEqual([
      "NEW_SINCE",
      "SESSION_CHAT",
      "COVERAGE",
      "SCENARIOS",
      "QA_CHECKLIST",
      "AGENTS_REPORT",
      "ROUTES_SCOPE",
      "APPROVALS",
    ]);
    for (const [name, v] of appOnly) expect(v, String(name)).toEqual(["app"]);
  });

  it("a cursor of another transcript is the caller's mistake: 400, and the same words from the tool and to the screen", async () => {
    const said = "`before` is not a cursor of this conversation";
    for (const before of ["0:other:t", "999999999:main:t", "junk"]) {
      const r = await fetch(
        `${hub.url}/api/sessions/chat?${new URLSearchParams({ key: "orchestrator", before })}`,
      );
      expect([r.status, await r.json()], before).toEqual([400, { error: said }]);
      const t = (await rpc("tools/call", {
        name: "SESSION_CHAT",
        arguments: { key: "orchestrator", before },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(t.isError, before).toBe(true);
      expect(t.content[0]?.text, before).toContain(said);
    }
    useSource(bridgeSource(rpc, () => null));
    try {
      expect(await loadOlderChat("orchestrator", "0:other:t")).toBe("moved");
      expect(await loadOlderChat("orchestrator", "0:main:t")).toMatchObject({ older: null });
      useSource(
        bridgeSource(
          async () => Promise.reject(new Error("Request timed out")),
          () => null,
        ),
      );
      expect(await loadOlderChat("orchestrator", "0:main:t")).toBeNull();
    } finally {
      useSource(httpSource);
    }
  });

  it("NEW_SINCE refuses a cursor it would have to guess, and says so when the log cannot be read", async () => {
    const t = hubTools({ planDir: dir, output }, "mcp").find((x) => x.name === "NEW_SINCE");
    for (const a of [{ since: -1 }, { since: 1.5 }, { since: "3" }, { limit: 0 }])
      await expect((async () => t?.handler(a))(), JSON.stringify(a)).rejects.toThrow(/integer/);
    const bad = makeTmpDir("hub-unreadable-");
    mkdirSync(join(bad.path, "events.jsonl")); // a read that fails with something else than "no such file", also as root
    const h = await startHub({ dir: bad.path, port: 0, uiDir: "" });
    try {
      const r = await fetch(`${h.url}/api/tool/NEW_SINCE`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(await r.json()).toMatchObject({ isError: true });
      expect((await fetch(`${h.url}/api/events`)).status).toBe(500);
      // "No agent ever ran" would be read out of the same silence.
      expect((await fetch(`${h.url}/api/sessions`)).status).toBe(500);
      expect((await fetch(`${h.url}/api/sessions/chat?key=orchestrator`)).status).toBe(500);
    } finally {
      await h.close();
      bad.cleanup();
    }
  });
});

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S } from "../../../cockpit/src/lib/strings.ts";
import { hubAppHtml } from "../../src/hub/app.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { HUB_HTML } from "../../src/hub/ui.ts";
import { DENIED_TEXT } from "../../src/server/hub-sign-in.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The real build, into a temp dir: the document a host would be handed.
const tmp = makeTmpDir("mcp-app-");
const cockpit = join(import.meta.dirname, "..", "..", "..", "cockpit");
let html = "";
beforeAll(() => {
  execFileSync(
    "bunx",
    ["vite", "build", "-c", "vite.config.mcp.ts", "--outDir", tmp.path, "--emptyOutDir"],
    { cwd: cockpit, stdio: "pipe", env: { ...process.env, NODE_ENV: "production" } },
  );
  html = readFileSync(join(tmp.path, "mcp.html"), "utf8");
}, 120_000);
afterAll(() => tmp.cleanup());

describe("ui://parity/hub resource", () => {
  it("is one file", () => {
    expect(readdirSync(tmp.path)).toEqual(["mcp.html"]);
  });

  it("is self-contained: no external script, style, font or image URL", () => {
    expect(html.length).toBeGreaterThan(100_000); // the React app is in there, not an empty shell
    expect(html).toContain("ui/initialize");
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*\shref=/i);
    expect(html).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
    expect(html).not.toMatch(/@import\s+(url\()?["']?(https?:)?\/\//i);
    expect(html).not.toMatch(/\.woff2/);
  });

  it("stays inside the size budget", () => {
    // 700 kB: the React app with its CSS, fonts left to the system stack. A font or an image slipping in blows it.
    expect(Buffer.byteLength(html)).toBeLessThan(700_000);
  });

  it("is what the hub serves, and the vanilla page is the fallback", () => {
    expect(hubAppHtml(tmp.path)).toBe(html);
    expect(hubAppHtml("")).toBe(HUB_HTML);
  });
});

/**
 * The real view in an iframe, against a host whose answers the test sets. The view polls every 10 s: the
 * page's clock is Playwright's, so a poll is one `runFor`.
 */
describe("a poll that fails, in a host", () => {
  const overview = {
    hasState: true,
    state: null,
    runState: { status: "running", lastEventAt: null, ageMin: 1, reason: null },
    scores: [],
    verdict: null,
    agents: [],
    lostAgents: 0,
    counts: { queue: 0, openQuestions: 1, tasks: {} },
    phases: [],
    round: null,
    stepSince: null,
    summaries: [],
    loop: null,
    components: null,
    siteIndex: null,
  };
  const card = (id: string) => ({
    id,
    name: id,
    kind: "local",
    reachable: true,
    site: null,
    state: null,
    runState: null,
    scores: [],
    phases: [],
    counts: null,
    agents: 0,
  });
  const good = {
    MIGRATIONS_LIST: [card("acme")],
    RUN_OVERVIEW: overview,
    QUESTIONS: [
      { id: "q1", ts: "2026-01-01T00:00:00Z", question: "Which header?", status: "open" },
    ],
    TASK_LIST: [],
    COMPONENTS: [],
    EVENTS_TAIL: { events: [] },
    HUB_CONTEXT: { prodUrl: null, candUrl: null, hasPlan: false },
  };
  const DOWN = { fail: "MCP error -32001: Request timed out" };
  const open = async (answers: Record<string, unknown>) => {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.clock.install();
    await page.setContent(
      "<iframe sandbox='allow-scripts' style='width:1200px;height:800px'></iframe>",
    );
    const answer = async (a: Record<string, unknown>) =>
      page.evaluate((v) => void Object.assign(window, { answers: v }), a);
    await answer(answers);
    await page.evaluate((doc) => {
      const w = window as unknown as {
        answers: Record<string, unknown>;
        calls: Array<{ name: string; arguments: Record<string, unknown> }>;
      };
      w.calls = [];
      const frame = document.querySelector("iframe") as HTMLIFrameElement;
      window.addEventListener("message", (e) => {
        const m = e.data;
        if (m?.id === undefined || !m.method) return;
        let result: unknown = {};
        if (m.method === "tools/call") {
          w.calls.push(m.params);
          const a = (w.answers[m.params.name] ?? w.answers["*"] ?? { fail: "none" }) as {
            fail?: string;
          };
          result = a.fail
            ? { isError: true, content: [{ type: "text", text: a.fail }] }
            : { content: [{ type: "text", text: JSON.stringify(a) }] };
        }
        frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*");
      });
      frame.srcdoc = doc;
    }, html);
    const view = page.frameLocator("iframe");
    return {
      browser,
      page,
      view,
      answer,
      calls: () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                calls: Array<{ name: string; arguments: Record<string, unknown> }>;
              }
            ).calls,
        ),
    };
  };

  it("keeps the screen and what is typed, says so, and recovers", async () => {
    const { browser, page, view, answer, calls } = await open(good);
    try {
      await view.getByRole("button", { name: /Waiting on you/ }).click();
      const box = view.locator("input, textarea").first();
      await box.fill("the blue one");
      expect(await view.getByRole("status").filter({ hasText: S.mcp.stale }).count()).toBe(0);

      await answer({ "*": DOWN });
      await page.clock.runFor(10_500);
      await view.getByText(S.mcp.stale).waitFor({ timeout: 5_000 });
      expect(await view.getByTestId("refused").count()).toBe(0);
      expect(await view.getByText("Which header?").count()).toBe(1);
      expect(await box.inputValue()).toBe("the blue one");

      // One read of the six is enough to say it, and it must not pass for "no questions".
      await answer({ ...good, QUESTIONS: DOWN });
      await page.clock.runFor(10_500);
      expect(await view.getByText("Which header?").count()).toBe(1);
      expect(await view.getByText(S.mcp.stale).count()).toBe(1);

      await answer(good);
      await page.clock.runFor(10_500);
      await view.getByText(S.mcp.stale).waitFor({ state: "detached" });
      // Named even when it is the only one.
      expect((await calls()).find((c) => c.name === "RUN_OVERVIEW")?.arguments).toEqual({
        migration: "acme",
      });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("leaves when the hub refuses, when the session moved to another organization, and when nothing was ever read", async () => {
    const { browser, page, view, answer } = await open(good);
    try {
      await view.getByRole("button", { name: /Waiting on you/ }).click();
      await view.getByText("Which header?").waitFor();
      await answer({
        "*": {
          fail: `Error POSTing to endpoint (HTTP 401): {"error":"${DENIED_TEXT.ended}","code":"ended"}`,
        },
      });
      await page.clock.runFor(10_500);
      await view.getByTestId("refused").waitFor();
      expect(await view.getByText("Which header?").count()).toBe(0);

      await answer(good);
      await page.clock.runFor(10_500);
      await view.getByRole("button", { name: /Waiting on you/ }).click();
      await view.getByText("Which header?").waitFor();
      // The other organization's migrations: the one on screen is not among them.
      await answer({
        MIGRATIONS_LIST: [card("store-a"), card("store-b")],
        "*": { fail: 'no migration "acme"; one of: store-a, store-b' },
      });
      await page.clock.runFor(10_500);
      await view.getByText("store-b").first().waitFor();
      expect(await view.getByText("Which header?").count()).toBe(0);
    } finally {
      await browser.close();
    }
    const first = await open({ MIGRATIONS_LIST: [card("acme")], "*": DOWN });
    try {
      await first.view.getByTestId("refused").waitFor();
    } finally {
      await first.browser.close();
    }
  }, 60_000);
});

describe("the read tools behind the cockpit's routes", () => {
  it("answer on an empty run instead of throwing", async () => {
    const t = makeTmpDir("mcp-app-run-");
    try {
      const tools = hubTools(
        { planDir: t.path, output: t.path, prodUrl: "https://prod.example" },
        "mcp",
      );
      const run = async (name: string, a: Record<string, unknown> = {}) =>
        tools.find((x) => x.name === name)!.handler(a);
      const ctx = await run("HUB_CONTEXT");
      expect(JSON.parse((ctx.content[0] as { text: string }).text)).toEqual({
        prodUrl: "https://prod.example",
        candUrl: null,
        hasPlan: false,
      });
      expect(JSON.parse(((await run("COMPONENTS")).content[0] as { text: string }).text)).toEqual(
        [],
      );
      expect((await run("PLAN_OVERVIEW")).isError).toBe(true);
      expect((await run("COMPONENT_CARD", { name: "Nope" })).isError).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});

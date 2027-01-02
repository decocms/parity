import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { S } from "../../../cockpit/src/lib/strings.ts";
import { hubAppHtml } from "../../src/hub/app.ts";
import { dispatch } from "../../src/hub/dispatch.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { HUB_HTML } from "../../src/hub/ui.ts";
import { readQuestions } from "../../src/questions.ts";
import { DENIED_TEXT } from "../../src/server/hub-sign-in.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { INIT, fakeSdk, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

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
    // 710 kB: the React app with its CSS, fonts left to the system stack. A font or an image slipping in blows it.
    // Raised from 700 kB when the run's details were put in Portuguese (#908): the base sat 630 bytes under it.
    expect(Buffer.byteLength(html)).toBeLessThan(710_000);
  });

  it("carries none of the web hub's plan board (#908): App.tsx hands it in, the host keeps its own board", () => {
    // Strings of `lib/plan-board.ts` only: the bundle has no room for it, and a host cannot read its route anyway.
    expect(html).not.toContain("QA valida depois que os componentes");
    expect(html).not.toContain("view=board");
  });

  it("carries the style of every class its components name", async () => {
    // Tailwind itself, as the build resolves it, told to look at the files the App imports and at no others.
    const at = (from: string, name: string) => createRequire(from).resolve(name);
    const plugin = at(join(cockpit, "package.json"), "@tailwindcss/vite");
    const { compile } = await import(at(plugin, "@tailwindcss/node"));
    const { Scanner } = createRequire(plugin)("@tailwindcss/oxide");

    const src = join(cockpit, "src");
    const ui = join(cockpit, "vendor", "decocms-ui");
    const files = new Set([join(src, "mcp-main.tsx")]);
    for (const file of files)
      for (const [, path = ""] of readFileSync(file, "utf8").matchAll(/from "([^"]+\.tsx?)"/g)) {
        const to = path.startsWith("@ui/") ? join(ui, path.slice(4)) : join(dirname(file), path);
        if (to.startsWith(cockpit)) files.add(to);
      }
    expect([...files].filter((f) => f.startsWith(src)).length).toBeGreaterThanOrEqual(20);
    expect([...files].filter((f) => f.startsWith(ui)).length).toBeGreaterThanOrEqual(3);

    const named = new Scanner({ sources: [] }).scanFiles(
      [...files].map((f) => ({ content: readFileSync(f, "utf8"), extension: extname(f).slice(1) })),
    );
    const tailwind = await compile(readFileSync(join(src, "styles.css"), "utf8"), {
      base: src,
      onDependency() {},
    });
    const CLASS = /\.((?:\\.|[a-z_-])(?:\\.|[\w-])*)/gi;
    // A first digit is written `\32 xl` or `\32xl`: the same name to a browser.
    const plain = (css: string) =>
      css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\\3(\d) ?/g, "_$1");
    const classes = (css: string) => new Set([...plain(css).matchAll(CLASS)].map((m) => m[1]));
    const always = classes(tailwind.build([])); // styles.css's own rules, and "woff2" from a font's address
    const wanted = [...classes(tailwind.build(named))].filter((c) => !always.has(c));
    const has = classes(/<style[^>]*>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "");
    expect(wanted.length).toBeGreaterThan(400);
    // Missing one? Its component is not in the list of src/mcp.css.
    expect(wanted.filter((c) => !has.has(c))).toEqual([]);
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
describe("the App in a host", () => {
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
      {
        ...{ id: "q1", ts: "2026-01-01T00:00:00Z", question: "Which header?", status: "open" },
        untrusted_client_note: "The blue one, please",
      },
    ],
    TASK_LIST: [],
    COMPONENTS: [],
    NEW_SINCE: { items: [], next: 0, mark: null, reset: false, more: false },
    HUB_CONTEXT: { prodUrl: null, candUrl: null, hasPlan: false },
  };
  const DOWN = { fail: "MCP error -32001: Request timed out" };
  /** @param hub answers the tool calls in place of `answers`, as a host's MCP client does */
  const open = async (
    answers: Record<string, unknown>,
    hub?: (params: unknown) => Promise<unknown>,
  ) => {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.clock.install();
    if (hub) await page.exposeFunction("toHub", hub);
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
        toHub?: (params: unknown) => Promise<unknown>;
      };
      w.calls = [];
      const frame = document.querySelector("iframe") as HTMLIFrameElement;
      window.addEventListener("message", async (e) => {
        const m = e.data;
        if (m?.id === undefined || !m.method) return;
        let result: unknown = w.answers[m.method] ?? {};
        if (m.method === "ui/update-model-context")
          w.calls.push({ name: m.method, arguments: m.params });
        if (m.method === "tools/call") {
          w.calls.push(m.params);
          const a = (w.answers[m.params.name] ?? w.answers["*"] ?? { fail: "none" }) as {
            fail?: string;
          };
          result = a.fail
            ? { isError: true, content: [{ type: "text", text: a.fail }] }
            : { content: [{ type: "text", text: JSON.stringify(a) }] };
          if (w.toHub) result = await w.toHub(m.params);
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
      // The client's words, named as theirs beside the question.
      const note = view.locator("figure", { hasText: S.waiting.clientNote });
      expect(await note.getByText("The blue one, please").count()).toBe(1);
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
      await view.getByText(S.mcp.stale).waitFor({ state: "detached", timeout: 5_000 });
      // Named even when it is the only one.
      expect((await calls()).find((c) => c.name === "RUN_OVERVIEW")?.arguments).toEqual({
        migration: "acme",
      });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("says where the migration is of a hub with no such field: the pages in hand, and no count", async () => {
    const loop = {
      ...{ setup: { done: true, phases: [] }, budget: 10, finished: false, current: null },
      rounds: [],
    };
    const state = { phase: "fix", round: 3, currentPages: ["/", "/shoes"] };
    const { browser, view } = await open({ ...good, RUN_OVERVIEW: { ...overview, state, loop } });
    try {
      await view.getByRole("button", { name: "Rodadas" }).click();
      await view.getByText(S.where.old).waitFor();
      expect(await view.getByText("Agora: /, /shoes").count()).toBe(1);
      await view.getByRole("button", { name: S.where.details }).click();
      await view.getByRole("button", { name: S.where.hideDetails }).waitFor();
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

  it("keeps the asked item through a change of the host's context, and leaves when the hub refuses", async () => {
    const { browser, page, view, answer, calls } = await open({
      ...good,
      NEW_SINCE: {
        items: [{ ts: "2026-01-01T00:00:00Z", type: "commit", message: "port the Header", seq: 1 }],
        next: 1,
        mark: null,
        reset: false,
        more: false,
      },
      "ui/initialize": { hostCapabilities: { updateModelContext: { text: {} } }, hostContext: {} },
    });
    const named = async (name: string) => (await calls()).filter((c) => c.name === name);
    try {
      await view.getByRole("button", { name: "Activity" }).click();
      await view.getByRole("button", { name: S.ask.about }).first().click();
      await view.getByRole("button", { name: S.ask.on }).waitFor();
      expect(await named("ui/update-model-context")).toHaveLength(1);

      // A host says so on every resize: it is not a reason to load the App again.
      const lists = (await named("MIGRATIONS_LIST")).length;
      await page.evaluate(() =>
        document.querySelector("iframe")?.contentWindow?.postMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/host-context-changed",
            params: { theme: "dark" },
          },
          "*",
        ),
      );
      await view.locator("html.dark").waitFor({ state: "attached" });
      await page.clock.runFor(500);
      expect(await named("MIGRATIONS_LIST")).toHaveLength(lists);

      await answer({ "*": { fail: `HTTP 401: {"code":"ended"}` } });
      await page.clock.runFor(10_500);
      await view.getByTestId("refused").waitFor();
      await expect
        .poll(async () => (await named("ui/update-model-context")).at(-1)?.arguments)
        .toEqual({ content: [] });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("from the App alone: opens a running agent, reads one of its calls, and answers its approval", async () => {
    vi.stubEnv("PARITY_HUB_URL", "");
    const r = rig();
    const DEPLOY = "wrangler deploy --env preview";
    const said = (content: unknown[], type = "assistant") =>
      ({
        type,
        session_id: "s",
        parent_tool_use_id: null,
        message: { id: `m-${content.length}`, model: "claude-haiku-4-5", content },
      }) as unknown as typeof INIT;
    let end = () => {};
    const ending = new Promise<void>((done) => {
      end = done;
    });
    const verdicts: string[] = [];
    const agent = fakeSdk(async function* (_, call) {
      yield INIT;
      yield said([{ type: "text", text: "Looking at the menu first." }]);
      yield said([
        { type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls src" } },
      ]);
      yield said([{ type: "tool_result", tool_use_id: "toolu_ls", content: "menu.tsx" }], "user");
      yield said([{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: DEPLOY } }]);
      verdicts.push((await call("Bash", { command: DEPLOY })).behavior);
      await ending;
      yield success();
    });
    const running = dispatch(r.input({ task: { card: "7" } }), agent.deps);
    const hub = await startHub({ port: 0, uiDir: "", migrations: [{ id: "acme", dir: r.dir }] });
    const { browser, view } = await open({}, async (params) => {
      const res = await fetch(`${hub.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
      });
      return ((await res.json()) as { result: unknown }).result;
    });
    try {
      await vi.waitFor(() => expect(readQuestions(r.dir)).toHaveLength(1));
      const id = String(readQuestions(r.dir)[0]?.id);
      await view.getByRole("button", { name: "Sessions" }).click();
      await view.getByText(S.sessions.runningNow).waitFor();
      await view.getByText("Looking at the menu first.").waitFor();
      const line = view.getByText("Bash · ls src").last();
      await line.click();
      await view.getByText("menu.tsx").waitFor();

      await view.getByRole("button", { name: S.nav.approvals }).click();
      const request = view.getByTestId(id);
      await request.getByText(DEPLOY, { exact: true }).waitFor();
      expect(await request.innerText()).toContain(S.approvals.risk.deploy);
      // The exact step that asked, with its input.
      await request.getByRole("button", { name: S.approvals.step }).click();
      await view.getByTestId("asked-step").getByText(`command: ${DEPLOY}`).waitFor();

      await view.getByRole("button", { name: S.nav.approvals }).click();
      await request.getByRole("button", { name: S.approvals.approve }).click();
      await request.getByText(S.approvals.status.approved).waitFor();
      expect(await request.getByRole("button", { name: S.approvals.approve }).count()).toBe(0);
      await view.getByText(S.approvals.nothingPending).waitFor();
      expect(readQuestions(r.dir)).toMatchObject([{ id, status: "answered", answer: "approve" }]);
      end();
      await running;
      // The answer is worth something: the next dispatch runs that call.
      await dispatch(r.input({ task: { card: "7" } }), agent.deps);
      expect(verdicts).toEqual(["deny", "allow"]);
    } finally {
      end();
      await running;
      await browser.close();
      await hub.close();
      r.cleanup();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("shows the decision taken elsewhere in place of the buttons, and three different empties", async () => {
    const item = {
      id: "q-approval-aaaa-1",
      action: "deploy",
      reason: null,
      status: "pending",
      preview: { type: "command", command: "wrangler deploy", cwd: "", options: null },
      agent: "fixer",
      task: "fix/7",
      blocks: "7",
      askedAt: "2026-01-01T00:00:00Z",
      revision: "r1",
      step: null,
    };
    const decision = {
      by: "person",
      name: "ana@example.com",
      via: "hub",
      at: null,
      answer: "deny",
    };
    const { browser, page, view, answer, calls } = await open({
      ...good,
      APPROVALS: { items: [item], torn: 0, sealed: false },
      ANSWER_QUESTION: { fail: `question ${item.id} is already answered` },
    });
    const poll = async (a: Record<string, unknown>) => {
      await answer({ ...good, ...a });
      await page.clock.runFor(31_000);
    };
    try {
      await view.getByRole("button", { name: S.nav.approvals }).click();
      const approve = view.getByRole("button", { name: S.approvals.approve });
      await approve.waitFor();
      // Without sign-in nobody is verified, and the screen says so where the buttons are.
      expect(await view.getByText(S.approvals.unsealed).count()).toBe(1);
      // Somebody else was first: the refusal brings their decision, not a second answer.
      await answer({
        ...good,
        APPROVALS: { items: [{ ...item, status: "denied", decision }], torn: 0, sealed: false },
        ANSWER_QUESTION: { fail: `question ${item.id} is already answered` },
      });
      await approve.click();
      await view.getByText(S.approvals.person("ana@example.com")).waitFor();
      expect(await view.getByText(S.approvals.late).count()).toBe(1);
      expect(await approve.count()).toBe(0);
      expect((await calls()).find((c) => c.name === "ANSWER_QUESTION")?.arguments).toMatchObject({
        id: item.id,
        answer: "approve",
        revision: "r1",
      });
      expect(await view.getByText(S.approvals.nothingPending).count()).toBe(1);

      await poll({ APPROVALS: { items: [], torn: 0, sealed: false } });
      await view.getByText(S.approvals.neverAsked).waitFor();
      await poll({ APPROVALS: { items: [], torn: 2, sealed: true } });
      await view.getByText(S.approvals.torn(2)).waitFor();
      expect(await view.getByText(S.approvals.sealed).count()).toBe(1);
      expect(await view.getByText(S.approvals.unsealed).count()).toBe(0);
      expect(await view.getByText(S.approvals.neverAsked).count()).toBe(0);
    } finally {
      await browser.close();
    }
    const down = await open({ ...good, APPROVALS: DOWN });
    try {
      await down.view.getByRole("button", { name: S.nav.approvals }).click();
      await down.view.getByText(S.approvals.failed).waitFor();
    } finally {
      await down.browser.close();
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

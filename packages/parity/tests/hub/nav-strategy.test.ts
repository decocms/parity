import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";
import { runNavStrategy } from "../../src/hub/nav-strategy.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { git, rig } from "./dispatch.rig.ts";

const HEADER = "src/components/Header.tsx";
const CATCH_ALL = "src/routes/$.tsx";
let r: ReturnType<typeof rig>;

function put(path: string, body: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
}
function setPlan(pages: object[]) {
  put(join(r.dir, "migration-plan.json"), {
    url: "https://shop.example.com",
    pages,
    components: [],
  });
}
function setState(over: Record<string, unknown> = {}) {
  put(join(r.dir, "migration.json"), {
    phase: "nav-strategy",
    autonomy: { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
    source: { prodUrl: "https://shop.example.com", kind: "vtex-io" },
    target: { platform: "tanstack-deco", repo: "acme/store", dir: r.work, branch: "trunk" },
    parity: { preview: "https://cand.example.com" },
    ...over,
  });
}
function commit(files: Record<string, string>) {
  git(r.work, "checkout", "-q", "trunk");
  for (const [f, body] of Object.entries(files)) put(join(r.work, f), body);
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "code");
  git(r.work, "push", "-q", "origin", "trunk");
}

beforeEach(() => {
  r = rig("trunk", "trunk");
  commit({
    [HEADER]: '<a href="/blog">Blog</a>\n',
    "src/components/Card.tsx": "<article>no link here</article>\n",
    [CATCH_ALL]: "export const x = 1;\n",
  });
  setState();
  setPlan([
    { path: "/", kind: "home", status: "code" },
    { path: "/blog", kind: "other", template: "/:slug" },
    { path: "/old", kind: "other", status: "skipped" },
  ]);
});
afterEach(() => r.cleanup());

const ROUTES = [
  { path: "/", mode: "reload", reason: "fresh SSR" },
  { path: "/blog", mode: "spa", reason: "content" },
];
const LINKS = [{ file: HEADER, to: ["/blog"], page: "/" }];
const result = (over: Record<string, unknown> = {}) =>
  `PARITY_RESULT: ${JSON.stringify({ refsUsed: [], routes: ROUTES, links: LINKS, nothingToChange: null, soft404: null, blocked: null, ...over })}`;

function agent(text: string, exit = 0) {
  const seen: DispatchInput[] = [];
  const filed: string[][] = [];
  const dispatch = vi.fn(async (input: DispatchInput) => {
    seen.push(input);
    expect(existsSync(join(input.cwd, HEADER))).toBe(true);
    return { status: "done", text, dispatchId: "d-1" } as DispatchResult;
  });
  const parity = async (args: string[]) => {
    filed.push(args);
    return { exit, out: exit ? "Studio is down" : "{}", err: "" };
  };
  return { seen, filed, dispatch, deps: { env: process.env, dispatch, parity } };
}
const run = (a: ReturnType<typeof agent>) => runNavStrategy({ dir: r.dir }, a.deps);
const json = (f: string) => JSON.parse(readFileSync(join(r.dir, f), "utf8"));
const nav = () =>
  json("migration-plan.json").pages.map(
    (p: { navigation?: { mode: string } }) => p.navigation?.mode,
  );
const NONE = [undefined, undefined, undefined];

describe("the nav-strategy phase", () => {
  it("records a decision per route in scope and files the links as a card on their page", async () => {
    const a = agent(result({ soft404: { file: CATCH_ALL, why: "renders the 404 page with 200" } }));
    const out = await run(a);
    expect(out).toMatchObject({
      ...{ status: "decided", spa: 1, reload: 1, unlisted: [] },
      cards: ["nav:links:/", "nav:soft-404"],
    });
    expect(nav()).toEqual(["reload", "spa", undefined]);
    expect(a.seen[0]?.agent).toBe("spa-strategist");
    const prompt = a.seen[0]?.prompt ?? "";
    expect(prompt).toContain('{"path":"/blog","kind":"other","template":"/:slug"}');
    expect(prompt).toContain(HEADER);
    // Neither a skipped page nor an <article> is asked about.
    expect(prompt).not.toContain('"/old"');
    expect(prompt).not.toContain("Card.tsx");
    expect(a.filed[0]).toEqual(expect.arrayContaining(["qa", "file", "https://cand.example.com"]));
    const queue = json("migration.json").queue;
    expect(queue.map((c: { page: string; from: string }) => [c.page, c.from])).toEqual([
      ["/", "nav-strategy"],
      ["/", "nav-strategy"],
    ]);
    const [links] = json("qa/nav-strategy/findings.json").issues;
    expect(links.details).toContain(`- ${HEADER}: /blog`);
    expect(readEvents(r.dir).at(-1)).toMatchObject({ type: "nav-strategy-end", status: "decided" });
    expect(git(r.work, "worktree", "list").split("\n").length).toBe(1);
    // The next visit asks nobody.
    const again = agent(result());
    expect(await run(again)).toMatchObject({ status: "decided", spa: 1, reload: 1, cards: [] });
    expect(again.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["no decision for /, /blog", { routes: [], links: [] }],
    ["no decision for /blog", { routes: ROUTES.slice(0, 1), links: [] }],
    ["/old is not a route", { routes: [...ROUTES, { ...ROUTES[0], path: "/old" }] }],
    ["/ is decided twice", { routes: [...ROUTES, ROUTES[0]] }],
    ["routes.0.mode", { routes: [{ ...ROUTES[0], mode: "maybe" }] }],
    ["does not say why", { links: [] }],
    ["holds no <a>", { links: [{ ...LINKS[0], file: "src/components/Card.tsx" }] }],
    ["not a spa route", { links: [{ ...LINKS[0], to: ["/"] }] }],
    ["not a route in scope", { links: [{ ...LINKS[0], page: "/old" }] }],
    ["no file src/routes/404.tsx", { soft404: { file: "src/routes/404.tsx", why: "x" } }],
  ])("refuses an answer it cannot hold (%s), and records nothing", async (why, over) => {
    const a = agent(result(over));
    const out = await run(a);
    expect(out.status).toBe("failed");
    expect(out.status === "failed" && out.reason).toContain(why);
    expect(nav()).toEqual(NONE);
    expect(a.filed).toEqual([]);
  });

  it("takes a said 'nothing to change', and needs no reason when the target has no <a>", async () => {
    const out = await run(
      agent(result({ links: [], nothingToChange: "all of them are external" })),
    );
    expect(out).toMatchObject({ status: "decided", cards: [], unlisted: [HEADER] });
    expect(out).toMatchObject({ reason: "all of them are external" });
    commit({ [HEADER]: "<Link to='/blog'>Blog</Link>\n" });
    setPlan([
      { path: "/", kind: "home" },
      { path: "/blog", kind: "other" },
    ]);
    expect(await run(agent(result({ links: [] })))).toMatchObject({
      ...{ status: "decided", unlisted: [] },
      reason: "no link of the target has to change",
    });
  });

  it("never overwrites a recorded decision, and judges the links by it", async () => {
    const mine = { mode: "reload", reason: "the owner's" };
    setPlan([
      { path: "/", kind: "home" },
      { path: "/blog", kind: "other", navigation: mine },
    ]);
    expect((await run(agent(result()))).status).toBe("failed");
    expect(await run(agent(result({ links: [] })))).toMatchObject({ spa: 0, reload: 2 });
    expect(json("migration-plan.json").pages[1].navigation).toEqual(mine);
  });

  it("records no decision when the cards could not be filed", async () => {
    const out = await run(agent(result(), 2));
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("Studio is down"),
    });
    expect(nav()).toEqual(NONE);
  });

  it("parks what the agent leaves to the owner, once, and gives it the answer", async () => {
    const asks = result({ routes: [], links: [], blocked: "Keep the map page? | yes, no | /blog" });
    const first = await run(agent(asks));
    expect(first).toMatchObject({ status: "waiting" });
    const waiting = agent(asks);
    expect(await run(waiting)).toMatchObject({ status: "waiting" });
    expect(waiting.dispatch).not.toHaveBeenCalled();
    const qs = readQuestions(r.dir);
    expect(qs.length).toBe(1);
    answerQuestion(r.dir, qs[0]?.id as string, "keep it", { by: "owner", via: "cli" });
    expect((await run(agent(asks))).status).toBe("failed");
    expect(readQuestions(r.dir).length).toBe(1);
    const a = agent(result());
    expect((await run(a)).status).toBe("decided");
    expect(a.seen[0]?.prompt).toContain('"answer":"keep it"');
  });

  it("skips a single route, but not one page that stands for a template, and fails on none", async () => {
    const a = agent(result());
    setPlan([{ path: "/", kind: "home" }]);
    expect((await run(a)).status).toBe("skipped");
    setPlan([]);
    expect((await run(a)).status).toBe("failed");
    put(join(r.dir, "routes.json"), { allow: ["/shop/**"] });
    setPlan([{ path: "/", kind: "home" }]);
    expect((await run(a)).status).toBe("failed");
    setPlan([{ path: "/shop/a", kind: "pdp", template: "/shop/:slug" }]);
    setState({ parity: {} });
    expect(await run(a)).toMatchObject({ reason: expect.stringContaining("no candidate URL") });
    expect(a.dispatch).not.toHaveBeenCalled();
  });
});

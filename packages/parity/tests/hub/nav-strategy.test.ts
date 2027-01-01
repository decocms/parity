import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";
import { sourceModes } from "../../src/hub/nav-source.ts";
import { runNavStrategy } from "../../src/hub/nav-strategy.ts";
import { answerQuestion, parkQuestion, readQuestions } from "../../src/questions.ts";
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
    autonomy: {
      ...{ mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
      contract: { navigation: "decide" },
    },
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

function agent(text: string, exit = 0, nav: object = {}) {
  const seen: DispatchInput[] = [];
  const filed: string[][] = [];
  const measured: string[][] = [];
  const dispatch = vi.fn(async (input: DispatchInput) => {
    seen.push(input);
    expect(existsSync(join(input.cwd, HEADER))).toBe(true);
    return { status: "done", text, dispatchId: "d-1" } as DispatchResult;
  });
  const parity = async (args: string[]) => {
    if (args[0] === "nav-modes") {
      measured.push(args);
      return { exit: 0, out: JSON.stringify(nav), err: "" };
    }
    filed.push(args);
    return { exit, out: exit ? "Studio is down" : "{}", err: "" };
  };
  return { seen, filed, measured, dispatch, deps: { env: process.env, dispatch, parity } };
}
const run = (a: ReturnType<typeof agent>) => runNavStrategy({ dir: r.dir }, a.deps);
const json = (f: string) => JSON.parse(readFileSync(join(r.dir, f), "utf8"));
const nav = () =>
  json("migration-plan.json").pages.map(
    (p: { navigation?: { mode: string } }) => p.navigation?.mode,
  );
const NONE = [undefined, undefined, undefined];

describe("the nav-strategy phase, with navigation: decide", () => {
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

  it("with no candidate recorded, serves the migration branch and files the cards on it", async () => {
    setState({ parity: {} });
    const a = agent(result());
    const url = "http://127.0.0.1:4810";
    const serve = vi.fn(async () => {
      setState({ parity: { preview: url, previewBy: "hub" } });
      return { url, sha: "a".repeat(40) } as never;
    });
    const out = await runNavStrategy({ dir: r.dir }, { ...a.deps, serve });
    expect(out).toMatchObject({ status: "decided", cards: ["nav:links:/"] });
    expect(a.filed[0]).toEqual(expect.arrayContaining(["qa", "file", url]));
    expect(readEvents(r.dir)).toContainEqual(
      expect.objectContaining({ type: "candidate-recorded", url, by: "hub-preview" }),
    );
    expect(json("migration.json").parity).toMatchObject({ preview: url, previewBy: "hub" });
  });
  it("says why the branch could not be served, and asks no agent", async () => {
    setState({ parity: {} });
    const a = agent(result());
    const serve = vi.fn(async () => ({ failed: "the build exits 1" }) as never);
    expect(await runNavStrategy({ dir: r.dir }, { ...a.deps, serve })).toMatchObject({
      ...{ status: "failed", reason: expect.stringContaining("the build exits 1") },
    });
    expect(a.dispatch).not.toHaveBeenCalled();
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

  it("parks a different question too, gives the agent every answer, and stops at the limit", async () => {
    const ask = (blocked: string) => agent(result({ routes: [], links: [], blocked }));
    const qs = () => readQuestions(r.dir);
    const say = (text: string) =>
      answerQuestion(r.dir, qs().at(-1)?.id as string, text, { by: "owner", via: "cli" });
    expect((await run(ask("Keep the map page?"))).status).toBe("waiting");
    say("yes");
    const second = await run(ask("Keep the store locator form?"));
    expect(second).toMatchObject({ status: "waiting", questionId: qs()[1]?.id });
    say("no");
    // Either of them again, however it is spaced, is not a new question.
    expect((await run(ask("keep the  map page"))).status).toBe("failed");
    const a = ask("Question 3?");
    expect((await run(a)).status).toBe("waiting");
    expect(a.seen[0]?.prompt).toContain('"answer":"yes"');
    expect(a.seen[0]?.prompt).toContain('"answer":"no"');
    say("3");
    for (const n of [4, 5]) {
      expect((await run(ask(`Question ${n}?`))).status).toBe("waiting");
      say(String(n));
    }
    expect(await run(ask("Question 6?"))).toMatchObject({
      ...{ status: "failed", reason: expect.stringContaining("migration-plan.json") },
    });
    expect(qs().length).toBe(5);
  });

  it("a second visit keeps the open cards' findings, and puts no file on two of them", async () => {
    const CARD = "src/components/Card.tsx";
    const FOOTER = "src/components/Footer.tsx";
    commit({ [CARD]: '<a href="/sobre">x</a>\n', [FOOTER]: '<a href="/sobre">x</a>\n' });
    expect(await run(agent(result()))).toMatchObject({ cards: ["nav:links:/"] });
    const pages = json("migration-plan.json").pages;
    setPlan([...pages, { path: "/sobre", kind: "other" }]);
    const a = agent(
      result({
        routes: [...ROUTES, { path: "/sobre", mode: "spa", reason: "content" }],
        links: [
          { file: HEADER, to: ["/sobre"], page: "/sobre" },
          { file: CARD, to: ["/sobre"], page: "/" },
          { file: FOOTER, to: ["/sobre"], page: "/sobre" },
        ],
      }),
    );
    expect(await run(a)).toMatchObject({ status: "decided", cards: ["nav:links:/sobre"] });
    const queue = json("migration.json").queue as Array<{ id: string; findings: string }>;
    expect(queue.map((c) => c.id)).toEqual(["nav:links:/", "nav:links:/sobre"]);
    const details = queue.map((c) => {
      const [file, id] = c.findings.split(/#(.*)/s) as [string, string];
      return json(file).issues.find((i: { id: string }) => i.id === id)?.details as string;
    });
    // The first card keeps its file with the new route, and takes the other file of its page.
    expect(details[0]).toContain(`- ${HEADER}: /blog, /sobre`);
    expect(details[0]).toContain(`- ${CARD}: /sobre`);
    expect(details[1]).toContain(`- ${FOOTER}: /sobre`);
    expect(details[1]).not.toContain(HEADER);
  });

  it("a card that is done holds no file: the next visit files it again", async () => {
    await run(agent(result()));
    const state = json("migration.json");
    state.queue[0].status = "done";
    put(join(r.dir, "migration.json"), { ...state, round: 1 });
    setPlan([...json("migration-plan.json").pages, { path: "/sobre", kind: "other" }]);
    const routes = [...ROUTES, { path: "/sobre", mode: "spa", reason: "content" }];
    const links = [{ file: HEADER, to: ["/sobre"], page: "/" }];
    expect(await run(agent(result({ routes, links })))).toMatchObject({
      cards: ["nav:links:/@r1"],
    });
    const [only, ...rest] = json("qa/nav-strategy/findings.json").issues;
    expect(rest).toEqual([]);
    expect(only.details).toContain(`- ${HEADER}: /sobre`);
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

describe("the nav-strategy phase, keeping the source's navigation", () => {
  const CARD = "src/components/Card.tsx";
  const reading = (path: string, mode: string | null) => ({
    ...{ path, kind: "x", mode, reason: `clicked ${path}` },
  });
  const MEASURED = { routes: [reading("/", "spa"), reading("/blog", "reload")] };
  // The agent's own idea of the modes is there on purpose: nothing of it may be read.
  const answer = (over: Record<string, unknown> = {}) =>
    result({ links: [], reloads: [{ file: CARD, to: ["/blog"], page: "/" }], ...over });

  beforeEach(() => {
    // Confirmed before the setting existed: the default holds.
    setState({ autonomy: { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" } });
    commit({ [CARD]: '<><a href="/">home</a><ProductLink to="/blog">Blog</ProductLink></>\n' });
  });

  it("records what production does, and files the links that go either way", async () => {
    const links = [{ file: CARD, to: ["/"], page: "/blog" }];
    const a = agent(answer({ links }), 0, MEASURED);
    expect(await run(a)).toMatchObject({
      ...{ status: "decided", by: "source", spa: 1, reload: 1 },
      cards: ["nav:links:/blog", "nav:reloads:/"],
    });
    expect(a.measured[0]).toEqual(expect.arrayContaining(["--url", "https://shop.example.com"]));
    expect(json("migration-plan.json").pages[1].navigation).toEqual({
      ...{ mode: "reload", reason: "as production: clicked /blog" },
    });
    const prompt = a.seen[0]?.prompt ?? "";
    expect(prompt).toContain('"template":"/:slug","mode":"reload"}');
    expect(prompt).not.toContain("heuristics of your agent file.");
    const issues = json("qa/nav-strategy/findings.json").issues;
    expect(issues[1].details).toContain("load the document again on production");
  });

  it("a route no page links to loads as any address does, and nobody is asked", async () => {
    const none = { ...reading("/blog", null), reason: "no link to it on the 2 page(s) opened" };
    const a = agent(answer({ links: [{ file: CARD, to: ["/"], page: "/blog" }] }), 0, {
      routes: [reading("/", "spa"), { ...none, unlinked: true }],
    });
    expect(await run(a)).toMatchObject({ status: "decided", by: "source", spa: 1, reload: 1 });
    expect(json("migration-plan.json").pages[1].navigation).toEqual({
      ...{ mode: "reload", reason: "production: no link to it on the 2 page(s) opened" },
    });
    expect(readQuestions(r.dir)).toEqual([]);
  });

  it.each([
    [
      "holds no client-side link",
      {
        reloads: [{ file: HEADER, to: ["/blog"], page: "/" }],
        nothingToChange: "the anchors are right",
      },
    ],
    [
      "not a reload route",
      { reloads: [{ file: CARD, to: ["/"], page: "/" }], nothingToChange: "the anchors are right" },
    ],
    ["does not say why", {}],
  ])("refuses links that do not hold (%s)", async (why, over) => {
    const out = await run(agent(answer(over), 0, MEASURED));
    expect(out).toMatchObject({ status: "failed", reason: expect.stringContaining(why) });
    expect(nav()).toEqual(NONE);
  });

  it("asks one question for what nobody could measure, and never clicks production again for it", async () => {
    const some = { routes: [reading("/", null), reading("/blog", null)] };
    const a = agent(answer(), 0, some);
    expect((await run(a)).status).toBe("waiting");
    expect((await run(a)).status).toBe("waiting");
    expect(a.dispatch).not.toHaveBeenCalled();
    expect(nav()).toEqual(NONE);
    const qs = () => readQuestions(r.dir);
    expect(qs().length).toBe(1);
    expect(qs()[0]).toMatchObject({ routes: ["/", "/blog"] });
    expect(qs()[0]?.question).toContain("/, /blog.");
    const say = (text: string) =>
      answerQuestion(r.dir, qs().at(-1)?.id as string, text, { by: "owner", via: "cli" });
    // An answer that leaves one out is asked again, not guessed, and only for that one.
    say("/=reload");
    expect((await run(a)).status).toBe("waiting");
    expect(qs().length).toBe(2);
    expect(qs()[1]).toMatchObject({ routes: ["/blog"] });
    say("/blog=reload");
    const out = await run(agent(answer({ nothingToChange: "the anchors are right" })));
    expect(out).toMatchObject({ status: "decided", spa: 0, reload: 2 });
    expect(a.measured.length).toBe(1);
  });

  /** Asked until there is a mode for every route; `answers` are the owner's, in order. */
  async function asking(paths: string[], answers: string[]) {
    const a = agent("", 0, { routes: paths.map((p) => reading(p, null)) });
    const o = {
      ...{ dir: r.dir, prodUrl: "https://shop.example.com" },
      pages: paths.map((path) => ({ path, kind: "other" })) as never,
      signal: new AbortController().signal,
    };
    for (const text of answers) {
      const m = await sourceModes(o, a.deps);
      if ("modes" in m) return m;
      const q = readQuestions(r.dir).at(-1);
      expect(q?.question?.length).toBeLessThanOrEqual(2_000);
      answerQuestion(r.dir, String(q?.id), text, { by: "owner", via: "cli" });
    }
    return sourceModes(o, a.deps);
  }

  it.each([
    [
      ["/a=spa", "/b=reload"],
      ["spa", "reload"],
    ],
    [
      ["/a=spa", "reload"],
      ["spa", "reload"],
    ],
    // What is written out again is a correction.
    [
      ["/a=spa", "/a=reload, /b=spa"],
      ["reload", "spa"],
    ],
  ])("keeps what each answer said (%j)", async (answers, modes) => {
    const m = await asking(["/a", "/b"], answers);
    expect(m).toMatchObject({ modes: modes.map((mode) => ({ mode })) });
    expect(readQuestions(r.dir).length).toBe(2);
  });

  it("one word decides only the routes its question listed, and the rest are asked next", async () => {
    const paths = Array.from(
      { length: 40 },
      (_, i) => `/department-${i}/${"category-".repeat(6)}${i}`,
    );
    expect(await asking(paths, ["reload"])).toHaveProperty("waiting");
    const [one, two] = readQuestions(r.dir);
    const listed = one?.routes ?? [];
    expect(listed.length).toBeGreaterThan(5);
    expect(listed.length).toBeLessThan(40);
    for (const p of listed) expect(one?.question).toContain(p);
    expect(one?.question).toContain(`${40 - listed.length} more route(s)`);
    expect(two?.routes?.[0]).toBe(paths[listed.length]);
    // The first answer was complete for what it was asked.
    expect(two?.question).not.toContain("does not say it");
    const all = (await asking(paths, ["spa", "spa", "spa"])) as { modes: { mode: string }[] };
    expect(all.modes.map((x) => x.mode)).toEqual(
      paths.map((_, i) => (i < listed.length ? "reload" : "spa")),
    );
  });

  it("reads a question from before the routes were kept by the ones it showed", async () => {
    parkQuestion(r.dir, {
      code: "agent",
      ...{ kind: "judgement", phase: "nav-strategy", applied: "blocked" },
      blocks: "nav-strategy: unmeasured routes",
      question: "Nobody could measure it: /a (no link). Answer",
    });
    answerQuestion(r.dir, String(readQuestions(r.dir)[0]?.id), "spa", { by: "o", via: "cli" });
    expect(await asking(["/a", "/a/b"], [])).toHaveProperty("waiting");
    expect(readQuestions(r.dir)[1]).toMatchObject({ routes: ["/a/b"] });
  });

  it("does not measure what the owner recorded, and fails when production was not measured", async () => {
    setPlan([
      { path: "/", kind: "home", navigation: { mode: "reload", reason: "the owner's" } },
      { path: "/blog", kind: "other" },
    ]);
    const a = agent(answer({ nothingToChange: "none" }), 0, {
      routes: [reading("/", "spa"), reading("/blog", "reload")],
    });
    expect(await run(a)).toMatchObject({ status: "decided", spa: 0, reload: 2 });
    setPlan([
      { path: "/", kind: "home" },
      { path: "/new", kind: "other" },
    ]);
    const none = agent(answer(), 0, { error: "no page could be opened" });
    expect(await run(none)).toMatchObject({
      ...{ status: "failed", reason: expect.stringContaining("no page could be opened") },
    });
    expect(none.dispatch).not.toHaveBeenCalled();
  });

  it("still looks at the links when the plan step recorded every mode, and only once", async () => {
    const navigation = { mode: "reload", reason: "as production: clicked" };
    setPlan([
      { path: "/", kind: "home", navigation },
      { path: "/blog", kind: "other", navigation },
    ]);
    const a = agent(answer());
    expect(await run(a)).toMatchObject({ status: "decided", cards: ["nav:reloads:/"] });
    expect(await run(a)).toMatchObject({ status: "decided", cards: [] });
    expect(a.dispatch).toHaveBeenCalledTimes(1);
    expect(a.measured).toEqual([]);
  });

  describe("when the plan grew with a route whose mode is already recorded", () => {
    const navigation = { mode: "reload", reason: "as production: clicked" };
    const grow = (...paths: string[]) =>
      setPlan(paths.map((path) => ({ path, kind: "other", navigation })));

    it("looks at the links again, once per growth", async () => {
      const a = agent(answer());
      grow("/", "/blog");
      expect(await run(a)).toMatchObject({ checked: ["/", "/blog"] });
      expect(await run(a)).not.toHaveProperty("checked");
      grow("/", "/blog", "/about");
      expect(await run(a)).toMatchObject({ status: "decided", checked: ["/", "/blog", "/about"] });
      expect(a.dispatch).toHaveBeenCalledTimes(2);
      expect(a.seen[1]?.prompt).toContain('"/about"');
      await run(a);
      // A smaller plan has no route nobody looked at.
      grow("/", "/about");
      await run(a);
      expect(a.dispatch).toHaveBeenCalledTimes(2);
    });

    it("looks once more after an end from before the routes were kept, never for ever", async () => {
      emitEvent(r.dir, "nav-strategy-end", { status: "decided", spa: 0, reload: 2, cards: [] });
      grow("/", "/blog");
      const a = agent(answer());
      for (let i = 0; i < 3; i++) expect((await run(a)).status).toBe("decided");
      expect(a.dispatch).toHaveBeenCalledTimes(1);
    });

    it("does so with navigation: decide too, but asks nobody when the owner recorded it all", async () => {
      setState();
      grow("/", "/blog");
      const a = agent(answer({ links: [], reloads: [], nothingToChange: "they are right" }));
      await run(a);
      expect(a.dispatch).not.toHaveBeenCalled();
      emitEvent(r.dir, "nav-strategy-end", { status: "decided", checked: ["/"] });
      const routes = ["/", "/blog"].map((path) => ({ path, mode: "reload", reason: "x" }));
      const b = agent(result({ routes, links: [], nothingToChange: "they are right" }));
      expect(await run(b)).toMatchObject({ status: "decided", checked: ["/", "/blog"] });
      expect(b.dispatch).toHaveBeenCalledTimes(1);
    });
  });

  it("lets the agent decide when there is no live site to keep, and says so", async () => {
    setState({
      autonomy: { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
      source: { kind: "design" },
    });
    const a = agent(result());
    expect(await run(a)).toMatchObject({
      ...{ status: "decided", by: "agent", reason: expect.stringContaining("no live site") },
    });
    expect(a.measured).toEqual([]);
  });
});

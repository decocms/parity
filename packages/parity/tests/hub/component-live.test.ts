import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IDLE_MS,
  LIVE_KEY,
  SITE,
  type LiveDeps,
  type LiveSession,
  blockProps,
  liveBranch,
  liveReset,
  liveSay,
  liveStart,
  liveStop,
  liveTick,
  liveView,
  mount,
} from "../../src/hub/component-live.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { PreviewAnswer } from "../../src/hub/preview-run.ts";
import { componentBranch } from "../../src/hub/worker.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { waitFor } from "../helpers/wait-for.ts";

const MAIN = "parity/migration";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function fixture(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      target: { platform: "faststore-deco-file", branch: MAIN },
      conventions: { packageManager: "npm" },
      source: { prodUrl: "https://shop.example.com" },
    }),
  );
  writeFileSync(
    join(dir, "migration-plan.json"),
    JSON.stringify({
      ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
      source: { kind: "live-only", label: "x", dir: null, notes: [] },
      target: { name: "faststore-deco-file" },
      pages: [
        { path: "/", kind: "home", status: "code", components: ["AcmeHeader", "AcmeNewsletter"] },
      ],
      components: ["AcmeHeader", "AcmeNewsletter"].map((name) => ({
        ...{ name, role: "x", scope: "global", origin: "both", status: "done" },
        selector: name === "AcmeHeader" ? "header" : "#newsletter",
      })),
    }),
  );
}

/** A preview the test answers by hand, and a record that reads as ours (this process, in its own cwd). */
function rig(dir: string, over: Partial<LiveDeps> = {}) {
  let t = 1_000_000;
  const calls: string[] = [];
  const stops: string[] = [];
  const answers: ((a: PreviewAnswer) => void)[] = [];
  const deps: LiveDeps = {
    repoDir: dir,
    now: () => t,
    remote: async (b) => (b === MAIN ? SHA_A : null),
    room: () => ({ ok: true }),
    probe: async () => 404,
    stop: async (_d, key) => {
      stops.push(key);
    },
    ensure: (d, o) => {
      calls.push(`${o.key}@${o.sha}`);
      return new Promise<PreviewAnswer>((ok) =>
        answers.push((a) => {
          if ("url" in a)
            writeFileSync(
              join(d, "previews.json"),
              JSON.stringify({
                previews: [
                  {
                    key: LIVE_KEY,
                    kind: "live",
                    sha: o.sha,
                    url: a.url,
                    port: 1,
                    pid: process.pid,
                    cwd: process.cwd(),
                    log: join(d, "x.log"),
                    at: "",
                  },
                ],
              }),
            );
          ok(a);
        }),
      );
    },
    ...over,
  };
  return {
    deps,
    calls,
    stops,
    answer: (a: PreviewAnswer) => answers.shift()?.(a),
    pending: () => answers.length,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const up = (sha = SHA_A): PreviewAnswer => ({
  url: "http://127.0.0.1:4999",
  sha,
  log: "",
  reused: false,
});
const live = (dir: string, c = "AcmeHeader") => liveView(dir, c).live;

describe("the live preview of a finished component", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("live-");
    dir = join(tmp.path, ".parity");
    fixture(dir);
    liveReset();
  });
  afterEach(() => {
    liveReset();
    tmp.cleanup();
  });

  it("starts, says it is starting, and is up on the preview's address with how long it took", async () => {
    const r = rig(dir);
    const got = await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    expect(got).toMatchObject({
      ok: true,
      live: { live: { state: "starting", branch: MAIN, sha: SHA_A } },
    });
    expect(live(dir)).toMatchObject({ state: "starting", phase: "checkout" });
    r.advance(65_000);
    r.answer(up());
    await waitFor(() => live(dir)?.state === "up");
    expect(live(dir)).toMatchObject({ state: "up", url: "http://127.0.0.1:4999", by: "ana" });
    expect(
      readEvents(dir)
        .filter((e) => e.type === "component-live")
        .map((e) => [e.state, e.ms]),
    ).toEqual([
      ["starting", undefined],
      ["up", 65_000],
    ]);
    expect(liveView(dir, "AcmeHeader").lastMs).toBe(65_000);
  });

  it("a page is seen on the migration's branch, whole, and the same person gets the newer commit", async () => {
    const r = rig(dir);
    expect(await liveStart(dir, { component: SITE, by: "ana" }, r.deps)).toMatchObject({ ok: true });
    expect(readEvents(dir).find((e) => e.type === "component-live")).toMatchObject({ branch: MAIN, sha: SHA_A });
    r.answer(up());
    await waitFor(() => live(dir)?.state === "up");
    // The branch moved while ana looked: for bia ana is there, for ana it is her own screen.
    r.deps.remote = async (b) => (b === MAIN ? SHA_B : null);
    expect(await liveStart(dir, { component: SITE, by: "bia" }, r.deps)).toMatchObject({
      code: "busy",
      error: expect.stringMatching(/ana is looking at the site \(/),
    });
    expect(await liveStart(dir, { component: SITE, by: "ana" }, r.deps)).toMatchObject({ ok: true });
    expect(r.calls).toEqual([`${LIVE_KEY}@${SHA_A}`, `${LIVE_KEY}@${SHA_B}`]);
  });

  it("two people on the same commit share one preview; another commit waits for the first person to leave", async () => {
    const r = rig(dir);
    await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    // Same commit, another component: the same server shows it.
    const second = await liveStart(dir, { component: "AcmeNewsletter", by: "bia" }, r.deps);
    expect(second).toMatchObject({ ok: true });
    expect(r.calls).toEqual([`${LIVE_KEY}@${SHA_A}`]);
    r.answer(up());
    await waitFor(() => live(dir)?.state === "up");
    // The branch moved: another commit, while ana still looks.
    r.deps.remote = async (b) => (b === MAIN ? SHA_B : null);
    const busy = await liveStart(dir, { component: "AcmeHeader", by: "bia" }, r.deps);
    expect(busy).toMatchObject({
      status: 409,
      code: "busy",
      error: expect.stringMatching(/ana is looking at AcmeHeader/),
    });
    expect(r.calls).toHaveLength(1);
    // Once nobody looked for the idle time, the new commit replaces it.
    r.advance(IDLE_MS + 1);
    const next = await liveStart(dir, { component: "AcmeHeader", by: "bia" }, r.deps);
    expect(next).toMatchObject({ ok: true });
    expect(r.stops).toEqual([LIVE_KEY]);
    expect(r.calls).toEqual([`${LIVE_KEY}@${SHA_A}`, `${LIVE_KEY}@${SHA_B}`]);
  });

  it("stays up while a screen looks, and stops by itself some minutes after the last look", async () => {
    const r = rig(dir);
    await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    r.answer(up());
    await waitFor(() => live(dir)?.state === "up");
    for (let i = 0; i < 4; i++) {
      r.advance(IDLE_MS - 1_000);
      liveView(dir, "AcmeHeader", { looking: true });
      await liveTick();
    }
    expect(live(dir)?.state).toBe("up");
    expect(r.stops).toEqual([]);
    // A read that is not a screen looking (the card, the MCP) does not keep it.
    r.advance(IDLE_MS - 1_000);
    liveView(dir, "AcmeHeader");
    r.advance(2_000);
    await liveTick();
    expect(live(dir)).toMatchObject({ state: "stopped", why: "idle" });
    expect(r.stops).toEqual([LIVE_KEY]);
    expect(
      readEvents(dir)
        .filter((e) => e.type === "component-live")
        .at(-1),
    ).toMatchObject({ state: "stopped", why: "idle" });
  });

  it("with no room it says so and starts nothing; asked to wait, it starts when room comes back", async () => {
    let room = false;
    const r = rig(dir, { room: () => (room ? { ok: true } : { ok: false, limitedBy: "memory" }) });
    const got = await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    expect(got).toMatchObject({
      ok: true,
      live: { live: { state: "no-room", why: "no-room", limitedBy: "memory" } },
    });
    expect(r.calls).toEqual([]);
    await liveStart(dir, { component: "AcmeHeader", by: "ana", wait: true }, r.deps);
    expect(live(dir)?.state).toBe("waiting");
    await liveTick();
    expect(r.calls).toEqual([]);
    room = true;
    liveView(dir, "AcmeHeader", { looking: true });
    await liveTick();
    expect(live(dir)?.state).toBe("starting");
    expect(r.calls).toEqual([`${LIVE_KEY}@${SHA_A}`]);
  });

  it("a build that fails says so with its log's end, and stops nothing it did not start", async () => {
    const r = rig(dir);
    await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    r.answer({ failed: "`npm run build` exited 1 at aaaaaaaa:\nboom", log: "" });
    await waitFor(() => live(dir)?.state === "failed");
    expect(live(dir)).toMatchObject({ why: "build-failed", detail: expect.stringMatching(/boom/) });
    expect(await liveStop(dir)).toBe(true);
    expect(r.stops).toEqual([]);
  });

  it("borrows the loop's preview of the migration branch at the same commit, and never stops it", async () => {
    const r = rig(dir);
    writeFileSync(
      join(dir, "previews.json"),
      JSON.stringify({
        previews: [
          {
            key: `branch:${MAIN}`,
            kind: "branch",
            sha: SHA_A,
            url: "http://127.0.0.1:4888",
            port: 1,
            pid: process.pid,
            cwd: process.cwd(),
            log: "",
            at: "",
          },
        ],
      }),
    );
    const got = await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    expect(got).toMatchObject({
      live: { live: { state: "up", url: "http://127.0.0.1:4888", borrowed: true } },
    });
    expect(r.calls).toEqual([]);
    await liveStop(dir);
    expect(r.stops).toEqual([]);
  });

  it("an agent that needed the room took it: the screen says so instead of showing a dead frame", async () => {
    const r = rig(dir);
    await liveStart(dir, { component: "AcmeHeader", by: "ana" }, r.deps);
    r.answer(up());
    await waitFor(() => live(dir)?.state === "up");
    // What preview-run.ts does for an agent with no room: the event, then the record goes.
    writeFileSync(
      join(dir, "events.jsonl"),
      `${readFileSync(join(dir, "events.jsonl"), "utf8")}${JSON.stringify({ ts: new Date().toISOString(), type: "component-live", state: "stopped", why: "agent-needed" })}\n`,
    );
    writeFileSync(join(dir, "previews.json"), JSON.stringify({ previews: [] }));
    expect(live(dir)).toMatchObject({ state: "stopped", why: "agent-needed" });
  });

  it("refuses a component the plan does not have", async () => {
    const r = rig(dir);
    expect(await liveStart(dir, { component: "Nope", by: "ana" }, r.deps)).toMatchObject({
      status: 404,
    });
    expect(r.calls).toEqual([]);
  });
});

describe("which commit the component is shown at", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("live-branch-");
    dir = join(tmp.path, ".parity");
    fixture(dir);
  });
  afterEach(() => tmp.cleanup());
  const ev = (type: string, data: object) =>
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), type, ...data })}\n`,
      { flag: "a" },
    );
  const remote = (has: string[]) => async (b: string) => (has.includes(b) ? SHA_A : null);

  it("before the batch is merged: its own port branch, then the batch's once it landed; after: the migration's", async () => {
    ev("port-batch", { batch: "port-1", branch: "parity/port-1" });
    const own = componentBranch({ branch: "parity/port-1" }, "AcmeHeader");
    const all = remote([MAIN, "parity/port-1", own]);
    expect(await liveBranch(dir, "AcmeHeader", all)).toMatchObject({ branch: own });
    ev("port-end", { batch: "port-1", step: "land", outcome: "ok", component: "AcmeHeader" });
    expect(await liveBranch(dir, "AcmeHeader", all)).toMatchObject({ branch: "parity/port-1" });
    ev("port-merged", { batch: "port-1", pr: 3 });
    expect(await liveBranch(dir, "AcmeHeader", all)).toMatchObject({ branch: MAIN });
  });

  it("a port branch that is not on the remote falls back to the migration's; no branch at all is null", async () => {
    ev("port-batch", { batch: "port-1", branch: "parity/port-1" });
    expect(await liveBranch(dir, "AcmeHeader", remote([MAIN]))).toMatchObject({ branch: MAIN });
    expect(await liveBranch(dir, "AcmeHeader", remote([]))).toBeNull();
  });
});

describe("how the component is mounted", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("live-bench-");
  });
  afterEach(() => tmp.cleanup());
  const session = (cwd: string): LiveSession => ({
    ...{ state: "up", component: "AcmeNewsletter", branch: MAIN, sha: SHA_A, by: "ana" },
    ...{ startedAt: 0, lastSeen: 0, url: "http://127.0.0.1:4999", cwd },
  });
  const blocks = (files: Record<string, unknown>) => {
    mkdirSync(join(tmp.path, ".deco", "blocks"), { recursive: true });
    for (const [f, v] of Object.entries(files))
      writeFileSync(join(tmp.path, ".deco", "blocks", f), JSON.stringify(v));
  };
  const saved = { title: "Receba ofertas", placeholder: "Seu e-mail", cta: "Assinar" };

  it("with the bench route, it mounts the component alone with the CMS block the port wrote", async () => {
    blocks({
      "pages-home.json": {
        sections: [
          { __resolveType: "site/sections/AcmeHeader.tsx", logo: "x" },
          { __resolveType: "site/sections/AcmeNewsletter.tsx", ...saved },
        ],
      },
    });
    const asked: string[] = [];
    const got = await mount({} as never, session(tmp.path), "AcmeNewsletter", {
      probe: async (u) => {
        asked.push(u);
        return 200;
      },
    });
    expect(got.mode).toBe("bench");
    const u = new URL(asked[0] as string);
    expect(u.pathname).toBe("/__parity/bench");
    expect(u.searchParams.get("component")).toBe("AcmeNewsletter");
    expect(
      JSON.parse(Buffer.from(u.searchParams.get("props") as string, "base64").toString()),
    ).toEqual(saved);
  });

  it("without the route, the page it is on, said as such", async () => {
    blocks({
      "pages-home.json": {
        sections: [{ __resolveType: "site/sections/AcmeNewsletter.tsx", ...saved }],
      },
    });
    const got = await mount({} as never, session(tmp.path), "AcmeNewsletter", {
      probe: async () => 404,
    });
    expect(got).toEqual({ mode: "page", why: "no-route", status: 404 });
  });

  it("never mounts it with empty props: with no block of it, the page, and the route is not even asked", async () => {
    blocks({
      "pages-home.json": { sections: [{ __resolveType: "site/sections/AcmeHeader.tsx" }] },
    });
    let asked = 0;
    const got = await mount({} as never, session(tmp.path), "AcmeNewsletter", {
      probe: async () => {
        asked++;
        return 200;
      },
    });
    expect(got).toEqual({ mode: "page", why: "no-block" });
    expect(asked).toBe(0);
    expect(blockProps(join(tmp.path, "none"), "AcmeNewsletter")).toBeNull();
  });

  it("a name is matched whole: AcmeNewsletterPopup is not AcmeNewsletter", () => {
    blocks({
      "a.json": {
        s: [
          { __resolveType: "site/sections/AcmeNewsletterPopup.tsx", x: 1 },
          { __resolveType: "site/sections/AcmeNewsletter.tsx", x: 2 },
        ],
      },
    });
    expect(blockProps(tmp.path, "AcmeNewsletter")).toEqual({ x: 2 });
  });
});

describe("what a person says on the live screen", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("live-say-");
    dir = join(tmp.path, ".parity");
    fixture(dir);
  });
  afterEach(() => tmp.cleanup());
  const inbox = () => {
    try {
      return readFileSync(join(dir, "inbox.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };

  it("a problem becomes the comment a card's would, with the width and the commit it was seen at", () => {
    const r = liveSay(dir, {
      component: "AcmeNewsletter",
      verdict: "problem",
      text: "O botão não envia",
      width: 390,
      sha: SHA_A,
      page: "/",
      by: "ana",
    });
    expect(r).toMatchObject({ ok: true, task: expect.any(String) });
    const lines = inbox();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: "comment",
      component: "AcmeNewsletter",
      side: "cand",
      viewport: "390px",
      selector: "#newsletter",
      page: "/",
      text: expect.stringMatching(/O botão não envia[\s\S]*390 px wide, commit aaaaaaaa/),
    });
    expect(readEvents(dir).find((e) => e.type === "component-live-said")).toMatchObject({
      verdict: "problem",
      task: lines[0].id,
      by: "ana",
    });
  });

  it("'Está certo' is recorded and hands the run nothing: it approves nothing in the QA's place", () => {
    expect(
      liveSay(dir, { component: "AcmeNewsletter", verdict: "ok", width: 1440, by: "ana" }),
    ).toEqual({ ok: true });
    expect(inbox()).toEqual([]);
    expect(readEvents(dir).filter((e) => e.type === "component-live-said")).toMatchObject([
      { verdict: "ok", width: 1440 },
    ]);
    expect(readEvents(dir).some((e) => /approv|qa-/.test(e.type))).toBe(false);
  });

  it("a problem with nothing said is refused", () => {
    expect(
      liveSay(dir, { component: "AcmeNewsletter", verdict: "problem", text: "  ", by: "ana" }),
    ).toMatchObject({ status: 400 });
    expect(inbox()).toEqual([]);
  });
});

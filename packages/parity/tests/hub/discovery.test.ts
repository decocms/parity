import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { lastDiscovery, readScoutAnswer, runDiscovery } from "../../src/hub/discovery.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { INIT, failure, fakeSdk, git, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let r: ReturnType<typeof rig>;
let source: string;
const CONFIRMED = {
  mode: "autonomous",
  confirmedAt: "2026-12-30T10:00:00.000Z",
  confirmedBy: { who: "ana", at: "2026-12-30T10:00:00.000Z" },
};

beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig();
  // The source checkout the launcher cloned: one commit, clean.
  source = join(r.path, "source-store");
  mkdirSync(source);
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  writeFileSync(join(source, "deno.json"), "{}\n");
  git(source, "add", "-A");
  git(source, "-c", "user.email=qa@example.com", "-c", "user.name=qa", "commit", "-qm", "cut");
  setup();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

function setup(
  state: Record<string, unknown> = { phase: "discovery", autonomy: CONFIRMED },
  intake?: Record<string, unknown>,
) {
  writeFileSync(join(r.dir, "migration.json"), JSON.stringify(state));
  writeFileSync(
    join(r.dir, "intake.json"),
    JSON.stringify(
      intake ?? {
        site: { prodUrl: "https://www.example.com" },
        source: { codeAccess: "repo", repo: "acme/store", dir: source },
        target: { id: "tanstack-deco" },
      },
    ),
  );
}
const state = () => JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));
const answer = (over: Record<string, unknown> = {}, src: Record<string, unknown> = {}) =>
  `Mapped.\nPARITY_RESULT: ${JSON.stringify({
    refsUsed: [],
    source: {
      kind: "deco-fresh",
      dir: source,
      prodUrl: "https://www.example.com",
      liveKind: "deco-fresh",
      confidence: "high",
      evidence: ["_frsh in the HTML", "deno.json"],
      searched: [source],
      ...src,
    },
    siteProfile: "commerce",
    routes: null,
    ...over,
  })}`;
const scout = (text: string) => fakeSdk([INIT, success({ result: text })]);
const run = (sdk: ReturnType<typeof fakeSdk>) =>
  runDiscovery({ dir: r.dir, cwd: r.work }, sdk.deps);

describe("discovery in the hub", () => {
  it("does not start without a confirmed contract, and dispatches nothing", async () => {
    setup({ phase: "discovery" });
    const sdk = scout(answer());
    const out = await run(sdk);
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not confirmed"),
    });
    expect(sdk.seen).toHaveLength(0);
    expect(lastDiscovery(readEvents(r.dir))).toMatchObject({ status: "failed" });
  });

  it("dispatches scout and records the source, its cut commit and the scope's profile", async () => {
    const sdk = scout(answer());
    const out = await run(sdk);
    expect(out).toMatchObject({ status: "discovered" });
    expect(sdk.seen).toHaveLength(1);
    // The instructions come from the skill file, with the migration's facts in their slots.
    expect(String(sdk.seen[0]?.prompt)).toContain("full-discovery");
    expect(String(sdk.seen[0]?.prompt)).toContain(source);
    const s = state();
    expect(s.source).toMatchObject({
      prodUrl: "https://www.example.com",
      kind: "deco-fresh",
      liveKind: "deco-fresh",
      repo: source,
      confirmed: "repo",
      searched: [source],
      snapshot: { sha: git(source, "rev-parse", "HEAD"), branch: "main", dirty: false },
    });
    expect(s.siteProfile).toBe("commerce");
    expect(s.provenance).toMatchObject({ source: "intake", siteProfile: "detected" });
    // A commerce scope with no milestones of its own keeps the default purchase journey, and records nothing.
    expect(s.milestones).toBeUndefined();
    expect(s.autonomy).toEqual(CONFIRMED);
    const ev = readEvents(r.dir);
    expect(ev.filter((e) => e.type === "discovery-end")).toEqual([
      expect.objectContaining({
        status: "discovered",
        dispatch: out.status === "discovered" ? out.dispatchId : "",
      }),
    ]);
    expect(ev.filter((e) => e.type === "agent-start" && e.agent === "parity:scout")).toHaveLength(
      1,
    );
  });

  it("keeps every decision already recorded: the snapshot, the profile, the milestones, the routes", async () => {
    const snapshot = {
      sha: "a".repeat(40),
      branch: "main",
      recordedAt: "2026-01-01T00:00:00Z",
      dirty: false,
    };
    const milestones = [{ id: "blog", name: "Blog", pages: ["/blog"], flows: [] }];
    setup({
      phase: "discovery",
      autonomy: CONFIRMED,
      source: { confirmed: "repo", repo: source, snapshot, kind: "deco-fresh" },
      siteProfile: "content",
      milestones,
    });
    writeFileSync(join(r.dir, "routes.json"), JSON.stringify({ allow: ["/blog/**"], deny: [] }));
    git(
      source,
      "-c",
      "user.email=qa@example.com",
      "-c",
      "user.name=qa",
      "commit",
      "-qm",
      "later",
      "--allow-empty",
    );
    const out = await run(scout(answer({ routes: { allow: ["/other/**"] } }, { kind: "vtex-io" })));
    expect(out).toMatchObject({
      status: "discovered",
      kept: expect.arrayContaining([
        "source.snapshot",
        "source.kind",
        "siteProfile",
        "milestones",
        "routes",
      ]),
    });
    const s = state();
    expect(s.source.snapshot).toEqual(snapshot);
    expect(s.source.kind).toBe("deco-fresh");
    expect(s.siteProfile).toBe("content");
    expect(s.milestones).toEqual(milestones);
    expect(JSON.parse(readFileSync(join(r.dir, "routes.json"), "utf8")).allow).toEqual([
      "/blog/**",
    ]);
  });

  it("a content scope records its milestones and its routes, through the routes file's own writer", async () => {
    const milestones = [{ id: "blog", name: "Blog", pages: ["/blog", "/blog/a"], flows: [] }];
    const out = await run(
      scout(
        answer({ siteProfile: "content", milestones, routes: { allow: ["/blog", "/blog/**"] } }),
      ),
    );
    expect(out).toMatchObject({
      status: "discovered",
      recorded: expect.arrayContaining(["milestones", "routes", "siteProfile"]),
    });
    expect(state().milestones).toEqual(milestones);
    expect(JSON.parse(readFileSync(join(r.dir, "routes.json"), "utf8"))).toMatchObject({
      allow: ["/blog", "/blog/**"],
      updatedBy: "discovery",
    });
    expect(readEvents(r.dir).filter((e) => e.type === "routes-changed")).toEqual([
      expect.objectContaining({ by: "discovery" }),
    ]);
  });

  const EMPTY: Array<[string, () => ReturnType<typeof fakeSdk>, RegExp]> = [
    ["no result line", () => scout("I looked around."), /no PARITY_RESULT/],
    ["a result that is not JSON", () => scout("PARITY_RESULT: {nope"), /not JSON/],
    ["an empty result", () => scout("PARITY_RESULT: {}"), /incomplete: source/],
    ["no site profile", () => scout(answer({ siteProfile: undefined })), /incomplete: siteProfile/],
    [
      "a directory nobody can open",
      () => scout(answer({}, { dir: "/nowhere/store" })),
      /does not exist/,
    ],
    [
      "a target named as the source",
      () => scout(answer({}, { dir: "/tmp/store-tanstack" })),
      /migration target/,
    ],
    [
      "found nothing, searched nowhere",
      () => scout(answer({}, { dir: null, searched: [] })),
      /searched nowhere/,
    ],
    ["a kind with no evidence", () => scout(answer({}, { evidence: [] })), /no evidence/],
    ["an empty route list", () => scout(answer({ routes: { allow: [] } })), /routes/],
    [
      "the whole domain as a route list",
      () => scout(answer({ routes: { allow: ["/**"] } })),
      /whole domain/,
    ],
    [
      "a content scope with no milestone",
      () => scout(answer({ siteProfile: "content" })),
      /names no milestone/,
    ],
    [
      "a dispatch that ran out of turns",
      () => fakeSdk([INIT, failure("error_max_turns")]),
      /^scout limited/,
    ],
  ];
  it.each(EMPTY)(
    "an empty or partial answer is a failure with its reason: %s",
    async (_, sdk, why) => {
      const before = JSON.stringify(state());
      const out = await run(sdk());
      expect(out.status).toBe("failed");
      expect(out.status === "failed" && out.reason).toMatch(why);
      expect(JSON.stringify(state())).toBe(before);
      expect(lastDiscovery(readEvents(r.dir))).toMatchObject({
        status: "failed",
        reason: expect.stringMatching(why),
      });
    },
  );
  it("has its table of empty answers", () => expect(EMPTY.length).toBe(12));

  it("the source gate stays the owner's: a repo found when they said there is no code is parked", async () => {
    setup(undefined, {
      site: { prodUrl: "https://www.example.com" },
      source: { codeAccess: "none" },
    });
    const out = await run(scout(answer()));
    expect(out).toMatchObject({
      status: "waiting",
      reason: expect.stringContaining("no source code"),
    });
    expect(state().source).toBeUndefined();
    const q = readQuestions(r.dir).find((x) => out.status === "waiting" && x.id === out.questionId);
    expect(q).toMatchObject({ status: "open", kind: "hard-stop", blocks: "discovery: source" });
    // The run router waits on it by id: the end names it.
    const ends = readEvents(r.dir).filter((e) => e.type === "discovery-end");
    expect(ends.at(-1)).toMatchObject({ status: "waiting", question: q?.id });
    // A live-only store scout found nothing for is the owner's word, recorded as such.
    rmSync(join(r.dir, "questions.jsonl"));
    setup(undefined, {
      site: { prodUrl: "https://www.example.com" },
      source: { codeAccess: "none" },
    });
    const live = await run(
      scout(answer({}, { kind: "vtex-io", dir: null, searched: ["github.com/acme"] })),
    );
    expect(live.status).toBe("discovered");
    expect(state().source).toMatchObject({
      confirmed: "live-only",
      kind: "live-only",
      liveKind: "deco-fresh",
    });
    expect(state().source.snapshot).toBeUndefined();
  });

  it("with no code access, scout searches nothing, and that empty search is the answer, recorded as such (#1078)", async () => {
    setup(undefined, {
      site: { prodUrl: "https://www.example.com" },
      source: { codeAccess: "none" },
    });
    const sdk = scout(
      answer({}, { kind: "vtex-io", liveKind: "vtex-io", dir: null, searched: [] }),
    );
    const out = await run(sdk);
    expect(out, JSON.stringify(out)).toMatchObject({ status: "discovered" });
    const prompt = String(sdk.seen[0]?.prompt);
    expect(prompt).toContain("Do not look for a repository");
    expect(prompt).not.toContain("`find-source` task says");
    expect(state().source).toMatchObject({
      confirmed: "live-only",
      kind: "live-only",
      liveKind: "vtex-io",
      searched: [],
      notSearched: "the owner said there is no code access (codeAccess: none)",
    });
  });

  it("where the owner did not say there is no code, searching nowhere is still refused, and scout is told to search", async () => {
    for (const source of [
      { codeAccess: "repo", repo: "acme/store", dir: join(r.path, "source-store") },
      {},
    ]) {
      setup(undefined, { site: { prodUrl: "https://www.example.com" }, source });
      const sdk = scout(answer({}, { dir: null, searched: [] }));
      const out = await run(sdk);
      expect(out.status === "failed" && out.reason).toMatch(/searched nowhere/);
      expect(String(sdk.seen[0]?.prompt)).toContain("`find-source` task says");
    }
    expect(readScoutAnswer(answer({}, { dir: null, searched: [] }))).toMatchObject({
      reason: expect.stringContaining("searched nowhere"),
    });
    expect(
      readScoutAnswer(answer({}, { dir: null, searched: [] }), { noCode: true }),
    ).toHaveProperty("answer");
  });

  it("the owner's answer to the parked source settles the next discovery, instead of the same question again", async () => {
    const ask = async (reply: string) => {
      setup(undefined, {
        site: { prodUrl: "https://www.example.com" },
        source: { codeAccess: "none" },
      });
      rmSync(join(r.dir, "questions.jsonl"), { force: true });
      const first = await run(scout(answer()));
      if (first.status !== "waiting") throw new Error(`expected a question, got ${first.status}`);
      expect(readQuestions(r.dir).at(-1)?.options).toEqual([source, "live-only"]);
      expect(answerQuestion(r.dir, first.questionId, reply, { by: "owner" }).ok).toBe(true);
      return run(scout(answer()));
    };
    expect((await ask(source)).status).toBe("discovered");
    expect(state().source).toMatchObject({ confirmed: "repo", repo: source, kind: "deco-fresh" });
    expect((await ask("live-only")).status).toBe("discovered");
    expect(state().source).toMatchObject({ confirmed: "live-only", kind: "live-only" });
    expect(state().source.repo).toBeUndefined();
    // A directory that is not there settles nothing: asked again, never guessed.
    expect((await ask(join(source, "gone"))).status).toBe("waiting");
    expect(state().source).toBeUndefined();
  });

  it("a repository only scout named is offered to the owner, never confirmed, and asked once", async () => {
    setup(undefined, { site: { prodUrl: "https://www.example.com" } });
    const sdk = scout(answer());
    const first = await run(sdk);
    expect(first).toMatchObject({ status: "waiting", reason: expect.stringContaining(source) });
    expect(state().source).toBeUndefined();
    const again = await run(scout(answer()));
    expect(again).toMatchObject({
      status: "waiting",
      questionId: first.status === "waiting" && first.questionId,
    });
    expect(again).not.toHaveProperty("dispatchId");
    expect(readQuestions(r.dir)).toHaveLength(1);
  });

  it("never offers the migration's own checkout as its source", async () => {
    setup(
      { phase: "discovery", autonomy: CONFIRMED, target: { dir: source } },
      { site: { prodUrl: "https://www.example.com" } },
    );
    expect((await run(scout(answer()))).status).toBe("waiting");
    expect(readQuestions(r.dir).at(-1)?.options).toEqual(["live-only"]);
  });

  it("a source checkout that is not there is a failure before any dispatch, and records nothing", async () => {
    setup(undefined, {
      site: { prodUrl: "https://www.example.com" },
      source: { codeAccess: "repo", repo: "acme/store", dir: join(source, "gone") },
    });
    const out = await run(scout(answer()));
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("does not exist"),
    });
    expect(out).not.toHaveProperty("dispatchId");
    expect(state().source).toBeUndefined();
  });

  it("scout's production address is never recorded: a design with no legacy site has none", async () => {
    setup(undefined, {
      site: {},
      source: { design: { file: "/tmp/store.fig", mode: "new-site" } },
    });
    const out = await run(scout(answer({}, { dir: null, prodUrl: "http://169.254.169.254/" })));
    expect(out).toMatchObject({ status: "discovered" });
    expect(state().source).toMatchObject({ confirmed: "design" });
    expect(state().source.prodUrl).toBeUndefined();
  });

  it("reads only the last result line, and refuses a relative directory", () => {
    expect(readScoutAnswer(`PARITY_RESULT: {"x":1}\n${answer()}`)).toHaveProperty("answer");
    expect(readScoutAnswer(answer({}, { dir: "store" }))).toEqual({
      reason: expect.stringContaining("not absolute"),
    });
  });
});

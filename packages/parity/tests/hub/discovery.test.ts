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
    const out = await run(scout(answer({ routes: { allow: ["/**"] } }, { kind: "vtex-io" })));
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
    ["the whole domain as a route list", () => scout(answer({ routes: { allow: [] } })), /routes/],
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
  it("has its table of empty answers", () => expect(EMPTY.length).toBe(11));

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

  it("the owner's answer to the parked source settles the next discovery, instead of the same question again", async () => {
    const ask = async (reply: string) => {
      setup(undefined, {
        site: { prodUrl: "https://www.example.com" },
        source: { codeAccess: "none" },
      });
      rmSync(join(r.dir, "questions.jsonl"), { force: true });
      const first = await run(scout(answer()));
      if (first.status !== "waiting") throw new Error(`expected a question, got ${first.status}`);
      expect(readQuestions(r.dir).at(-1)?.options).toEqual(["use it", "live-only"]);
      expect(answerQuestion(r.dir, first.questionId, reply, { by: "owner" }).ok).toBe(true);
      return run(scout(answer()));
    };
    expect((await ask("use it")).status).toBe("discovered");
    expect(state().source).toMatchObject({ confirmed: "repo", repo: source, kind: "deco-fresh" });
    expect((await ask(source)).status).toBe("discovered");
    expect(state().source).toMatchObject({ confirmed: "repo", repo: source });
    expect((await ask("live-only")).status).toBe("discovered");
    expect(state().source).toMatchObject({ confirmed: "live-only", kind: "live-only" });
    expect(state().source.repo).toBeUndefined();
    // A directory that is not there settles nothing: asked again, never guessed.
    expect((await ask(join(source, "gone"))).status).toBe("waiting");
    expect(state().source).toBeUndefined();
  });

  it("reads only the last result line, and refuses a relative directory", () => {
    expect(readScoutAnswer(`PARITY_RESULT: {"x":1}\n${answer()}`)).toHaveProperty("answer");
    expect(readScoutAnswer(answer({}, { dir: "store" }))).toEqual({
      reason: expect.stringContaining("not absolute"),
    });
  });
});

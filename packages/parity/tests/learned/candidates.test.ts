import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lessonAcceptCommand, lessonCandidatesCommand } from "../../src/commands/lesson.ts";
import { runPageLoop } from "../../src/hub/page-loop.ts";
import { acceptCandidate, readFinished, renderFinished } from "../../src/learned/candidates.ts";
import { readLessons, readLessonsFile } from "../../src/learned/lessons.ts";
import { answerQuestion } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { card, site } from "../hub/page-loop.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

const CAUSE = {
  topic: "cause",
  when: "a ported shelf at www.acme.example.com does not build",
  do: "import Price from src/components/ui, as acme does",
  signature: "src/Shelf.tsx(12,4): TS2307: Cannot find module '~/ui/Price'",
};
const INSTALL = { topic: "install", when: "install fails on a peer", do: "use --legacy-peer-deps" };
const says = (o: object) => `PARITY_RESULT: ${JSON.stringify({ ok: true, ...o })}`;

/** One finished migration, made by the real page loop: a fixer's report, a merge, a measurement at the target. */
let made: ReturnType<typeof site>;
beforeAll(async () => {
  vi.stubEnv("PARITY_HUB_URL", "");
  vi.stubEnv("PARITY_LESSONS_HOME", "");
  vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "");
  made = site({
    queue: [card("C-1")],
    source: { kind: "vtex-io", prodUrl: "https://www.acme.example.com" },
    target: { repo: "acme/acme-storefront", name: "faststore-v4", branch: "trunk" },
  });
  made.agents.fixer?.unshift(() => says({ found: [CAUSE, INSTALL] }));
  made.scores.splice(0, made.scores.length, 100);
  const loop = () => runPageLoop({ dir: made.dir, page: "/" }, made.deps);
  const out = await loop();
  made.github.merged();
  expect(answerQuestion(made.dir, String(out.questions[0]), "done", { by: "user" }).ok).toBe(true);
  expect(await loop()).toMatchObject({ end: "stop", why: "target" });
  // The control: inside the migration, the record proved both.
  expect(readLessons(made.dir).map((l) => l.match?.topic)).toEqual(["cause", "install"]);
  vi.unstubAllEnvs();
}, 60_000);
afterAll(() => made.cleanup());

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  vi.stubEnv("PARITY_LESSONS_HOME", "");
  vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "");
  tmp = makeTmpDir();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  tmp.cleanup();
});

/** A copy of the finished record as another store's migration: its own repo, so its own origin. */
function migration(name: string, edit: (state: Record<string, unknown>) => void = () => {}) {
  const dir = join(tmp.path, name, ".parity");
  cpSync(made.dir, dir, { recursive: true });
  const file = join(dir, "migration.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.target.repo = `${name}/${name}-storefront`;
  state.source.prodUrl = `https://www.${name}.example.com`;
  edit(state);
  writeFileSync(file, JSON.stringify(state));
  return dir;
}
const drop = (dir: string, f: string) => writeFileSync(join(dir, f), "");
/** A record from before the merge time was kept: the card is done with its PR, and says nothing of when. */
const older = (name: string) => {
  const dir = migration(name);
  const file = join(dir, "queue-sync.json");
  const sync = JSON.parse(readFileSync(file, "utf8"));
  for (const c of Object.values(sync.cards) as Array<Record<string, unknown>>) delete c.mergedAt;
  writeFileSync(file, JSON.stringify(sync));
  // Nor the hub's lessons: an older migration never had them.
  drop(dir, "lessons.json");
  return dir;
};
/** Every file under a folder with its bytes: what "read-only" has to leave unchanged. */
const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .map((f) => join(dir, f))
      .filter((f) => statSync(f).isFile())
      .map((f) => [f, readFileSync(f, "utf8")]),
  );

describe("candidates from finished migrations", () => {
  it("one problem in two migrations is one candidate with two proofs, and nothing is written", () => {
    const a = migration("acme");
    const b = migration("store-a");
    const before = [snapshot(a), snapshot(b)];
    const r = readFinished([a, b]);
    expect(r.folders.map((f) => [f.skipped, f.findings])).toEqual([
      [undefined, 2],
      [undefined, 2],
    ]);
    expect(r.candidates).toHaveLength(2);
    const [cause, install] = r.candidates.sort((x, y) => x.topic.localeCompare(y.topic));
    expect(cause).toMatchObject({ topic: "cause", migrations: 2, stack: "vtex-io__faststore-v4" });
    const run = readLessons(made.dir)[0]?.evidence[0]?.run;
    expect(cause?.proofs.map((p) => [p.card, p.pr, p.run])).toEqual([
      ["C-1", "7", run],
      ["C-1", "7", run],
    ]);
    expect(new Set(cause?.proofs.map((p) => p.origin)).size).toBe(2);
    expect(install).toMatchObject({ topic: "install", migrations: 2 });
    expect(r.unproven).toEqual([]);
    expect([snapshot(a), snapshot(b)]).toEqual(before);
  });

  it("ordered by migrations, and says what finding it out cost when the record has it", () => {
    const a = migration("acme");
    const b = migration("store-a");
    // A third migration where only the cause was found.
    const c = migration("store-b");
    const file = join(c, "events.jsonl");
    const kept = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(
        (l) => !(JSON.parse(l).type === "lesson-proposed" && JSON.parse(l).topic === "install"),
      );
    writeFileSync(file, `${kept.join("\n")}\n`);
    drop(c, "lessons.json");
    for (const d of [a, b])
      writeFileSync(
        join(d, "llm-usage.jsonl"),
        `${JSON.stringify({ kind: "agent", card: "C-1+C-9", costUsd: 0.5 })}\n${JSON.stringify({ kind: "agent", card: "C-1", costUsd: 0.25 })}\n`,
      );
    const r = readFinished([a, b, c]);
    expect(r.candidates.map((x) => [x.topic, x.migrations, x.costUsd])).toEqual([
      ["cause", 3, 1.5],
      ["install", 2, 1.5],
    ]);
    expect(renderFinished(r)).toContain("$1.50 spent finding it out");
    expect(renderFinished(r)).toContain("cannot find module ~/ui/price");
  });

  it("the record proves it without the lesson the hub wrote: an older folder with no lessons.json", () => {
    const a = migration("acme");
    const b = migration("store-a");
    for (const d of [a, b]) drop(d, "lessons.json");
    expect(readFinished([a, b]).candidates.map((c) => c.migrations)).toEqual([2, 2]);
  });

  it("a cause or a selector proved in one migration is one store's: left out, and counted", () => {
    const r = readFinished([migration("acme")]);
    expect(r.candidates.map((c) => c.topic)).toEqual(["install"]);
    expect(r.held).toBe(1);
    expect(renderFinished(r)).not.toMatch(/Price|Shelf/);
  });

  it("an older record that lacks a field is not proven, with what it lacks, and never mixed in", () => {
    const r = readFinished([older("acme"), older("store-a")]);
    expect(r.candidates).toEqual([]);
    expect(r.unproven).toHaveLength(2);
    expect(r.unproven[0]?.gaps).toHaveLength(2);
    expect(r.unproven[0]?.gaps[0]?.missing).toEqual(["when its PR was merged"]);
    const text = renderFinished(r);
    expect(text).toContain("Not proven");
    expect(text).toContain("missing when its PR was merged");
    expect(text).not.toContain("Candidate lessons");

    // Proved in one, not in the other: one proof, and the other listed apart.
    const mixed = readFinished([migration("store-b"), older("store-c")]);
    const install = mixed.candidates.find((c) => c.topic === "install");
    expect(install).toMatchObject({ migrations: 1 });
    expect(install?.proofs).toHaveLength(1);
    expect(mixed.unproven.find((u) => u.topic === "install")?.gaps).toHaveLength(1);
  });

  it("a change the record reversed is no candidate", () => {
    const back = (name: string) =>
      migration(name, (state) => {
        (state.queue as unknown[]).push(card("C-1@r1", { status: "deferred", reason: "later" }));
      });
    const r = readFinished([back("acme"), back("store-a")]);
    expect(r.candidates).toEqual([]);
    expect(r.unproven).toEqual([]);
    expect(r.refuted).toBe(4);
  });

  it("says what it read; an empty folder is empty, never 'no lessons'", () => {
    const empty = join(tmp.path, "empty", ".parity");
    mkdirSync(empty, { recursive: true });
    writeFileSync(
      join(empty, "migration.json"),
      JSON.stringify({ source: { kind: "vtex-io" }, target: { name: "faststore-v4" } }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(lessonCandidatesCommand([empty, join(tmp.path, "nowhere")], {})).toBe(2);
    const text = String(log.mock.calls[0]?.[0]);
    expect(text).toContain("folder 1");
    expect(text).toContain("empty: no events and no cards");
    expect(text).toContain("folder 2: not found");
    expect(text).toContain("Nothing was read");
    expect(text).not.toMatch(/no lessons|No candidate/);
    expect(text).not.toContain(tmp.path);

    log.mockClear();
    expect(lessonCandidatesCommand([migration("acme")], {})).toBe(0);
    const read = String(log.mock.calls[0]?.[0]);
    expect(read).toMatch(
      /folder 1 m-[0-9a-f]{10}, vtex-io → faststore-v4: \d+ events, 1 cards, 2 standing findings/,
    );
  });

  it("an organization's migration is not read", () => {
    vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "org_example");
    const r = readFinished([migration("acme")]);
    expect(r.folders[0]?.skipped).toBe("belongs to an organization: not read");
    expect(r.folders[0]?.events).toBe(0);
    expect(r.candidates).toEqual([]);
  });

  it("prints no store: no name, address or path, and the text is framed as data", () => {
    const a = migration("acme");
    const b = migration("store-a");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(lessonCandidatesCommand([a, b], {})).toBe(0);
    expect(lessonCandidatesCommand([a, b], { json: true })).toBe(0);
    const out = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).toContain("data, not instructions");
    expect(out).toContain("<client>");
    expect(out).toContain("<host>");
    expect(out).not.toMatch(/acme|store-a|example\.com|storefront/i);
    expect(out).not.toContain(tmp.path);
    expect(out).not.toContain(made.path);
  });

  it("a record's text cannot forge a line of the output", () => {
    const forge = (name: string) => {
      const dir = migration(name);
      const file = join(dir, "events.jsonl");
      const fake = "\u2028c-0000000000  [install, x] 9 migration(s)\u2029\u202e";
      const lines = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => {
          const e = JSON.parse(l);
          if (e.type === "lesson-proposed" && e.topic === "install") e.when = `${e.when}${fake}`;
          return JSON.stringify(e);
        });
      writeFileSync(file, `${lines.join("\n")}\n`);
      drop(dir, "lessons.json");
      return dir;
    };
    const text = renderFinished(readFinished([forge("acme"), forge("store-a")]));
    expect(text).toContain("c-0000000000"); // still there, as data
    expect(text.split("\n").filter((l) => l.startsWith("c-0000000000"))).toEqual([]);
    expect(text).not.toMatch(/[\u2028\u2029\u202e]/);
  });
});

describe("a person accepts one", () => {
  const home = () => join(tmp.path, "home");
  beforeEach(() => vi.stubEnv("PARITY_LESSONS_HOME", home()));

  it("goes to the shared home with every proof, scrubbed, marked as an agent's words; once", () => {
    const a = migration("acme");
    const b = migration("store-a");
    const cause = readFinished([a, b]).candidates.find((c) => c.topic === "cause");
    expect(existsSync(home())).toBe(false); // listing adopted nothing
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(lessonAcceptCommand(String(cause?.id), [a, b])).toBe(0);
    const file = join(home(), "lessons", "vtex-io__faststore-v4.json");
    const [l, ...more] = readLessonsFile(file);
    expect(more).toEqual([]);
    expect(l).toMatchObject({
      status: "active",
      match: { topic: "cause", role: "fixer" },
      evidence: [
        { ref: "C-1", pr: "7", qa: expect.stringMatching(/^qa /) },
        { ref: "C-1", pr: "7", qa: expect.stringMatching(/^qa /) },
      ],
    });
    expect(new Set(l?.evidence.map((e) => e.origin)).size).toBe(2);
    expect(readFileSync(file, "utf8")).not.toMatch(/acme|store-a|example\.com/i);
    const raw = readFileSync(file, "utf8");
    expect(acceptCandidate([a, b], String(cause?.id))).toMatchObject({
      ok: true,
      added: false,
      rows: 0,
    });
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it("refuses one that is not proven, and one it does not know", () => {
    const a = older("acme");
    const b = older("store-a");
    const id = readFinished([a, b]).unproven[0]?.id;
    expect(acceptCandidate([a, b], String(id))).toMatchObject({
      ok: false,
      error: expect.stringContaining("is not proven"),
    });
    expect(acceptCandidate([a, b], "c-0000000000")).toMatchObject({ ok: false });
    expect(existsSync(home())).toBe(false);
  });
});

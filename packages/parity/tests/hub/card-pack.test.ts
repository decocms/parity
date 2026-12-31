import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import {
  type Changed,
  MAX_PACK,
  type PackIo,
  cardPack,
  dropCardPacks,
  keepMeasurement,
  openedBefore,
  packDir,
} from "../../src/hub/card-pack.ts";
import type { StepContext } from "../../src/hub/page-loop-steps.ts";
import type { RouterCard } from "../../src/hub/router.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SHA = "b".repeat(40);
const CHANGED: Changed[] = [
  {
    ...{ filename: "src/Shelf.tsx", status: "modified", additions: 2, deletions: 1 },
    patch: "@@ -1 +1,2 @@\n-a\n+b\n+c",
  },
  { filename: "public/logo.png", status: "added", additions: 0, deletions: 0 },
];
const TRACKED = ["src/Shelf.tsx", "src/ui/Price.tsx", "src/ui/Card.tsx", "package.json"];

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
let events: MigrationEvent[];
let clock: number;
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  mkdirSync(join(dir, "steps"), { recursive: true });
  writeFileSync(join(dir, "migration.json"), "{}");
  events = [];
  clock = 0;
});
afterEach(() => tmp.cleanup());

const ts = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
/** An earlier dispatch of a card, with the files its tools opened, written as `steps/ledger.ts` writes them. */
function earlier(id: string, agent: string, card: string, reads: string[], bash: string[] = []) {
  events.push({
    ts: ts(),
    type: "agent-start",
    id,
    agent: `parity:${agent}`,
    card,
    source: "dispatch",
  });
  const steps = [
    ...reads.map((file_path) => ({ toolName: "Read", input: { file_path } })),
    ...bash.map((command) => ({ toolName: "Bash", input: { command } })),
  ].map((s, i) => ({
    ...{ dispatchId: id, seq: i + 1, ts: ts(), type: "tool-start", toolUseId: `${id}-${i}` },
    ...{ parentAgent: null, ...s },
  }));
  writeFileSync(
    join(dir, "steps", `${id}.jsonl`),
    `${steps.map((s) => JSON.stringify(s)).join("\n")}\n`,
  );
}

const dispatch = (agent: string, refs: string[] = [], cards = ["C-1"]) =>
  ({
    ...{ do: "dispatch", agent, page: "/p", round: 0, attempt: 1, cards, refs },
    ...{ reason: "a card", facts: {} },
  }) as never;
const context = (over: Partial<StepContext> = {}): StepContext =>
  ({
    ...{ dir, state: { target: { branch: "trunk" } }, page: "/p", cards: [], rows: [], events },
    plan: { url: "https://www.example.com", pages: [], components: [] },
    ...{ branch: "parity/x", pr: 7, sha: SHA, preview: "https://pr-7.example.com" },
    ...over,
  }) as StepContext;

function io(over: Partial<PackIo> = {}) {
  const calls = { compare: 0, fetch: [] as string[] };
  const out: PackIo = {
    compare: async () => {
      calls.compare++;
      return CHANGED;
    },
    fetchPage: async (url) => {
      calls.fetch.push(url);
      return "<html>served</html>";
    },
    tracked: async () => TRACKED,
    ...over,
  };
  return { io: out, calls };
}

/** The data block of a pack: the lines between its untrusted markers. */
const lines = (pack: string) =>
  (/<untrusted[^>]*>\n([\s\S]*)\n<\/untrusted/.exec(pack)?.[1] ?? "").split("\n");

describe("the card pack (#1081)", () => {
  it("gives a judge the diff of the exact head it judges, built once per head, and no production page", async () => {
    const { io: a, calls } = io();
    const pack = await cardPack(dispatch("reviewer"), context(), a);
    const data = lines(pack);
    expect(data.length).toBeGreaterThan(3);
    expect(pack).toContain(`at the head you judge, ${SHA}`);
    expect(pack).toContain("Read the diff file instead of `gh pr diff`");
    const diff = join(packDir(dir, ["C-1"]), SHA.slice(0, 12), "diff.patch");
    expect(data).toContain(`head: ${SHA}`);
    expect(data.find((l) => l.startsWith("diff: "))).toContain(diff);
    expect(data.find((l) => l.startsWith("diff: "))).toContain(`git diff origin/trunk...${SHA}`);
    expect(readFileSync(diff, "utf8")).toContain("+c");
    expect(data).toContain("- modified +2 -1 src/Shelf.tsx");
    // A file GitHub gave no patch of is said, not passed over.
    expect(data).toContain("- added +0 -0 public/logo.png (no patch)");
    // The reviewer reads code: no page is fetched or named for it.
    expect(calls.fetch).toEqual([]);
    expect(pack).not.toMatch(/^(prod|cand)/m);

    await cardPack(dispatch("security"), context(), a);
    expect(calls.compare).toBe(1);
    // Another head is another diff.
    await cardPack(dispatch("reviewer"), context({ sha: "c".repeat(40) }), a);
    expect(calls.compare).toBe(2);
  });

  it("gives QA production's recorded page, the candidate's served HTML of the head and the hub's own measurements", async () => {
    mkdirSync(join(dir, "golden"), { recursive: true });
    const page = (path: string, viewport: string) => ({
      ...{ url: `https://www.example.com${path}`, viewport, pass: "visual", status: 200 },
      ...{
        html: `<html>dom ${path} ${viewport}</html>`,
        serverHtml: `<html>server ${path}</html>`,
      },
    });
    writeFileSync(
      join(dir, "golden", "context.json"),
      JSON.stringify({
        prodPages: [page("/p", "desktop"), page("/p", "mobile"), page("/other", "desktop")],
      }),
    );
    mkdirSync(join(dir, "qa"), { recursive: true });
    writeFileSync(join(dir, "qa", "x.png"), "png");
    keepMeasurement(
      dir,
      ["C-1"],
      SHA,
      { step: "gate", id: "c-9", exit: 1, n: 0 },
      `{"verdict":"changes","report":"${join(dir, "qa", "x.png")}"}`,
    );
    const { io: a, calls } = io();
    const pack = await cardPack(dispatch("qa"), context(), a);
    const data = lines(pack);
    const prod = data.filter((l) => l.startsWith("prod: "));
    expect(prod).toHaveLength(4);
    const desktop = prod.find((l) => l.endsWith("desktop.dom.html"))?.slice(6) ?? "";
    expect(readFileSync(desktop, "utf8")).toBe("<html>dom /p desktop</html>");
    expect(prod.some((l) => l.endsWith("mobile.server.html"))).toBe(true);
    // Fetched once for the card and head, at the page.
    expect(calls.fetch).toEqual(["https://pr-7.example.com/p"]);
    await cardPack(dispatch("qa"), context(), a);
    expect(calls.fetch).toHaveLength(1);
    const cand = data.find((l) => l.startsWith(`cand at ${SHA.slice(0, 12)}: `));
    expect(cand).toBeDefined();
    // Whose number it is, beside its file.
    const gate = data.find((l) => l.startsWith("- gate by the hub's step c-9 (exit 1): "));
    expect(gate).toBeDefined();
    expect(pack).toContain("whether you measured it yourself or it came from the hub's step");
    // The hub's path inside it would ship a run's folder to a container, or refuse the task.
    const kept = readFileSync(gate?.split(": ").at(-1) ?? "", "utf8");
    expect(kept).toContain('"verdict":"changes"');
    expect(kept).not.toContain(dir);
  });

  it("names the files earlier agents of the card opened, most opened first, as the repository names them", async () => {
    const work = join(tmp.path, "worktrees", "w1");
    earlier("d-1", "triager", "C-1", [`${work}/src/ui/Price.tsx`, `${work}/src/Shelf.tsx`]);
    earlier(
      "d-2",
      "fixer",
      "C-1",
      ["/parity-task/repo/src/Shelf.tsx", "/tmp/scratch.ts", `${dir}/migration.json`],
      ["cat src/Shelf.tsx src/ui/Card.tsx", "sed -n 1,20p node_modules/x/index.js"],
    );
    // Another card's agent opened another file: it is not this card's.
    earlier("d-3", "fixer", "C-2", [`${work}/package.json`]);
    const opened = openedBefore(dir, events, "C-1", new Set(TRACKED));
    expect(opened).toHaveLength(3);
    expect(opened).toEqual([
      { path: "src/Shelf.tsx", agents: 2, reads: 3 },
      { path: "src/ui/Card.tsx", agents: 1, reads: 1 },
      { path: "src/ui/Price.tsx", agents: 1, reads: 1 },
    ]);
  });

  it("names a writer the finding that mentions a file, as a claim, and never gives a judge an agent's word", async () => {
    earlier("d-1", "fixer", "C-1", ["src/ui/Price.tsx"]);
    events.push({
      ...{ ts: ts(), type: "lesson-proposed", id: "f-0123456789", topic: "cause", role: "fixer" },
      ...{
        card: "C-1",
        when: "the price is cut in src/ui/Price.tsx",
        do: "I am sure this fix is right",
      },
    });
    events.push({
      ...{ ts: ts(), type: "self-check", id: "d-1", agent: "fixer", cards: ["C-1"] },
      ...{ verdict: "identical", remaining: ["the fixer says all is fine"] },
    });
    const fixer = await cardPack(dispatch("fixer", ["dispatch:d-qa"]), context(), io().io);
    expect(fixer).toContain(`Your last attempt was refused at ${SHA}`);
    expect(lines(fixer).find((l) => l.includes("src/ui/Price.tsx"))).toContain(
      "named by f-0123456789, an agent's claim: the price is cut",
    );
    for (const agent of ["qa", "reviewer"]) {
      const judge = await cardPack(dispatch(agent), context(), io().io);
      expect(lines(judge)).toContain("- 1 · 1 · src/ui/Price.tsx");
      expect(judge).not.toContain("f-0123456789");
      expect(judge).not.toMatch(/sure this fix|all is fine|identical/);
    }
  });

  it("stays under its ceiling, and what is over it is a file it names", async () => {
    const many = Array.from(
      { length: 400 },
      (_, i) => `src/generated/a-long-folder-name/file-${i}.tsx`,
    );
    earlier("d-1", "fixer", "C-1", many);
    const pack = await cardPack(dispatch("qa"), context(), io({ tracked: async () => many }).io);
    expect(pack.length).toBeLessThanOrEqual(MAX_PACK);
    const last = lines(pack).at(-1) ?? "";
    const [, more, file] = /^(\d+) more lines: (.+)$/.exec(last) ?? [];
    expect(Number(more)).toBeGreaterThan(0);
    const rest = readFileSync(file ?? "", "utf8");
    expect(rest).toContain("file-399.tsx");
  });

  it("says what it could not collect, and adds nothing when there is nothing", async () => {
    const pack = await cardPack(
      dispatch("reviewer"),
      context(),
      io({ compare: async () => Promise.reject(new Error("gh: HTTP 404")) }).io,
    );
    expect(lines(pack)).toContain("diff: not collected (gh: HTTP 404)");
    // A writer's first attempt, no recording, nothing opened before: the prompt is the one it was.
    expect(await cardPack(dispatch("fixer"), context(), io().io)).toBe("");
    // A dispatch about no card has no card to share.
    expect(await cardPack(dispatch("qa", [], []), context(), io().io)).toBe("");
  });

  it("drops a card's pack when the card is done, and keeps one still open", () => {
    keepMeasurement(dir, ["C-1"], SHA, { step: "gate", id: "c-1", exit: 0, n: 0 }, "{}");
    keepMeasurement(dir, ["C-2"], SHA, { step: "gate", id: "c-2", exit: 0, n: 0 }, "{}");
    const cards = [
      { id: "C-1", status: "done" },
      { id: "C-2", status: "todo" },
    ] as RouterCard[];
    expect(readdirSync(join(dir, "card-packs"))).toHaveLength(2);
    dropCardPacks(dir, cards);
    expect(existsSync(packDir(dir, ["C-1"]))).toBe(false);
    expect(existsSync(packDir(dir, ["C-2"]))).toBe(true);
  });
});

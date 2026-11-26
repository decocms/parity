import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LearnRun } from "../../src/learn/analyze.ts";
import {
  evidenceLines,
  fixCommits,
  leaks,
  lessonTargets,
  privacyFor,
  vendoredPaths,
  writeLesson,
} from "../../src/learn/write.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { ev } from "../timeline/helpers.ts";

const run = (migration: string, defects: LearnRun["defects"]): LearnRun =>
  ({ migration, key: `k-${Math.random()}`, defects }) as unknown as LearnRun;
const d = (card: string, followup?: string, reason = "") => ({
  via: "card-followup" as const,
  card,
  followup,
  foundBy: "review",
  reason,
  ts: "2026-01-01T00:00:00Z",
});

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const id = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

const tmps: Array<{ cleanup: () => void }> = [];
afterEach(() => {
  for (const t of tmps.splice(0)) t.cleanup();
});
const tmp = () => {
  const t = makeTmpDir("parity-learn-write-");
  tmps.push(t);
  return t.path;
};

describe("targets", () => {
  it("one per card that shipped a defect, follow-ups and reasons merged", () => {
    const t = lessonTargets([
      run("acme", [d("C1", "C1-2", "keys by URL"), d("C1", "C1-3")]),
      run("acme", [d("C2")]),
      run("beta", [d("C1", "C1-2")]),
    ]);
    expect(t.map((x) => `${x.migration}/${x.card}`)).toEqual(["acme/C1", "acme/C2", "beta/C1"]);
    expect(t[0]).toMatchObject({
      followups: ["C1-2", "C1-3"],
      reasons: ["keys by URL"],
      foundBy: ["review"],
    });
  });

  it("--card picks a card by its id or a follow-up's, and still targets a card the analysis missed", () => {
    const runs = [run("acme", [d("C1", "C1-2")])];
    expect(lessonTargets(runs, ["C1-2"])[0]?.card).toBe("C1");
    expect(lessonTargets(runs, ["Z9"])[0]).toMatchObject({
      migration: "acme",
      card: "Z9",
      followups: [],
    });
  });
});

describe("evidence", () => {
  it("lines naming the card or a follow-up as a whole id, not a prefix of another", () => {
    const events = [
      ev(0, "agent-start", { agent: "porter", task: "port C1 worker entry" }),
      ev(1, "agent-start", { agent: "porter", task: "C10 unrelated" }),
      ev(2, "commit", { cmd: "git commit -m 'fwup C1-2: segment in the key'" }),
      ev(3, "note", { text: "nothing here" }),
    ];
    const lines = evidenceLines(events, {
      migration: "acme",
      card: "C1",
      followups: ["C1-2"],
      foundBy: [],
      reasons: [],
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("porter: port C1 worker entry");
    expect(lines[1]).toContain("fwup C1-2");
  });
});

describe("privacy", () => {
  const t = { migration: "acme", card: "C1", followups: ["C1-2"], foundBy: [], reasons: [] };
  const events = [
    ev(0, "note", {
      text: "prod is https://www.acme-store.com.br, assets on acme.vtexassets.com",
      card: "Q-SEG",
    }),
  ];
  const p = privacyFor(t, events, "/work/acme-tanstack", [
    { sha: "b19ed72aa00", subject: "", patch: "" },
  ]);

  it("knows the migration, store dir, cards, the store's hosts and the fix hashes; not the platform's hosts", () => {
    expect(p.terms).toEqual(
      expect.arrayContaining([
        "acme",
        "acme-tanstack",
        "C1",
        "C1-2",
        "Q-SEG",
        "acme-store.com.br",
        "b19ed72",
      ]),
    );
    expect(p.terms).not.toContain("acme.vtexassets.com");
  });

  it("flags a lesson that names any of them, or a PR number or home path; passes a generic one", () => {
    expect(leaks("Fixed in b19ed72 (#68) for C1-2.", p)).toEqual(["C1-2", "b19ed72", "#68"]);
    expect(leaks("see /home/someone/x", p)).toEqual(["/home/someone"]);
    expect(
      leaks("Key the cache on URL + segment; a color like #fff is fine. C10 is another card.", p),
    ).toEqual([]);
  });
  it("a card id that is a plain word blocks only as written, so prose using the word passes", () => {
    const q = privacyFor(
      { migration: "acme", card: "C1", followups: [], foundBy: [], reasons: [] },
      [ev(0, "note", { card: "FIELDS" }), ev(1, "note", { card: "PROMO-9" })],
      undefined,
      [],
    );
    expect(q.exact).toEqual(["FIELDS"]);
    expect(leaks("only known segment fields go upstream", q)).toEqual([]);
    expect(leaks("as in FIELDS and promo-9", q)).toEqual(["PROMO-9", "FIELDS"]);
  });
});

/** A parity-like origin (bare) with INDEX.md, a vendored file and a sync script; a clone to work from. */
function parityRepo() {
  const root = tmp();
  const seed = join(root, "seed");
  mkdirSync(join(seed, "skills/knowledge/vtex"), { recursive: true });
  mkdirSync(join(seed, "scripts"), { recursive: true });
  writeFileSync(
    join(seed, "skills/knowledge/INDEX.md"),
    "| Path | When |\n|---|---|\n| `skills/knowledge/vtex/cache.md` | cache |\n",
  );
  writeFileSync(join(seed, "skills/knowledge/vtex/cache.md"), "# Cache\n\nkey: the URL\n");
  writeFileSync(join(seed, "skills/knowledge/vtex/vendored.md"), "# from upstream\n");
  writeFileSync(
    join(seed, "scripts/sync-skills.ts"),
    '  {\n    dest: "skills/knowledge/vtex/vendored.md",\n  },\n',
  );
  sh(seed, "init", "-q", "-b", "main");
  sh(seed, "add", "-A");
  sh(seed, ...id, "commit", "-qm", "init");
  const origin = join(root, "origin.git");
  spawnSync("git", ["clone", "-q", "--bare", seed, origin]);
  const repo = join(root, "parity");
  spawnSync("git", ["clone", "-q", origin, repo]);
  sh(repo, "config", "user.name", "t");
  sh(repo, "config", "user.email", "t@example.com");
  return repo;
}

describe("writeLesson", () => {
  const t = {
    migration: "acme",
    card: "C1",
    followups: ["C1-2"],
    foundBy: ["review"],
    reasons: [],
  };

  it("reads the vendored list from the sync script", () => {
    expect(vendoredPaths(parityRepo())).toEqual(["skills/knowledge/vtex/vendored.md"]);
  });

  it("finds the store's fix commit by the follow-up id", () => {
    const store = tmp();
    sh(store, "init", "-q", "-b", "main");
    writeFileSync(join(store, "a.ts"), "x\n");
    sh(store, "add", "-A");
    sh(store, ...id, "commit", "-qm", "fwup C1-2: segment in the key");
    writeFileSync(join(store, "a.ts"), "y\n");
    sh(store, ...id, "commit", "-qam", "C10 unrelated");
    const f = fixCommits(store, t);
    expect(f.map((x) => x.subject)).toEqual(["fwup C1-2: segment in the key"]);
    expect(f[0]?.patch).toContain("+x");
  });

  it("commits the agent's lesson on its own branch, from origin/main, without touching the checkout", async () => {
    const repo = parityRepo();
    const r = await writeLesson({
      repo,
      target: t,
      events: [],
      agent: async (cwd, prompt) => {
        expect(prompt).toContain("skills/knowledge/vtex/vendored.md");
        writeFileSync(
          join(cwd, "skills/knowledge/vtex/cache.md"),
          "# Cache\n\nkey: URL + the shopper segment\n",
        );
        return "done\nTITLE: VTEX cache keyed by the shopper segment\nSKILL: skills/knowledge/vtex/cache.md";
      },
    });
    expect(r).toMatchObject({
      ok: true,
      files: ["skills/knowledge/vtex/cache.md"],
      title: "VTEX cache keyed by the shopper segment",
    });
    expect(r.branch).toMatch(/^learn\/cache-/);
    const msg = sh(repo, "log", "-1", "--format=%B", r.branch as string);
    expect(msg).toMatch(/^docs\(knowledge\): VTEX cache keyed by the shopper segment/);
    expect(msg).not.toMatch(/co-authored/i);
    expect(readFileSync(join(repo, "skills/knowledge/vtex/cache.md"), "utf8")).toContain(
      "key: the URL",
    );
  });

  it("refuses a lesson that names the store, edits outside the knowledge base or a vendored file", async () => {
    const write = (file: string, body: string) => async (cwd: string) => {
      writeFileSync(join(cwd, file), body);
      return "TITLE: x\nSKILL: x";
    };
    const named = await writeLesson({
      repo: parityRepo(),
      target: t,
      events: [],
      agent: write("skills/knowledge/vtex/cache.md", "as acme did in C1-2\n"),
    });
    expect(named).toMatchObject({ ok: false });
    expect(named.error).toMatch(/names the store \(acme, C1-2\)/);
    const outside = await writeLesson({
      repo: parityRepo(),
      target: t,
      events: [],
      agent: write("scripts/sync-skills.ts", "x"),
    });
    expect(outside.error).toMatch(/outside skills\/knowledge/);
    const vendored = await writeLesson({
      repo: parityRepo(),
      target: t,
      events: [],
      agent: write("skills/knowledge/vtex/vendored.md", "x"),
    });
    expect(vendored.error).toMatch(/vendored/);
    const nothing = await writeLesson({
      repo: parityRepo(),
      target: t,
      events: [],
      agent: async () => "TITLE: x",
    });
    expect(nothing.error).toBe("the agent changed nothing");
  });
});

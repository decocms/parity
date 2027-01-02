import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lessonRepeatsCommand } from "../../src/commands/lesson.ts";
import { readRepeats, renderRepeats, viewOf, writeDrafts } from "../../src/learned/repeats.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/** An invented build error, as a fixer's PARITY_RESULT signal would carry it, with its place and a machine path. */
const TS = (_store: string) => "src/Shelf.tsx(12,4): TS2307: Cannot find module '~/ui/Price'";

let tmp: ReturnType<typeof makeTmpDir>;
let knowledge: string;
beforeEach(() => {
  vi.stubEnv("PARITY_LESSONS_HOME", "");
  vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "");
  vi.stubEnv("PARITY_HUB_URL", "");
  tmp = makeTmpDir();
  knowledge = join(tmp.path, "knowledge");
  mkdirSync(join(knowledge, "tanstack"), { recursive: true });
  writeFileSync(
    join(knowledge, "tanstack", "imports.md"),
    "# Imports\n\nWhen the build says `TS2307: Cannot find module '~/ui/Price'`, the alias moved.\n",
  );
  writeFileSync(join(knowledge, "INDEX.md"), "# Index\n\nNothing about images.\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

const ev = (type: string, o: Record<string, unknown>, ts = "2026-11-20T10:00:00Z") => ({
  ts,
  type,
  ...o,
});

/** One finished migration of the store `name`: its record as the hub writes it, invented. */
function migration(name: string, events: object[], steps: Record<string, object[]> = {}): string {
  const dir = join(tmp.path, name, ".parity");
  mkdirSync(join(dir, "steps"), { recursive: true });
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      source: { kind: "vtex-io", prodUrl: `https://www.${name}.example.com` },
      target: { repo: `${name}/${name}-storefront`, name: "tanstack-deco" },
    }),
  );
  writeFileSync(
    join(dir, "migration-plan.json"),
    JSON.stringify({ pages: [{ path: "/" }, { path: `/${name}-sale` }] }),
  );
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  for (const [id, list] of Object.entries(steps))
    writeFileSync(
      join(dir, "steps", `${id}.jsonl`),
      `${list.map((s, i) => JSON.stringify({ dispatchId: id, seq: i + 1, ts: "t", toolUseId: null, parentAgent: null, ...s })).join("\n")}\n`,
    );
  return dir;
}
const readOf = (file: string) => ({
  type: "tool-start",
  toolName: "Read",
  input: { file_path: `/somewhere/parity/skills/knowledge/${file}` },
});
const otherRead = { type: "tool-start", toolName: "Read", input: { file_path: "/x/src/a.tsx" } };
const failed = (id: string, card: string, store: string) =>
  ev("agent-stop", {
    agent: "parity:fixer",
    id,
    card,
    ok: false,
    status: "done",
    signal: TS(store),
  });

describe("readRepeats: failures", () => {
  it("groups one error across migrations, with counts and pointers to the records", () => {
    const a = migration("acme", [failed("d-a1", "C-1", "acme"), failed("d-a2", "C-2", "acme")], {
      "d-a1": [otherRead],
      "d-a2": [otherRead],
    });
    const b = migration("store-b", [failed("d-b1", "C-9", "store-b")], { "d-b1": [otherRead] });
    const r = readRepeats([a, b], { knowledge });
    expect(r.migrations).toBe(2);
    expect(r.groups).toHaveLength(1);
    const [g] = r.groups;
    expect(g).toMatchObject({ type: "failure", migrations: 2, cards: 3, dispatches: 3 });
    expect(g?.signature).toBe("ts2307: cannot find module ~/ui/price");
    expect(g?.pointers.map((p) => [p.folder, p.line, p.card, p.change])).toEqual([
      [1, 1, "C-1", "C-1"],
      [1, 2, "C-2", "C-2"],
      [2, 1, "C-9", "C-9"],
    ]);
    // A file names it, and every dispatch's whole ledger shows no read of it: routing, not missing knowledge.
    expect(g).toMatchObject({ gap: "not-loaded", files: ["tanstack/imports.md"] });
    expect(g?.reads).toEqual({ loaded: 0, notLoaded: 3, unknown: 0, uncovered: 0 });
  });

  it("says loaded when a dispatch that hit it read the file", () => {
    const a = migration("acme", [failed("d-a1", "C-1", "acme")], {
      "d-a1": [readOf("tanstack/imports.md")],
    });
    const b = migration("store-b", [failed("d-b1", "C-9", "store-b")], { "d-b1": [otherRead] });
    const [g] = readRepeats([a, b], { knowledge }).groups;
    expect(g).toMatchObject({ gap: "loaded", reads: { loaded: 1, notLoaded: 1, unknown: 0 } });
  });

  it("says not known when a dispatch left no steps ledger: an unrecorded read is not a missing one", () => {
    const a = migration("acme", [failed("d-a1", "C-1", "acme")], { "d-a1": [otherRead] });
    const b = migration("store-b", [failed("d-b1", "C-9", "store-b")]);
    const [g] = readRepeats([a, b], { knowledge }).groups;
    expect(g).toMatchObject({ gap: "unknown", reads: { notLoaded: 1, unknown: 1 } });
    expect(g?.why).toMatch(/1 of 2 dispatch\(es\).*no record of what they read/);
  });

  it("says no-knowledge when no knowledge file names it, and unknown when no knowledge was read", () => {
    const a = migration("acme", [failed("d-a1", "C-1", "acme")]);
    const b = migration("store-b", [failed("d-b1", "C-9", "store-b")]);
    writeFileSync(join(knowledge, "tanstack", "imports.md"), "# Imports\n\nNothing here.\n");
    expect(readRepeats([a, b], { knowledge }).groups[0]).toMatchObject({
      gap: "no-knowledge",
      why: "none of 2 knowledge file(s), the index's cues or a lesson on record before it names it",
    });
    const none = readRepeats([a, b], { knowledge: join(tmp.path, "nowhere") });
    expect(none.groups[0]).toMatchObject({ gap: "unknown" });
    expect(none.groups[0]?.why).toMatch(/no knowledge was read/);
  });

  it("does not count what is not the work failing (false positives)", () => {
    const noise = (store: string) => [
      ev("agent-stop", { agent: "parity:fixer", id: "x1", ok: false, signal: "denied" }),
      ev("agent-stop", { agent: "parity:fixer", id: "x2", ok: false, signal: "api-error 529" }),
      ev("agent-stop", {
        agent: "parity:fixer",
        id: "x3",
        ok: false,
        status: "limited",
        limit: "usage",
        signal: TS(store),
      }),
      ev("agent-stop", { agent: "parity:fixer", id: "x4", ok: true, signal: TS(store) }),
      // A gate that judged nothing refused nothing.
      ev("review-verdict", {
        card: "C-1",
        verdict: "changes",
        by: "qa",
        detail: "inconclusive",
        reasons: ["could not load the page"],
      }),
      ev("review-verdict", {
        card: "C-1",
        verdict: "approve",
        by: "reviewer",
        reasons: ["img-alt fine"],
      }),
    ];
    const r = readRepeats(
      [migration("acme", noise("acme")), migration("store-b", noise("store-b"))],
      {
        knowledge,
      },
    );
    expect(r.migrations).toBe(2);
    expect(r.folders.map((f) => [f.failures, f.defects])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(r.groups).toEqual([]);
    expect(renderRepeats(r)).toMatch(
      /Nothing repeats in 2\+ migrations: 2 read, 0 failure\(s\) and 0 defect\(s\)/,
    );
  });
});

describe("readRepeats: defects", () => {
  const review = (card: string | undefined, id: string, ts: string) =>
    ev(
      "review-verdict",
      {
        ...(card ? { card } : {}),
        id,
        verdict: "changes",
        by: "reviewer",
        reasons: ["src/Hero.tsx — img-alt-missing — the hero image lost its alt text"],
        keys: ["src/Hero.tsx|img-alt-missing"],
      },
      ts,
    );
  const fixer = (id: string, card: string, ts: string) =>
    ev("agent-stop", { agent: "parity:fixer", id, card, ok: true }, ts);

  it("groups by the gate's rule, links the change it was in, and finds the dispatch that made it", () => {
    const a = migration(
      "acme",
      [
        fixer("d-f1", "C-1", "2026-11-20T10:00:00Z"),
        review("C-1", "d-r1", "2026-11-20T10:10:00Z"),
        fixer("d-f2", "C-1", "2026-11-20T10:20:00Z"),
      ],
      { "d-f1": [otherRead] },
    );
    const b = migration("store-b", [
      fixer("d-f9", "C-3", "2026-11-21T09:00:00Z"),
      // A follow-up card, found later: the record says whose change carried it.
      ev(
        "card-followup",
        {
          card: "C-3-1",
          of: "C-3",
          foundBy: "qa",
          reason: "the hero image lost its alt text again",
        },
        "2026-11-21T10:00:00Z",
      ),
      review("C-3-1", "d-r9", "2026-11-21T11:00:00Z"),
      review(undefined, "d-r10", "2026-11-21T12:00:00Z"),
    ]);
    const r = readRepeats([a, b], { knowledge });
    const g = r.groups.find((x) => x.signature === "rule img-alt-missing");
    expect(r.groups.length).toBeGreaterThan(0);
    expect(g).toMatchObject({ type: "defect", migrations: 2, roles: ["reviewer"] });
    expect(g?.pointers.map((p) => [p.folder, p.card, p.change])).toEqual([
      [1, "C-1", "C-1"],
      [2, "C-3-1", "C-3"],
      [2, undefined, "not recorded"],
    ]);
    // No file names the rule: the knowledge to write is missing, whatever the ledgers say.
    expect(g?.gap).toBe("no-knowledge");
  });

  it("checks the reads of the writer that made the change, not the gate's", () => {
    writeFileSync(
      join(knowledge, "tanstack", "images.md"),
      "Keep alt on every image (img-alt-missing).\n",
    );
    const a = migration(
      "acme",
      [fixer("d-f1", "C-1", "2026-11-20T10:00:00Z"), review("C-1", "d-r1", "2026-11-20T10:10:00Z")],
      { "d-f1": [otherRead], "d-r1": [readOf("tanstack/images.md")] },
    );
    const b = migration(
      "store-b",
      [fixer("d-f9", "C-3", "2026-11-21T09:00:00Z"), review("C-3", "d-r9", "2026-11-21T10:00:00Z")],
      { "d-f9": [otherRead] },
    );
    const g = readRepeats([a, b], { knowledge }).groups[0];
    expect(g).toMatchObject({ gap: "not-loaded", files: ["tanstack/images.md"] });
  });
});

describe("readRepeats: what the agents that failed read", () => {
  const T = (m: number) => `2026-11-20T10:${String(m).padStart(2, "0")}:00Z`;
  const start = (id: string, at: number, agent = "parity:fixer") =>
    ev("agent-start", { agent, id, card: "C-1" }, T(at));
  const stop = (id: string, at: number) => ({ ...failed(id, "C-1", "x"), ts: T(at) });
  const refRead = (at: number, path: string, agent = "parity:fixer") =>
    ev("ref-read", { agent, path: `skills/knowledge/${path}` }, T(at));

  it("a record with no reads recorded at all is unknown, never not-loaded (false positive)", () => {
    // The plugin's records from before ref-read, and a hub ledger that holds steps but no Read.
    const a = migration("acme", [start("d-a1", 0), stop("d-a1", 5)]);
    const b = migration("store-b", [start("d-b1", 0), stop("d-b1", 5)], {
      "d-b1": [{ type: "tool-start", toolName: "Bash", input: { command: "bun run build" } }],
    });
    const [g] = readRepeats([a, b], { knowledge }).groups;
    expect(g?.files).toEqual(["tanstack/imports.md"]);
    expect(g).toMatchObject({ gap: "unknown", reads: { loaded: 0, notLoaded: 0, unknown: 2 } });
  });

  it("counts a ref-read only by the role that failed, inside its window, before the failure (false positive)", () => {
    const log = (extra: object[]) => [
      start("d-1", 0),
      // Its own read of something else: reads of this dispatch are on record.
      refRead(1, "INDEX.md"),
      // Another agent opened the file while it worked, and the same role opened it after the failure.
      refRead(2, "tanstack/imports.md", "parity:porter"),
      stop("d-1", 5),
      refRead(6, "tanstack/imports.md"),
      ...extra,
    ];
    const r = readRepeats([migration("acme", log([])), migration("store-b", log([]))], {
      knowledge,
    });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]).toMatchObject({
      gap: "not-loaded",
      reads: { loaded: 0, notLoaded: 2, unknown: 0 },
    });
    // The same role's read inside the window is a read.
    const read = [
      start("d-1", 0),
      refRead(1, "INDEX.md"),
      refRead(2, "tanstack/imports.md"),
      stop("d-1", 5),
    ];
    expect(
      readRepeats([migration("acme", read), migration("store-b", log([]))], { knowledge })
        .groups[0],
    ).toMatchObject({ gap: "loaded", reads: { loaded: 1, notLoaded: 1 } });
    // Two fixers open at once: a fixer's ref-read could be either's, so it proves nothing either way.
    const both = [start("d-2", 1), ...read.slice(0, 3), stop("d-1", 5)];
    expect(
      readRepeats([migration("acme", both), migration("store-b", both)], { knowledge }).groups[0],
    ).toMatchObject({ gap: "unknown", reads: { loaded: 0, unknown: 2 } });
  });

  it("matches a failure to a file by the index's quoted cue, not only by the file's text", () => {
    writeFileSync(
      join(knowledge, "INDEX.md"),
      '# Index\n\n| Path | When to load |\n|---|---|\n| `skills/knowledge/tanstack/hydration.md` | "Hydration mismatch", SSR errors |\n',
    );
    writeFileSync(join(knowledge, "tanstack", "hydration.md"), "# Hydration\n\nRender the same.\n");
    const fail = (id: string) =>
      ev("agent-stop", {
        ...{ agent: "parity:fixer", id, card: "C-1", ok: false, status: "done" },
        signal: "Hydration mismatch in <Shelf>",
      });
    const r = readRepeats([migration("acme", [fail("d-1")]), migration("store-b", [fail("d-2")])], {
      knowledge,
    });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]?.files).toEqual(["tanstack/hydration.md"]);
    // Prose in the index matches nothing: "SSR errors" is not quoted.
    const prose = (id: string) => ({ ...fail(id), signal: "SSR errors in the shelf loader" });
    const p = readRepeats(
      [migration("acme", [prose("d-1")]), migration("store-b", [prose("d-2")])],
      { knowledge },
    );
    expect(p.groups[0]?.gap).toBe("no-knowledge");
  });

  it("a lesson given to the dispatch before it failed is loaded; one written after it covered nothing", () => {
    const sig = "ts2307: cannot find module ~/ui/price";
    writeFileSync(join(knowledge, "tanstack", "imports.md"), "# Imports\n\nNothing here.\n");
    const lesson = (at: number) =>
      ev("lesson-proposed", { id: "f-0123456789", topic: "build", signature: sig }, T(at));
    const given = ev(
      "lessons-given",
      { dispatchId: "d-1", agent: "fixer", ids: ["f-0123456789"] },
      T(1),
    );
    const before = [lesson(0), given, stop("d-1", 5)];
    const r = readRepeats([migration("acme", before), migration("store-b", before)], {
      knowledge,
    });
    expect(r.groups[0]).toMatchObject({
      gap: "loaded",
      files: ["lesson f-0123456789"],
      reads: { loaded: 2 },
    });
    const after = [stop("d-1", 5), lesson(6)];
    const late = readRepeats([migration("acme", after), migration("store-b", after)], {
      knowledge,
    });
    expect(late.groups[0]).toMatchObject({ gap: "no-knowledge", reads: { uncovered: 2 } });
  });
});

describe("readRepeats: the card that shipped a defect", () => {
  const T = (h: number) => `2026-11-20T${String(h).padStart(2, "0")}:00:00Z`;
  const edit = (path: string) => ({
    type: "tool-start",
    toolName: "Edit",
    input: { file_path: `/work/repo/${path}` },
  });
  const wrote = (id: string, card: string, at: number) =>
    ev("agent-stop", { agent: "parity:fixer", id, card, ok: true }, T(at));
  const linked = (card: string, pr: number) => ev("card-pr-linked", { card, pr, by: "queue-sync" });
  const review = (card: string, key: string | undefined, at: number) =>
    ev(
      "review-verdict",
      {
        ...{ card, id: `r-${at}`, verdict: "changes", by: "qa" },
        reasons: ["src/Hero.tsx — img-alt-missing — the hero image lost its alt text"],
        ...(key ? { keys: [key] } : {}),
      },
      T(at),
    );
  // A fresh pair of folders each call: a ledger written for one case must not answer the next.
  let n = 0;
  const shippedOf = (events: object[], steps: Record<string, object[]>) => {
    n++;
    const pair = [`acme-${n}`, `store-b-${n}`].map((name) => migration(name, events, steps));
    const r = readRepeats(pair, {
      knowledge,
    });
    expect(r.groups).toHaveLength(1);
    return r.groups[0]?.pointers.map((p) => p.shipped);
  };
  const KEY = "src/Hero.tsx|img-alt-missing";

  it("names the one earlier card with a PR whose change touched the defect's file", () => {
    const events = [
      ...[linked("C-1", 12), linked("C-2", 13), wrote("d-1", "C-1", 1), wrote("d-2", "C-2", 2)],
      review("C-5", KEY, 5),
    ];
    const steps = { "d-1": [edit("src/Hero.tsx")], "d-2": [edit("src/Footer.tsx")] };
    expect(shippedOf(events, steps)).toEqual(["card C-1 (PR #12)", "card C-1 (PR #12)"]);
    expect(
      renderRepeats(
        readRepeats([migration("acme", events, steps), migration("store-b", events, steps)], {
          knowledge,
        }),
      ),
    ).toContain("shipped by card C-1 (PR #12)");
  });

  it("says not known when several match, none does, nothing names a file, or a ledger is missing (false positives)", () => {
    const base = [
      linked("C-1", 12),
      linked("C-2", 13),
      wrote("d-1", "C-1", 1),
      wrote("d-2", "C-2", 2),
    ];
    const both = { "d-1": [edit("src/Hero.tsx")], "d-2": [edit("src/Hero.tsx")] };
    expect(shippedOf([...base, review("C-5", KEY, 5)], both)).toEqual([
      "not known: 2 cards with a PR changed its file",
      "not known: 2 cards with a PR changed its file",
    ]);
    const neither = { "d-1": [edit("src/A.tsx")], "d-2": [edit("src/B.tsx")] };
    expect(shippedOf([...base, review("C-5", KEY, 5)], neither)?.[0]).toBe(
      "not known: no earlier card with a PR on record changed its file",
    );
    // A change made after the defect was found did not ship it; nor does the card under review.
    expect(shippedOf([...base, review("C-1", KEY, 0)], both)?.[0]).toBe(
      "not known: no earlier card with a PR on record changed its file",
    );
    expect(shippedOf([...base, review("C-5", undefined, 5)], both)?.[0]).toBe(
      "not known: no file on record for it",
    );
    expect(
      shippedOf([...base, review("C-5", KEY, 5)], { "d-1": [edit("src/Hero.tsx")] })?.[0],
    ).toBe("not known: 1 card(s) with a PR left no whole steps ledger to say what they changed");
  });
});

describe("readRepeats: floors and errors", () => {
  it("one migration is too few: nothing is called repeating, even on several cards", () => {
    const a = migration("acme", [failed("d-a1", "C-1", "acme"), failed("d-a2", "C-2", "acme")]);
    const r = readRepeats([a], { knowledge });
    expect(r.migrations).toBe(1);
    expect(r.groups).toEqual([]);
    expect(renderRepeats(r)).toMatch(/Too few migrations: 1 read with events, a repeat needs 2/);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(lessonRepeatsCommand([a], { knowledge })).toBe(2);
    log.mockRestore();
  });

  it("a record with no gate's verdict says its defects are not known, never 0 (the plugin's records)", () => {
    const stop = ev("agent-stop", { agent: "parity:fixer", id: "d1", card: "C1" });
    const r = readRepeats([migration("acme", [stop]), migration("store-b", [stop])], { knowledge });
    expect(r.folders.map((f) => f.defects)).toEqual([null, null]);
    expect(renderRepeats(r)).toContain("unknown defect(s)");
    expect(r.folders[0]?.notes.join()).toContain("1 of 1 agent stops say no result");
    const judged = ev("review-verdict", { by: "reviewer", card: "C1", verdict: "approved" });
    expect(readRepeats([migration("store-c", [judged])], { knowledge }).folders[0]?.defects).toBe(
      0,
    );
  });

  it("an unreadable folder is an error for that folder, never 'nothing found'", () => {
    const a = migration("acme", [failed("d-a1", "C-1", "acme")]);
    const b = migration("store-b", [failed("d-b1", "C-9", "store-b")]);
    const broken = join(tmp.path, "broken", ".parity");
    mkdirSync(join(broken, "events.jsonl"), { recursive: true }); // a directory where the log should be
    writeFileSync(join(broken, "migration.json"), JSON.stringify({ target: { repo: "x/y" } }));
    const r = readRepeats([a, join(tmp.path, "missing"), broken, b], { knowledge });
    expect(r.folders.map((f) => f.error === undefined)).toEqual([true, false, false, true]);
    expect(r.folders[1]?.error).toBe("not found");
    expect(r.folders[2]?.error).toMatch(/events\.jsonl could not be read/);
    expect(r.groups).toHaveLength(1);
    const out = renderRepeats(r);
    expect(out).toMatch(/folder 2: ERROR: not found/);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(lessonRepeatsCommand([a, join(tmp.path, "missing"), b], { knowledge })).toBe(1);
    expect(lessonRepeatsCommand([a, b], { knowledge })).toBe(0);
    log.mockRestore();
  });
});

describe("drafts", () => {
  /** Everything that names a store, a domain, a page or a person in the invented records. */
  const SECRETS = ["acme", "store-b", "example.com", "/acme-sale", "jane", "/home/dev"];
  const leaky = (store: string) => [
    ev("agent-stop", {
      agent: "parity:fixer",
      id: `d-${store}`,
      card: "C-1",
      ok: false,
      status: "done",
      signal: `${TS(store)} in /home/dev/${store}/src`,
    }),
    ev("review-verdict", {
      card: "C-1",
      id: `r-${store}`,
      verdict: "changes",
      by: "jane.doe",
      reasons: [
        `price is missing on /${store}-sale at https://www.${store}.example.com/p, ask jane@${store}.example.com`,
      ],
      keys: ["src/Price.tsx|price-missing-on-sale"],
    }),
  ];
  const files = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true }).map((f) => {
      const p = join(f.parentPath, f.name);
      return `${p}:${statSync(p).mtimeMs}:${f.isFile() ? readFileSync(p, "utf8") : ""}`;
    });

  it("writes one scrubbed draft per group, outside the records, and leaves the records as they were", () => {
    const a = migration("acme", leaky("acme"));
    const b = migration("store-b", leaky("store-b"));
    const before = [files(a), files(b)];
    const r = readRepeats([a, b], { knowledge });
    expect(r.groups).toHaveLength(2);
    const out = join(tmp.path, "drafts");
    const w = writeDrafts(r, [a, b], out);
    if ("error" in w) throw new Error(w.error);
    expect(w.written).toHaveLength(2);
    const text = w.written.map((f) => readFileSync(f, "utf8")).join("\n");
    // The control: the draft did carry the reasons, through the scrubbing.
    expect(text).toMatch(/price is missing on <page>/);
    expect(text).toMatch(/Gap: \*\*/);
    for (const s of SECRETS) expect(text.toLowerCase()).not.toContain(s);
    // A person's name in `by` is not a role.
    expect(r.groups.find((g) => g.type === "defect")?.roles).toEqual(["other"]);
    // The same holds for what is printed.
    const printed = `${renderRepeats(r)}\n${JSON.stringify(viewOf(r))}`.toLowerCase();
    for (const s of SECRETS) expect(printed).not.toContain(s);
    expect([files(a), files(b)]).toEqual(before);
  });

  it("refuses a drafts folder inside a record it reads", () => {
    const a = migration("acme", leaky("acme"));
    const b = migration("store-b", leaky("store-b"));
    const r = readRepeats([a, b], { knowledge });
    expect(writeDrafts(r, [a, b], join(a, "drafts"))).toEqual({
      error: "--drafts is inside a folder being read: the migrations' records are read-only",
    });
  });
});

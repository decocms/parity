import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { linkCards } from "../../../../hooks/lib/queue-ops.mjs";
import { queueSync } from "../../src/commands/queue.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { linkPrCards } from "../../src/hub/queue.ts";
import { queueOf, readOverlay } from "../../src/hub/queue-overlay.ts";
import { stubParity } from "../helpers/stub-parity.ts";

afterEach(() => setGhRunner());

const rows = (...ids: string[]) => ids.map((id) => ({ id, title: id, status: "todo" }) as { id: string; title: string; status: string; pr?: string });
// [name, card ids, title, branch, expected "id/via" list]. Both implementations answer the same table.
const table: Array<[string, string[], string, string, string[]]> = [
  ["exact id", ["CHECK-ZERO-4", "P-HOME"], "fwup CHECK-ZERO-4: fix cls", "", ["CHECK-ZERO-4/exact"]],
  ["exact beats the shorter card", ["CHECK-ZERO", "CHECK-ZERO-4"], "fwup CHECK-ZERO-4: x", "", ["CHECK-ZERO-4/exact"]],
  ["hyphen-prefix fallback, says so", ["CHECK-ZERO", "P-HOME"], "fwup CHECK-ZERO-4: x", "", ["CHECK-ZERO/prefix:check-zero-4"]],
  ["longest prefix wins", ["CHECK", "CHECK-ZERO"], "CHECK-ZERO-4", "", ["CHECK-ZERO/prefix:check-zero-4"]],
  ["multi-card title", ["F-THUMB", "S-MAP", "P-HOME"], "fwup F-THUMB+S-MAP: thumbs and map", "", ["F-THUMB/exact", "S-MAP/exact"]],
  ["branch only, case-insensitive", ["P-HOME"], "fix home", "fwup/p-home/p-pdp", ["P-HOME/exact"]],
  ["no match", ["CHECK-ZERO-4"], "fwup: unrelated", "fwup/other", []],
  ["a mere substring is not a token", ["B02"], "fix B020 and AB02", "", []],
  ["a bare-word id never matches prose", ["A", "home"], "a fix for the home page", "", []],
];

describe("linkCards / linkPrCards", () => {
  it("has cases (floor)", () => expect(table.length).toBeGreaterThan(6));
  it.each(table)("%s", (_n, ids, title, headRefName, want) => {
    for (const link of [linkCards, linkPrCards]) {
      const q = rows(...ids);
      const got = link(q, { n: 9, number: 9, title, headRefName }, {}).map((l: { card: string; via: string }) => `${l.card}/${l.via}`);
      expect(got).toEqual(want);
      for (const r of q) expect(r.pr !== undefined).toBe(want.some((w) => w.startsWith(`${r.id}/`)));
    }
  });
  it("appends to an existing list, leaves a linked or unreadable card alone", () => {
    for (const link of [linkCards, linkPrCards]) {
      const q = [
        { id: "A-1", pr: "5" },
        { id: "A-2", pr: "9" },
        { id: "A-3", pr: "see issue" },
      ];
      const got = link(q, { n: 9, number: 9, title: "A-1 A-2 A-3" }, {}).map((l: { card: string }) => l.card);
      expect(got).toEqual(["A-1"]);
      expect(q.map((r) => r.pr)).toEqual(["5,9", "9", "see issue"]);
    }
  });
});

describe("parity queue sync links PRs the run opened", () => {
  it("links by title, moves the card on the PR's state, emits card-pr-linked, is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-link-"));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ target: { repo: "o/r" }, queue: [...rows("CHECK-ZERO-4", "F-THUMB", "S-MAP"), { id: "OLD-1", title: "old", pr: "3", status: "todo" }] }),
    );
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: "2026-11-19T10:00:00Z", type: "x" })}\n`);
    const list = [
      { number: 86, title: "fwup CHECK-ZERO-4: x", headRefName: "b1", state: "MERGED", mergedAt: "2026-11-19T11:00:00Z" },
      { number: 90, title: "fwup F-THUMB+S-MAP: y", headRefName: "b2", state: "OPEN" },
      { number: 91, title: "OLD-1 again", headRefName: "b3", state: "OPEN" },
    ];
    const seen: string[][] = [];
    setGhRunner(async (args) => {
      seen.push(args);
      if (args[1] === "list") return JSON.stringify(list);
      const v = list.find((p) => String(p.number) === args[2]);
      if (!v) throw new Error("gh down");
      return JSON.stringify(v);
    });
    await queueSync(dir);
    // the listing carries the states: no `pr view` for a PR it already answered
    expect(seen.filter((a) => a[1] === "view")).toEqual([["pr", "view", "3", "--repo", "o/r", "--json", expect.any(String)]]);
    expect(seen.find((a) => a[1] === "list")).toContain("created:>=2026-11-19");
    const q = queueOf(dir, JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"))) as Array<{ id: string; pr?: string; status: string }>;
    expect(q.map((r: { id: string; pr?: string; status: string }) => `${r.id}:${r.pr}:${r.status}`)).toEqual([
      "CHECK-ZERO-4:86:done",
      "F-THUMB:90:in_review",
      "S-MAP:90:in_review",
      "OLD-1:3,91:todo", // a PR on no card yet is appended even to a card that has one
    ]);
    const ev = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(ev.filter((e) => e.type === "card-pr-linked").map((e) => `${e.card}:${e.pr}:${e.by}`)).toEqual([
      "CHECK-ZERO-4:86:queue-sync",
      "F-THUMB:90:queue-sync",
      "S-MAP:90:queue-sync",
      "OLD-1:91:queue-sync",
    ]);
    const before = readFileSync(join(dir, "migration.json"), "utf8");
    await queueSync(dir);
    expect(readFileSync(join(dir, "migration.json"), "utf8")).toBe(before);
  });
});

describe("parity queue sync records follow-up links", () => {
  it("emits card-followup once for a queue row that names its origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-fwup-"));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        queue: [
          { id: "B04b", title: "port hero", status: "done" },
          { id: "B04b-3", title: "hero srcset", status: "todo", followupOf: "B04b", foundBy: "parity", reason: "srcset widths lost" },
          { id: "R-SEG", title: "segments", status: "todo", followupOf: "B04b" },
        ],
      }),
    );
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: "2026-11-19T10:00:00Z", type: "x" })}\n`);
    setGhRunner(async () => {
      throw new Error("gh down");
    });
    await queueSync(dir);
    await queueSync(dir);
    const ev = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const f = ev.filter((e) => e.type === "card-followup");
    expect(f).toHaveLength(2);
    expect(f[0]).toMatchObject({ card: "B04b-3", of: "B04b", foundBy: "parity-compare", reason: "srcset widths lost", by: "queue-sync" });
    expect(f[1]).toMatchObject({ card: "R-SEG", of: "B04b", foundBy: "unknown", reason: "segments" });
    // a dry run writes nothing
    const d2 = mkdtempSync(join(tmpdir(), "parity-fwup-"));
    writeFileSync(join(d2, "migration.json"), JSON.stringify({ queue: [{ id: "X-2", status: "todo", followupOf: "X" }] }));
    writeFileSync(join(d2, "events.jsonl"), "");
    await queueSync(d2, { dryRun: true });
    expect(readFileSync(join(d2, "events.jsonl"), "utf8")).toBe("");
  });
});

describe("parity queue sync on a real run's titles", () => {
  const prs = [
    [95, "fwup CHECK-ZERO-7: widen legacy saved shapes", "fwup/check-zero-7"],
    [93, "fwup CHECK-ZERO-6: widen Redesign saved shapes", "fwup/check-zero-6"],
    [92, "fwup P-HOME2: trim ProductShelf hydration payload", "fwup/p-home2"],
    [90, "fwup F-THUMB+S-MAP: thumbnail import and sitemap", "fwup/f-thumb-s-map"],
    [87, "fwup P-HOME/P-PDP: slim the shelf", "fwup/p-home"],
    [86, "fwup CHECK-ZERO-4: widen shapes", "fwup/check-zero-4"],
  ].map(([number, title, headRefName]) => ({ number, title, headRefName, state: "MERGED", mergedAt: "2026-11-19T12:00:00Z" }));
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-link-live-"));
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ target: { repo: "o/r" }, queue: rows("CHECK-ZERO", "P-HOME", "P-HOME2", "F-THUMB", "S-MAP", "P-PDP") }));
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: "2026-11-19T03:18:02.478Z", type: "heartbeat" })}\n`);
    setGhRunner(async (args) => {
      if (args[1] === "list") return JSON.stringify(prs);
      const v = prs.find((p) => String(p.number) === args[2]);
      if (!v) throw new Error("gh down");
      return JSON.stringify(v);
    });
    return dir;
  };
  const prOf = (dir: string) =>
    Object.fromEntries((queueOf(dir, JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"))) as Array<{ id: string; pr?: string }>).map((r: { id: string; pr?: string }) => [r.id, r.pr]));
  const want = { "CHECK-ZERO": "95,93,86", "P-HOME": "87", "P-HOME2": "92", "F-THUMB": "90", "S-MAP": "90", "P-PDP": "87" };
  const snapshot = (dir: string) => ["migration.json", "events.jsonl", "queue-sync.json", "pr-state.json"].map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null));
  it("a dry run reports the links and writes nothing anywhere", async () => {
    const dir = setup();
    const before = snapshot(dir);
    const { changes, links } = await queueSync(dir, { dryRun: true });
    expect(links.length).toBe(8);
    expect(changes.map((c) => `${c.card}:${c.to}`).sort()).toEqual(["CHECK-ZERO:done", "F-THUMB:done", "P-HOME2:done", "P-HOME:done", "P-PDP:done", "S-MAP:done"]);
    expect(snapshot(dir)).toEqual(before); // byte-equal: no event, no overlay, no PR-state cache
  });
  it("a real run seeds pr-state.json from the listing", async () => {
    const dir = setup();
    await queueSync(dir);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")).prs).sort()).toEqual(["86", "87", "90", "92", "93", "95"]);
  });
  it("a PR opened later is appended to a card that already has one", async () => {
    const dir = setup();
    await queueSync(dir);
    prs.push({ number: 99, title: "fwup CHECK-ZERO-9: more", headRefName: "fwup/check-zero-9", state: "OPEN", mergedAt: undefined } as never);
    await queueSync(dir);
    expect(prOf(dir)["CHECK-ZERO"]).toBe("95,93,86,99");
    await queueSync(dir);
    expect(prOf(dir)["CHECK-ZERO"]).toBe("95,93,86,99"); // idempotent
    prs.pop();
  });
  it("a real run gives every card all its PRs, P-HOME2 is not P-HOME", async () => {
    const dir = setup();
    await queueSync(dir);
    expect(prOf(dir)).toEqual(want);
  });
});

describe("queue-from-gh hook links by title", () => {
  const hook = resolve(__dirname, "..", "..", "..", "..", "hooks", "queue-from-gh.mjs");
  it("a merge by runner with no card line reaches both cards its title names", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-qlink-"));
    mkdirSync(join(dir, ".parity"));
    mkdirSync(join(dir, "bin"));
    const view = { number: 90, state: "MERGED", mergedAt: "2026-01-02T00:00:00Z", title: "fwup F-THUMB+S-MAP: y", headRefName: "fwup/x" };
    writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\necho '${JSON.stringify(view)}'\n`);
    chmodSync(join(dir, "bin", "gh"), 0o755);
    stubParity(join(dir, "bin"));
    const f = join(dir, ".parity", "migration.json");
    writeFileSync(f, JSON.stringify({ phase: "triage", target: { repo: "o/r" }, queue: rows("F-THUMB", "S-MAP", "P-HOME") }));
    execFileSync("node", [hook], {
      input: JSON.stringify({ tool_name: "Bash", cwd: dir, agent_type: "runner", tool_input: { command: "gh pr merge 90 --squash" }, tool_response: { stdout: "", stderr: "" } }),
      cwd: dir,
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    });
    const q = queueOf(join(dir, ".parity"), JSON.parse(readFileSync(f, "utf8"))) as Array<{ id: string; pr?: string; status: string }>;
    expect(q.map((r: { id: string; pr?: string; status: string }) => `${r.id}:${r.pr}:${r.status}`)).toEqual(["F-THUMB:90:done", "S-MAP:90:done", "P-HOME:undefined:todo"]);
    const ev = readFileSync(join(dir, ".parity", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(ev.filter((e) => e.type === "card-pr-linked").map((e) => `${e.card}:${e.by}:${e.via}`)).toEqual(["F-THUMB:hook:merge:exact", "S-MAP:hook:merge:exact"]);
  });
});

describe("queueSync killed mid-way", () => {
  it("leaves the links it emitted written, and the next sync resumes without re-emitting them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-killed-"));
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ target: { repo: "o/r" }, queue: [{ id: "B-1", title: "one", status: "todo", pr: null }] }));
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", type: "phase-change" })}\n`);
    // Every `gh pr view` fails, as when GitHub is down. The link must already be on disk when the
    // lookups start (it used to be written after them, so a sync killed there left events and no link).
    const linkedBeforeLookup: boolean[] = [];
    setGhRunner((args: string[]) => {
      if (args[1] === "list") return Promise.resolve(JSON.stringify([{ number: 12, title: "fix B-1", headRefName: "x" }]));
      linkedBeforeLookup.push(readOverlay(dir)["B-1"]?.pr === "12");
      return Promise.reject(new Error("gh down"));
    });
    await queueSync(dir);
    expect(linkedBeforeLookup).toEqual([true]);
    // nothing compared: no `syncedAt`, so the next Stop/watch tries again instead of trusting this one
    expect(existsSync(join(dir, "pr-state.json")) && JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")).syncedAt).toBeFalsy();
    const events = () => readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter((l) => l.includes("card-pr-linked"));
    expect(readOverlay(dir)["B-1"]).toMatchObject({ pr: "12" });
    expect(events().length).toBe(1);
    await queueSync(dir);
    expect(events().length).toBe(1);
  });
});

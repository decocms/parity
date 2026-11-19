import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { linkCards } from "../../../../hooks/lib/queue-ops.mjs";
import { queueSync } from "../../src/commands/queue.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { linkPrCards } from "../../src/hub/queue.ts";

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
      const u = [{ id: "A-1", pr: "5" }, { id: "A-2" }];
      expect(link(u, { n: 9, number: 9, title: "A-1 A-2" }, { onlyUnlinked: true }).map((l: { card: string }) => l.card)).toEqual(["A-2"]);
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
    expect(seen.find((a) => a[1] === "list")).toContain("created:>=2026-11-19");
    const q = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).queue;
    expect(q.map((r: { id: string; pr?: string; status: string }) => `${r.id}:${r.pr}:${r.status}`)).toEqual([
      "CHECK-ZERO-4:86:done",
      "F-THUMB:90:in_review",
      "S-MAP:90:in_review",
      "OLD-1:3:todo", // already linked: untouched
    ]);
    const ev = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(ev.filter((e) => e.type === "card-pr-linked").map((e) => `${e.card}:${e.pr}:${e.by}`)).toEqual([
      "CHECK-ZERO-4:86:queue-sync",
      "F-THUMB:90:queue-sync",
      "S-MAP:90:queue-sync",
    ]);
    const before = readFileSync(join(dir, "migration.json"), "utf8");
    await queueSync(dir);
    expect(readFileSync(join(dir, "migration.json"), "utf8")).toBe(before);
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
    const f = join(dir, ".parity", "migration.json");
    writeFileSync(f, JSON.stringify({ phase: "triage", target: { repo: "o/r" }, queue: rows("F-THUMB", "S-MAP", "P-HOME") }));
    execFileSync("node", [hook], {
      input: JSON.stringify({ tool_name: "Bash", cwd: dir, agent_type: "runner", tool_input: { command: "gh pr merge 90 --squash" }, tool_response: { stdout: "", stderr: "" } }),
      cwd: dir,
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    });
    const q = JSON.parse(readFileSync(f, "utf8")).queue;
    expect(q.map((r: { id: string; pr?: string; status: string }) => `${r.id}:${r.pr}:${r.status}`)).toEqual(["F-THUMB:90:done", "S-MAP:90:done", "P-HOME:undefined:todo"]);
    const ev = readFileSync(join(dir, ".parity", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(ev.filter((e) => e.type === "card-pr-linked").map((e) => `${e.card}:${e.by}:${e.via}`)).toEqual(["F-THUMB:hook:merge:exact", "S-MAP:hook:merge:exact"]);
  });
});

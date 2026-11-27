import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { learnTools } from "../../src/mcp/learn-tools.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { ev, toJsonl } from "../timeline/helpers.ts";

const tmps: Array<{ cleanup: () => void }> = [];
afterEach(() => {
  for (const t of tmps.splice(0)) t.cleanup();
});
const tmp = () => {
  const t = makeTmpDir("parity-mcp-learn-");
  tmps.push(t);
  return t.path;
};
const sh = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

/** A store's `.parity/` where review sent card C12 back as R-FIX after the porter shipped it. */
function storeLog() {
  const dir = join(tmp(), "acme", ".parity");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "events.jsonl"),
    toJsonl([
      ev(0, "agent-start", { agent: "parity:porter", id: "p1", task: "port C12", card: "C12" }),
      ev(5, "agent-stop", { agent: "parity:porter", id: "p1", card: "C12", ok: true }),
      ev(60, "card-followup", {
        card: "R-FIX",
        of: "C12",
        foundBy: "review",
        reason: "cache keyed by URL only",
      }),
    ]),
  );
  return dir;
}

/** A parity-like checkout with a bare origin, so the writer can branch from origin/main. */
function parityRepo() {
  const root = tmp();
  const seed = join(root, "seed");
  mkdirSync(join(seed, "skills/knowledge/vtex"), { recursive: true });
  writeFileSync(join(seed, "skills/knowledge/INDEX.md"), "## VTEX\n\n| Path | When |\n|---|---|\n");
  writeFileSync(join(seed, "skills/knowledge/vtex/cache.md"), "# Cache\n\nkey: the URL\n");
  sh(seed, "init", "-q", "-b", "main");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-qm", "init");
  spawnSync("git", ["clone", "-q", "--bare", seed, join(root, "origin.git")]);
  spawnSync("git", ["clone", "-q", join(root, "origin.git"), join(root, "parity")]);
  return join(root, "parity");
}

describe("learn over MCP", () => {
  it("LEARN_REPORT lists the card that shipped a defect, from the server's own .parity/", async () => {
    const [report] = learnTools({ planDir: storeLog() });
    const r = await report!.handler({});
    expect(r.isError).toBeFalsy();
    const out = JSON.parse((r.content[0] as { text: string }).text);
    expect(out.migrations[0]).toMatchObject({ name: "acme", defects: 1 });
    expect(out.defects).toMatchObject([
      {
        migration: "acme",
        card: "C12",
        followups: ["R-FIX"],
        reasons: ["cache keyed by URL only"],
      },
    ]);
  });

  it("LEARN_REPORT says why when there is nothing to read", async () => {
    const [report] = learnTools({ planDir: join(tmp(), "nothing") });
    const r = await report!.handler({});
    expect(r.isError).toBe(true);
  });

  it("LEARN_WRITE writes the lesson for a follow-up id on its own branch", async () => {
    const repo = parityRepo();
    let asked = "";
    const [, write] = learnTools({
      planDir: storeLog(),
      lessonAgent: async (cwd, prompt) => {
        asked = prompt;
        writeFileSync(
          join(cwd, "skills/knowledge/vtex/cache.md"),
          "# Cache\n\nkey: URL + segment\n",
        );
        return "TITLE: Cache keyed by the segment\nSKILL: skills/knowledge/vtex/cache.md";
      },
    });
    expect(write!.writes).toBe(true);
    const r = await write!.handler({ card: "R-FIX", repo });
    const out = JSON.parse((r.content[0] as { text: string }).text);
    expect(r.isError).toBeFalsy();
    expect(asked).toContain("cache keyed by URL only");
    expect(out).toMatchObject({
      ok: true,
      target: { card: "C12" },
      files: ["skills/knowledge/vtex/cache.md"],
      title: "Cache keyed by the segment",
    });
    expect(out.branch).toMatch(/^learn\//);
  });

  it("LEARN_WRITE refuses without a parity checkout", async () => {
    const [, write] = learnTools({ planDir: storeLog(), lessonAgent: async () => "" });
    const r = await write!.handler({ card: "C12", repo: tmp(), knowledge: tmp() });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toMatch(/not a parity checkout/);
  });
});

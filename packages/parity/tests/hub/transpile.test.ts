import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { lastTranspile, runTranspile, transpilerFor } from "../../src/hub/transpile.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
const CONFIRMED = {
  mode: "autonomous",
  confirmedAt: "2026-12-30T10:00:00.000Z",
  confirmedBy: { who: "ana", at: "2026-12-30T10:00:00.000Z" },
};

beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", "main");
  // The target checkout as the target step leaves it for this pair: a copy of the deco-fresh source.
  writeFileSync(join(r.work, "deno.json"), '{ "imports": { "@deco/deco": "jsr:@deco/deco@1" } }\n');
  writeFileSync(join(r.work, "fresh.gen.ts"), "export default {};\n");
  mkdirSync(join(r.work, "sections"));
  writeFileSync(join(r.work, "sections", "Hero.tsx"), "export default () => <div />;\n");
  writeFileSync(join(r.work, ".gitignore"), "node_modules/\n");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "source copy");
  setup();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

function setup(over: Record<string, unknown> = {}) {
  writeFileSync(
    join(r.dir, "migration.json"),
    JSON.stringify({
      phase: "transpile",
      autonomy: CONFIRMED,
      source: { kind: "deco-fresh", repo: join(r.path, "source-store") },
      target: { platform: "tanstack-deco", dir: r.work },
      ...over,
    }),
  );
}

/** A scripted transpiler: writes what deco-migrate would, and records each command it was given. */
function transpiler(o: { exit?: number; write?: boolean } = {}) {
  const calls: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const run = async (argv: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
    calls.push({ argv, cwd: opts.cwd, env: opts.env });
    if (o.write !== false && argv.includes("deco-migrate")) {
      writeFileSync(join(opts.cwd, "wrangler.jsonc"), '{ "name": "acme" }\n');
      writeFileSync(join(opts.cwd, "package.json"), "{}\n");
      mkdirSync(join(opts.cwd, "node_modules", "x"), { recursive: true });
      writeFileSync(join(opts.cwd, "node_modules", "x", "i.js"), "\n");
      writeFileSync(join(opts.cwd, "sections", "Hero.tsx"), "export default () => <div></div>;\n");
    }
    return { exit: o.exit ?? 0, out: "ok", err: o.exit ? "boom" : "" };
  };
  return { calls, run };
}
const run = (t: ReturnType<typeof transpiler>, env: NodeJS.ProcessEnv = { PATH: "/usr/bin" }) =>
  runTranspile({ dir: r.dir }, { run: t.run, env });

describe("the transpiler step", () => {
  it("knows which pairs have one", () => {
    expect(transpilerFor("deco-fresh", "tanstack-deco")).toMatchObject({
      transpiler: { name: "deco-migrate" },
    });
    for (const [s, t] of [
      ["deco-fresh", "faststore-v4"],
      ["vtex-io", "tanstack-deco"],
      ["wake", "tanstack-deco"],
      ["live-only", "tanstack-deco"],
    ] as const)
      expect(transpilerFor(s, t), `${s} → ${t}`).toHaveProperty("reason");
  });

  it("runs once in the target checkout, without the control plane's variables, and commits what it produced", async () => {
    const t = transpiler();
    const before = git(r.work, "rev-parse", "HEAD");
    const out = await run(t, { PATH: "/usr/bin", DECO_CONTROL_PLANE_TOKEN: "x", DECO_ORG: "acme" });
    expect(out).toMatchObject({
      status: "transpiled",
      pair: "deco-fresh → tanstack-deco",
      transpiler: "deco-migrate",
      produced: { added: 2, modified: 1, deleted: 0, renamed: 0 },
    });
    expect(t.calls.map((c) => c.argv.join(" "))).toEqual([
      "npx -y -p @decocms/blocks-cli deco-migrate --verbose",
      "bun run generate",
    ]);
    expect(t.calls.every((c) => c.cwd === r.work)).toBe(true);
    expect(t.calls[0]?.env).toEqual({ PATH: "/usr/bin" });
    expect(git(r.work, "rev-list", "--count", `${before}..HEAD`)).toBe("1");
    expect(out.status === "transpiled" && out.commit).toBe(git(r.work, "rev-parse", "HEAD"));
    expect(git(r.work, "status", "--porcelain")).toBe("");
    expect(lastTranspile(readEvents(r.dir))).toEqual({ status: "transpiled" });

    // A second run would overwrite what came after: refused, and nothing runs.
    const again = transpiler();
    expect(await run(again)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("ran already"),
    });
    expect(again.calls).toHaveLength(0);
  });

  it("a pair without one goes to porting, and says so", async () => {
    setup({ source: { kind: "vtex-io" } });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "none",
      next: "porting",
      reason: expect.stringContaining("vtex-io"),
    });
    expect(t.calls).toHaveLength(0);
    expect(readEvents(r.dir).filter((e) => e.type === "transpile-end")).toEqual([
      expect.objectContaining({ status: "none", next: "porting" }),
    ]);
  });

  it("an unknown pair is a failure, not a pair without a transpiler", async () => {
    setup({ source: {} });
    expect(await run(transpiler())).toMatchObject({ status: "failed" });
  });

  it("refuses a target with ported work", async () => {
    writeFileSync(
      join(r.dir, "migration-plan.json"),
      JSON.stringify({
        components: [
          { name: "Hero", status: "done" },
          { name: "Footer", status: "pending" },
        ],
        pages: [],
      }),
    );
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("component Hero (done)"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("a plan with nothing ported yet does not stop it", async () => {
    writeFileSync(
      join(r.dir, "migration-plan.json"),
      JSON.stringify({
        components: [
          { name: "Hero", status: "pending" },
          { name: "Old", status: "skipped" },
        ],
        pages: [{ path: "/", status: "pending" }],
      }),
    );
    expect(await run(transpiler())).toMatchObject({ status: "transpiled" });
  });

  it("refuses a checkout that is already the target's tree, or not the source's", async () => {
    writeFileSync(join(r.work, "wrangler.jsonc"), "{}\n");
    git(r.work, "add", "-A");
    git(r.work, "commit", "-qm", "already");
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("already a tanstack-deco tree"),
    });
    git(r.work, "rm", "-q", "wrangler.jsonc", "fresh.gen.ts");
    git(r.work, "commit", "-qm", "neither");
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not a deco-fresh tree"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("refuses a dirty checkout, and the source repository itself", async () => {
    writeFileSync(join(r.work, "sections", "Hero.tsx"), "someone's work\n");
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("uncommitted"),
    });
    git(r.work, "checkout", "--", ".");
    setup({ source: { kind: "deco-fresh", repo: r.work } });
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("source repository"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("a failed command, or one that leaves no target tree, is a failure", async () => {
    const t = transpiler({ exit: 1 });
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 1"),
    });
    // Its partial output is left and named; the next run refuses it and says where it started.
    const head = git(r.work, "rev-parse", "HEAD");
    expect(await run(transpiler())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining(`git reset --hard ${head}`),
    });
    git(r.work, "reset", "-q", "--hard");
    git(r.work, "clean", "-qfd");
    expect(await run(transpiler({ write: false }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("still not a tanstack-deco tree"),
    });
  });

  it("never commits installed dependencies", async () => {
    writeFileSync(join(r.work, ".gitignore"), "");
    git(r.work, "commit", "-qam", "no ignore");
    expect(await run(transpiler())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("node_modules"),
    });
    expect(git(r.work, "diff", "--cached", "--name-only")).toBe("");
    expect(existsSync(join(r.work, "wrangler.jsonc"))).toBe(true);
    expect(readFileSync(join(r.work, ".gitignore"), "utf8")).toBe("");
  });

  it("does not start without a confirmed contract", async () => {
    setup({ autonomy: {} });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not confirmed"),
    });
    expect(t.calls).toHaveLength(0);
  });
});

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchInput } from "../../src/hub/dispatch.ts";
import { runScaffold } from "../../src/hub/scaffold.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { runProcess } from "../../src/hub/worker.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
const BRANCH = "parity/migration";
const ENV = { PATH: process.env.PATH ?? "/usr/bin", HOME: process.env.HOME ?? "/" };
const CONFIRMED = {
  mode: "autonomous",
  confirmedAt: "2026-12-30T10:00:00.000Z",
  confirmedBy: { who: "ana", at: "2026-12-30T10:00:00.000Z" },
};
const ITEMS = [
  "headers-immutable",
  "theme-block",
  "font-flattened",
  "ci-opt-in",
  "dev-server-restart",
];

/** The transpiler's output, pushed to the migration branch: a theme saved as `Deco`, Google Fonts, perf CI. */
function transpiled(
  o: { deco?: boolean; theme?: boolean; fonts?: boolean; headers?: string } = {},
) {
  const blocks = join(r.work, ".deco", "blocks");
  mkdirSync(blocks, { recursive: true });
  mkdirSync(join(r.work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(r.work, "wrangler.jsonc"), '{ "name": "acme" }\n');
  writeFileSync(join(r.work, ".gitignore"), "node_modules/\n");
  writeFileSync(join(r.work, ".github", "workflows", "perf.yml"), "on: pull_request\n");
  if (o.deco !== false)
    writeFileSync(
      join(blocks, "Deco.json"),
      `{ "font": { "__resolveType": "${o.fonts === false ? "x" : "website/loaders/fonts/googleFonts.ts"}" } }\n`,
    );
  if (o.theme) writeFileSync(join(blocks, "Theme.json"), '{ "kept": true }\n');
  if (o.headers !== undefined) {
    mkdirSync(join(r.work, "public"), { recursive: true });
    writeFileSync(join(r.work, "public", "_headers"), o.headers);
  }
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "transpiled");
  git(r.work, "push", "-q", "origin", `HEAD:${BRANCH}`);
}

function setup(target: Record<string, unknown> = {}) {
  writeFileSync(
    join(r.dir, "migration.json"),
    JSON.stringify({
      phase: "migrate-script",
      autonomy: CONFIRMED,
      source: { kind: "deco-fresh" },
      target: {
        platform: "tanstack-deco",
        dir: r.work,
        repo: "acme/acme-tanstack",
        branch: BRANCH,
        defaultBranch: "main",
        ...target,
      },
    }),
  );
  writeFileSync(
    join(r.dir, "events.jsonl"),
    `${JSON.stringify({ ts: new Date().toISOString(), type: "transpile-end", status: "transpiled" })}\n`,
  );
}

/** A builder that does what `act` does in its worktree, and answers `items`. */
function builder(
  items: Array<{ id: string; status: string; why: string }>,
  act: (cwd: string) => void = () => {},
) {
  const calls: DispatchInput[] = [];
  const dispatch = vi.fn(async (input: DispatchInput) => {
    calls.push(input);
    act(input.cwd);
    return {
      status: "done" as const,
      dispatchId: "d-1",
      sessionId: null,
      costUsd: null,
      stepsLost: 0,
      text: `done\nPARITY_RESULT: ${JSON.stringify({ items })}`,
    };
  });
  return { calls, dispatch };
}
const rename = (cwd: string) => {
  const b = join(cwd, ".deco", "blocks");
  renameSync(join(b, "Deco.json"), join(b, "Theme.json"));
};
const optIn = (cwd: string) =>
  writeFileSync(
    join(cwd, ".github", "workflows", "perf.yml"),
    "on:\n  pull_request:\n    types: [labeled]\n",
  );
const onBranch = (path: string) => {
  try {
    return git(r.remote, "show", `${BRANCH}:${path}`);
  } catch {
    return null;
  }
};
const decisions = () =>
  readEvents(r.dir).filter((e) => e.type === "decision" && e.surface === "scaffold");

beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", BRANCH);
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

describe("the scaffold's checklist after the transpiler", () => {
  it("fixes each item on the migration branch, says each as a decision, and never runs twice", async () => {
    transpiled();
    setup();
    const b = builder(
      [
        { id: "theme-block", status: "done", why: "Deco.json renamed to Theme.json" },
        { id: "font-flattened", status: "done", why: "family and styleSheet" },
        { id: "ci-opt-in", status: "done", why: "perf runs on a label" },
      ],
      (cwd) => {
        rename(cwd);
        optIn(cwd);
      },
    );
    const out = await runScaffold({ dir: r.dir }, { env: ENV, dispatch: b.dispatch });
    expect(out).toMatchObject({ status: "done", dispatchId: "d-1" });
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]?.agent).toBe("builder");
    expect(b.calls[0]?.prompt).toContain("theme-block, font-flattened, ci-opt-in");
    expect(onBranch("public/_headers")).toContain("/assets/*");
    expect(onBranch(".deco/blocks/Theme.json")).toContain("googleFonts");
    expect(onBranch(".deco/blocks/Deco.json")).toBeNull();
    expect(onBranch(".github/workflows/perf.yml")).toContain("labeled");
    const said = decisions();
    expect(said).toHaveLength(ITEMS.length);
    expect(said.map((e) => e.decision).sort()).toEqual([...ITEMS].sort());
    expect(said.every((e) => typeof e.why === "string" && e.why)).toBe(true);

    // A resume: nothing runs, nothing is said again.
    const tip = git(r.remote, "rev-parse", BRANCH);
    const again = builder([]);
    expect(await runScaffold({ dir: r.dir }, { env: ENV, dispatch: again.dispatch })).toMatchObject(
      {
        status: "done",
      },
    );
    expect(again.calls).toHaveLength(0);
    expect(decisions()).toHaveLength(ITEMS.length);
    expect(git(r.remote, "rev-parse", BRANCH)).toBe(tip);
  });

  it("appends the cache rule to a file whose rule for every path sets only security headers", async () => {
    // The second rule's Cache-Control is another path's: it says nothing about /assets/*.
    const headers =
      "/*\n  X-Frame-Options: DENY\n\n/fonts/*\n  Cache-Control: public, max-age=60\n";
    transpiled({ deco: false, headers });
    setup({ actions: "disabled" });
    const b = builder([]);
    expect(await runScaffold({ dir: r.dir }, { env: ENV, dispatch: b.dispatch })).toMatchObject({
      status: "done",
    });
    expect(onBranch("public/_headers")).toContain(`${headers.trim()}\n/assets/*\n  Cache-Control:`);
    expect(decisions().find((e) => e.decision === "headers-immutable")?.status).toBe("done");
  });

  it("dispatches nobody when code can tell nothing is left, and still says every item", async () => {
    transpiled({
      deco: false,
      headers: "/*\n  X-Frame-Options: DENY\n  Cache-Control: public, max-age=60\n",
    });
    setup({ actions: "disabled" });
    const b = builder([]);
    const tip = git(r.remote, "rev-parse", BRANCH);
    expect(await runScaffold({ dir: r.dir }, { env: ENV, dispatch: b.dispatch })).toMatchObject({
      status: "done",
    });
    expect(b.calls).toHaveLength(0);
    const said = decisions();
    expect(said).toHaveLength(ITEMS.length);
    expect(said.every((e) => e.status === "not-needed")).toBe(true);
    expect(said.find((e) => e.decision === "ci-opt-in")?.why).toContain("Actions is off");
    // `/*` covers `/assets/*`: the file is left as it is, and nothing was committed.
    expect(git(r.remote, "rev-parse", BRANCH)).toBe(tip);
  });

  it("never renames over an existing Theme.json: kept, said, and a person asked", async () => {
    transpiled({ theme: true, fonts: false });
    setup({ actions: "disabled" });
    const b = builder([]);
    expect(await runScaffold({ dir: r.dir }, { env: ENV, dispatch: b.dispatch })).toMatchObject({
      status: "done",
    });
    expect(b.calls).toHaveLength(0);
    expect(onBranch(".deco/blocks/Theme.json")).toContain("kept");
    expect(decisions().find((e) => e.decision === "theme-block")?.why).toContain(
      "kept the existing Theme.json",
    );
    const q = readFileSync(join(r.dir, "questions.jsonl"), "utf8");
    expect(q).toContain("migrate-script: theme-block-conflict");
  });

  it("asks about the two theme blocks once the step went through, not on a try that failed", async () => {
    transpiled({ theme: true });
    setup({ actions: "disabled" });
    const asked = () =>
      existsSync(join(r.dir, "questions.jsonl"))
        ? readFileSync(join(r.dir, "questions.jsonl"), "utf8").trim().split("\n").length
        : 0;
    const lost = builder([{ id: "font-flattened", status: "not-done", why: "no idea" }]);
    for (let i = 0; i < 2; i++)
      expect(
        await runScaffold({ dir: r.dir }, { env: ENV, dispatch: lost.dispatch }),
      ).toMatchObject({ status: "failed" });
    expect(asked()).toBe(0);
    const ok = builder([{ id: "font-flattened", status: "not-needed", why: "in that shape" }]);
    expect(await runScaffold({ dir: r.dir }, { env: ENV, dispatch: ok.dispatch })).toMatchObject({
      status: "done",
    });
    expect(asked()).toBe(1);
  });

  it("an item the builder did not do, or a rename it did not make, fails by name and pushes nothing", async () => {
    transpiled();
    setup();
    const tip = git(r.remote, "rev-parse", BRANCH);
    const skipped = builder([
      { id: "theme-block", status: "done", why: "renamed" },
      { id: "font-flattened", status: "not-done", why: "the loader is custom" },
    ]);
    const out = await runScaffold({ dir: r.dir }, { env: ENV, dispatch: skipped.dispatch });
    expect(out.status).toBe("failed");
    expect(out.status === "failed" && out.reason).toContain(
      "font-flattened (the loader is custom)",
    );
    expect(out.status === "failed" && out.reason).toContain("ci-opt-in (not answered)");

    const claimed = builder(
      [
        { id: "theme-block", status: "done", why: "renamed" },
        { id: "font-flattened", status: "not-needed", why: "flat already" },
        { id: "ci-opt-in", status: "done", why: "label" },
      ],
      optIn,
    );
    const lied = await runScaffold({ dir: r.dir }, { env: ENV, dispatch: claimed.dispatch });
    expect(lied.status === "failed" && lied.reason).toContain("still has Deco.json");
    expect(git(r.remote, "rev-parse", BRANCH)).toBe(tip);
    expect(existsSync(join(r.work, "public", "_headers"))).toBe(false);
    expect(decisions()).toHaveLength(0);
  });

  it("does not start before the transpiler went through", async () => {
    transpiled();
    setup();
    writeFileSync(join(r.dir, "events.jsonl"), "");
    const b = builder([]);
    expect(await runScaffold({ dir: r.dir }, { env: ENV, dispatch: b.dispatch })).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("the transpiler has not run"),
    });
    expect(b.calls).toHaveLength(0);
  });
});

describe("on the default branch of a repository that is the migration's own (#1078)", () => {
  /** Real git; `gh` answered here, never the network. */
  const gh: string[] = [];
  const run: Run = async (argv, o) => {
    if (argv[0] !== "gh") return runProcess(argv, o);
    gh.push(argv.join(" "));
    if (argv[1] === "pr" && argv[2] === "list") return { exit: 0, out: "[]", err: "" };
    if (argv[1] === "pr" && argv[2] === "create")
      return { exit: 0, out: "https://github.com/acme/acme-tanstack/pull/3\n", err: "" };
    return { exit: 1, out: "", err: "not faked" };
  };
  const own = (target: Record<string, unknown> = {}) => {
    git(r.work, "push", "-q", "origin", "HEAD:main");
    setup({ branch: "main", ...target });
    const state = JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));
    state.autonomy = {
      ...CONFIRMED,
      contract: {
        merge: { by: "hub", repo: "acme/acme-tanstack", base: "main", migrationOnly: true },
      },
    };
    writeFileSync(join(r.dir, "migration.json"), JSON.stringify(state));
  };
  beforeEach(() => {
    gh.length = 0;
  });

  it("what the hub fixed itself is pushed straight to it", async () => {
    transpiled({ deco: false, headers: "" });
    own({ actions: "disabled" });
    const tip = git(r.remote, "rev-parse", "main");
    const b = builder([]);
    const out = await runScaffold({ dir: r.dir }, { env: ENV, run, dispatch: b.dispatch });
    expect(out).toMatchObject({ status: "done" });
    expect(b.calls).toHaveLength(0);
    expect(git(r.remote, "rev-parse", "main~1")).toBe(tip);
    expect(git(r.remote, "show", "main:public/_headers")).toContain("/assets/*");
    expect(gh).toEqual([]);
  });

  it("what the builder wrote goes in a PR, never straight to it", async () => {
    transpiled();
    own();
    const tip = git(r.remote, "rev-parse", "main");
    const b = builder(
      [
        { id: "theme-block", status: "done", why: "renamed" },
        { id: "font-flattened", status: "done", why: "flattened" },
        { id: "ci-opt-in", status: "done", why: "on a label" },
      ],
      (cwd) => {
        rename(cwd);
        optIn(cwd);
      },
    );
    const out = await runScaffold({ dir: r.dir }, { env: ENV, run, dispatch: b.dispatch });
    expect(b.calls).toHaveLength(1);
    expect(out.status).not.toBe("done");
    expect(git(r.remote, "rev-parse", "main")).toBe(tip);
    expect(gh.filter((c) => c.startsWith("gh pr create"))).toHaveLength(1);
    expect(readEvents(r.dir).filter((e) => e.type === "hub-pushed")).toEqual([]);
  });
});

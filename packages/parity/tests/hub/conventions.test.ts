import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { runConventions } from "../../src/hub/conventions.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";
import { git, rig } from "./dispatch.rig.ts";

const CONFIRMED = { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" };
const ENV = { ...process.env, GH_TOKEN: "org-token" };
let r: ReturnType<typeof rig>;

beforeEach(() => {
  // A remote whose `trunk` holds a.txt, and a checkout on another branch: scout reads trunk, not the checkout.
  r = rig("trunk", "fix/7-menu");
  setState();
});
afterEach(() => r.cleanup());

function setState(over: Record<string, unknown> = {}) {
  writeFileSync(
    join(r.dir, "migration.json"),
    JSON.stringify({
      phase: "template-bootstrap",
      autonomy: CONFIRMED,
      source: { prodUrl: "https://shop.example.com", kind: "vtex-io" },
      target: { platform: "tanstack-deco", repo: "acme/store", dir: r.work, branch: "trunk" },
      ...over,
    }),
  );
}
const state = () => JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));
const result = (over: Record<string, unknown> = {}) =>
  `Read them.\nPARITY_RESULT: ${JSON.stringify({
    refsUsed: [],
    files: ["AGENTS.md", "package.json"],
    rules: ["Never import from @decocms/apps-vtex in a section"],
    gates: ["bun run lint", "bun run build"],
    packageManager: "bun",
    ...over,
  })}`;

/** Scout, as a dispatch that answers `text`; what it was given, and whether its cwd held trunk's files. */
function scout(text: string) {
  const seen: DispatchInput[] = [];
  const sawTrunk: boolean[] = [];
  const dispatch = vi.fn(async (input: DispatchInput) => {
    seen.push(input);
    sawTrunk.push(existsSync(join(input.cwd, "a.txt")));
    return { status: "done", text, dispatchId: "d-1" } as DispatchResult;
  });
  return { seen, sawTrunk, dispatch, deps: { env: ENV, dispatch } };
}
const run = (s: ReturnType<typeof scout>) => runConventions({ dir: r.dir }, s.deps);
const worktrees = () => git(r.work, "worktree", "list").split("\n").length;

describe("the target's conventions", () => {
  it("asks scout on a worktree of the migration branch and records its rules and gates", async () => {
    const s = scout(result());
    const out = await run(s);
    expect(out).toMatchObject({
      status: "recorded",
      recorded: ["rules", "gates", "packageManager"],
    });
    expect(s.seen.length).toBe(1);
    expect(s.seen[0]?.agent).toBe("scout");
    // The instructions come from the skill file, with the target's facts in their slots.
    expect(s.seen[0]?.prompt).toContain("find-conventions");
    expect(s.seen[0]?.prompt).toContain("acme/store");
    expect(s.sawTrunk).toEqual([true]);
    expect(worktrees()).toBe(1);
    expect(state().conventions).toEqual({
      rules: ["Never import from @decocms/apps-vtex in a section"],
      gates: ["bun run lint", "bun run build"],
      packageManager: "bun",
    });
    expect(
      readEvents(r.dir)
        .filter((e) => e.type === "conventions-end")
        .at(-1)?.status,
    ).toBe("recorded");
  });

  it.each([
    ["no rule", result({ rules: [] })],
    ["no gate", result({ gates: [] })],
    ["gates.0", result({ gates: [" "] })],
    ["scout read no file", result({ files: [] })],
    ["no PARITY_RESULT line", "I could not find any conventions."],
  ])("fails on an empty answer (%s), and records nothing", async (why, text) => {
    const out = await run(scout(text));
    expect(out.status).toBe("failed");
    expect(out.status === "failed" && out.reason).toContain(why);
    expect(state().conventions).toBeUndefined();
    expect(worktrees()).toBe(1);
  });

  it("keeps what is recorded, and asks nobody when both are", async () => {
    setState({ conventions: { rules: ["the owner's rule"], packageManager: "pnpm" } });
    const s = scout(result());
    expect(await run(s)).toMatchObject({ recorded: ["gates"], kept: ["rules", "packageManager"] });
    expect(state().conventions.rules).toEqual(["the owner's rule"]);
    const again = scout(result());
    expect(await run(again)).toMatchObject({ status: "recorded", recorded: [] });
    expect(again.dispatch).not.toHaveBeenCalled();
  });

  it("does not start without the contract, and waits for migrate-script on a deco-fresh source", async () => {
    setState({ autonomy: { mode: "autonomous" } });
    const s = scout(result());
    expect((await run(s)).status).toBe("failed");
    setState({ source: { kind: "deco-fresh" } });
    expect((await run(s)).status).toBe("skipped");
    expect(s.dispatch).not.toHaveBeenCalled();
    // In migrate-script, once the transpiler wrote the target's tree, it reads it.
    emitEvent(r.dir, "transpile-end", { status: "transpiled", commit: "abc" });
    expect((await run(s)).status).toBe("recorded");
    expect(s.dispatch).toHaveBeenCalledTimes(1);
  });

  it("reads a deco-fresh source's target at once when the pair has no transpiler: nothing runs it again", async () => {
    setState({
      source: { kind: "deco-fresh" },
      target: { platform: "faststore-v4", repo: "acme/store", dir: r.work, branch: "trunk" },
    });
    expect((await run(scout(result()))).status).toBe("recorded");
  });
});

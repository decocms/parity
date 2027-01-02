import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { showContractValue as show } from "../../../cockpit/src/lib/hub.ts";
import { stateSetCommand } from "../../src/commands/state.ts";
import {
  confirmContract,
  contractGate,
  contractView,
  runSettings,
} from "../../src/hub/contract.ts";
import { readEvents } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const INTAKE = {
  site: { prodUrl: "https://www.example.com" },
  kind: "framework",
  source: { codeAccess: "repo", repo: "acme/store" },
  target: { id: "tanstack-deco" },
  scope: { stage: "pages", prMode: "stack" },
  budget: { fixRounds: 4 },
};

const dirs: Array<() => void> = [];
afterEach(() => {
  for (const c of dirs.splice(0)) c();
  vi.unstubAllEnvs();
});

function setup(state: Record<string, unknown> = { phase: "discovery" }, intake: unknown = INTAKE) {
  // null: no intake.json at all.
  const tmp = makeTmpDir("contract-");
  dirs.push(tmp.cleanup);
  const dir = join(tmp.path, ".parity");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "migration.json"), JSON.stringify(state));
  if (intake !== null) writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
  return dir;
}
const state = (dir: string) => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const item = (dir: string, name: string) => contractView(dir).items.find((i) => i.item === name);

describe("the run contract", () => {
  it("shows the score a page is done at, which no form asks for: the default, or the recorded one", () => {
    const at = (state: object) => {
      const t = makeTmpDir();
      writeFileSync(join(t.path, "migration.json"), JSON.stringify(state));
      const got = item(t.path, "target-score");
      t.cleanup();
      return got;
    };
    expect(at({})).toMatchObject({ value: 95, from: "default" });
    expect(at({ parity: { target: 97 } })).toMatchObject({ value: 97, from: "state" });
    expect(at({ kind: "optimize" })).toBeUndefined();
  });

  it("shows scope, budget and autonomy from the intake, with the documented defaults where it is silent", () => {
    const dir = setup();
    const v = contractView(dir);
    expect(v.items.length).toBeGreaterThanOrEqual(20);
    expect(v).toMatchObject({
      state: "unconfirmed",
      mode: "autonomous",
      open: [],
      intake: { state: "valid" },
    });
    expect(item(dir, "fix-rounds")).toMatchObject({ value: 4, from: "intake" });
    expect(item(dir, "pr-mode")).toMatchObject({ value: true, from: "intake" });
    expect(item(dir, "max-pr-files")).toMatchObject({ value: 25, from: "default" });
    // A grant is never the default: an owner who said nothing decides for themselves.
    expect(item(dir, "decisions")).toMatchObject({ value: "owner", from: "default" });
    expect(item(dir, "routes")).toMatchObject({ value: "whole site" });
    expect(item(dir, "milestones")?.value).toEqual([expect.objectContaining({ id: "purchase" })]);
  });

  it("one confirmation records it where the plugin and the run router read it", () => {
    const dir = setup();
    expect(contractGate(dir)).toMatch(/not confirmed/);
    const r = confirmContract(dir, {
      revision: contractView(dir).revision,
      by: "ana@example.com",
      now: () => new Date("2026-12-30T10:00:00Z"),
    });
    expect(r.ok).toBe(true);
    const s = state(dir);
    expect(s.autonomy).toMatchObject({
      mode: "autonomous",
      confirmedAt: "2026-12-30T10:00:00.000Z",
      confirmedBy: { who: "ana@example.com", at: "2026-12-30T10:00:00.000Z" },
      decisions: "owner",
      onDoubt: "conservative",
      authorized: [],
      contract: { huntMinutes: 30, outOfBounds: [] },
    });
    expect(s.budget).toMatchObject({ fixRounds: 4, stackPrs: true, maxPrFiles: 25 });
    expect(s.stage).toBe("pages");
    expect(s.intake.confirmedBy.who).toBe("ana@example.com");
    expect(s.phase).toBe("discovery");
    expect(contractGate(dir)).toBeNull();
    // The readers' own rule (router-input.ts, the run router's input, hooks/autonomy-loop.mjs).
    expect(s.autonomy.mode === "autonomous" && !!s.autonomy.confirmedAt).toBe(true);
    const ev = readEvents(dir);
    expect(ev.filter((e) => e.type === "contract-confirmed")).toEqual([
      expect.objectContaining({ by: "ana@example.com", mode: "autonomous", decisions: "owner" }),
    ]);
    expect(ev.filter((e) => e.type === "state-set").map((e) => e.key)).toContain("autonomy");
    // Once: a second confirmation does not move the first.
    const again = confirmContract(dir, {
      revision: contractView(dir).revision,
      by: "bo@example.com",
    });
    expect(again).toMatchObject({
      ok: false,
      status: 409,
      error: expect.stringContaining("already confirmed"),
    });
    expect(state(dir).autonomy.confirmedBy.who).toBe("ana@example.com");
  });

  it("copies what the form said about the target into target.*, never over a recorded value", () => {
    const form = {
      ...INTAKE,
      target: {
        id: "tanstack-deco",
        repo: "https://github.com/acme/acme-tanstack.git",
        commerce: "vtex",
        hosting: "end",
      },
    };
    const dir = setup({ phase: "discovery", target: { dir: "/x/target" } }, form);
    expect(confirmContract(dir, { revision: contractView(dir).revision, by: "ana" }).ok).toBe(true);
    // The repo in repo-setup's shape; what was there stays.
    expect(state(dir).target).toEqual({
      dir: "/x/target",
      platform: "tanstack-deco",
      repo: "acme/acme-tanstack",
      commerce: "vtex",
      hosting: "end",
    });
    expect(
      readEvents(dir)
        .filter((e) => e.type === "state-set")
        .map((e) => e.key),
    ).toContain("target");

    // Recorded already (repo-setup ran, an older `target.name`): kept, and only the missing key is copied.
    const kept = setup(
      {
        phase: "discovery",
        target: { name: "faststore-v4", repo: "acme/other", hosting: "start" },
      },
      form,
    );
    expect(confirmContract(kept, { revision: contractView(kept).revision, by: "ana" }).ok).toBe(
      true,
    );
    expect(state(kept).target).toEqual({
      name: "faststore-v4",
      repo: "acme/other",
      hosting: "start",
      commerce: "vtex",
    });

    // A form that says nothing about the target: hosting's documented default is what was shown and confirmed.
    const silent = setup(undefined, { ...INTAKE, target: undefined });
    expect(confirmContract(silent, { revision: contractView(silent).revision, by: "ana" }).ok).toBe(
      true,
    );
    expect(state(silent).target).toEqual({ hosting: "start" });
  });

  it("keeps the source's navigation and rendering unless the owner said otherwise before confirming", () => {
    const names = ["navigation", "rendering"];
    const shown = (dir: string) => names.map((n) => item(dir, n)?.value);
    const dir = setup(undefined, { ...INTAKE, scope: { navigation: "decide" } });
    expect(item(dir, "navigation")).toMatchObject({ value: "decide", from: "intake" });
    expect(item(dir, "rendering")).toMatchObject({ value: "as-source", from: "default" });
    confirmContract(dir, { revision: contractView(dir).revision, by: "ana" });
    expect(runSettings(state(dir))).toEqual({
      navigation: "decide",
      rendering: "as-source",
      markup: null,
    });
    // Confirmed before the settings existed: the default, on the screen and in the run, whatever the form says now.
    const old = setup(
      { autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z", contract: {} } },
      { ...INTAKE, scope: { navigation: "decide", rendering: "free" } },
    );
    expect(shown(old)).toEqual(["as-source", "as-source"]);
    expect(runSettings(state(old))).toEqual({
      navigation: "as-source",
      rendering: "as-source",
      markup: null,
    });
  });

  it("markup is opt-in: absent is no rule and has no default; asked for, it is recorded on the confirmation", () => {
    const silent = setup();
    expect(item(silent, "markup")).toMatchObject({ value: null, from: "unset" });
    confirmContract(silent, { revision: contractView(silent).revision, by: "ana" });
    expect(state(silent).autonomy.contract.markup).toBeUndefined();
    expect(runSettings(state(silent)).markup).toBeNull();
    const kept = setup(undefined, { ...INTAKE, scope: { markup: "as-source" } });
    expect(item(kept, "markup")).toMatchObject({ value: "as-source", from: "intake" });
    confirmContract(kept, { revision: contractView(kept).revision, by: "ana" });
    expect(runSettings(state(kept)).markup).toBe("as-source");
    // A word nobody defined asks for nothing.
    expect(runSettings({ autonomy: { contract: { markup: "strict" } } }).markup).toBeNull();
  });

  it("who merges is recorded with where: the hub only when the form says so, a person otherwise", () => {
    // The form's choice, on an existing repository: its migration branch, never inferred later.
    const hub = setup(undefined, {
      ...INTAKE,
      target: {
        id: "tanstack-deco",
        repo: "https://github.com/acme/store.git",
        branch: "parity/one",
      },
      autonomy: { merge: "hub" },
    });
    expect(item(hub, "merge")).toMatchObject({
      value: { by: "hub", repo: "acme/store", base: "parity/one" },
      from: "intake",
    });
    confirmContract(hub, { revision: contractView(hub).revision, by: "ana" });
    expect(state(hub).autonomy.contract.merge).toEqual({
      by: "hub",
      repo: "acme/store",
      base: "parity/one",
    });
    expect(show(item(hub, "merge") as never)).toMatch(
      /o hub mergeia sozinho em acme\/store, branch parity\/one/,
    );
    // A new repository: the one the contract authorises creating, on the branch repo-setup cuts.
    const created = setup(undefined, {
      ...INTAKE,
      target: { id: "tanstack-deco" },
      autonomy: { merge: "hub", authorized: ["create-repo:acme/new-store"] },
    });
    expect(item(created, "merge")?.value).toEqual({
      by: "hub",
      repo: "acme/new-store",
      base: "parity/migration",
    });
    // Ticked as the migration's own: only for a repository the form names.
    const own = setup(undefined, {
      ...INTAKE,
      target: { id: "tanstack-deco", repo: "acme/store", migrationOnly: true },
      autonomy: { merge: "hub" },
    });
    expect(item(own, "merge")?.value).toMatchObject({ migrationOnly: true });
    // Silent: a person merges.
    const silent = setup();
    expect(item(silent, "merge")).toMatchObject({ value: { by: "person" }, from: "default" });
    confirmContract(silent, { revision: contractView(silent).revision, by: "ana" });
    expect(state(silent).autonomy.contract.merge).toEqual({ by: "person" });
    expect(show(item(silent, "merge") as never)).toBe("uma pessoa mergeia");
    // Confirmed before the setting existed: the form said since is not read, and nothing is recorded.
    const old = setup(
      { autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z" } },
      { ...INTAKE, autonomy: { merge: "hub" } },
    );
    expect(item(old, "merge")).toMatchObject({ value: { by: "person" }, from: "default" });
    expect(state(old).autonomy.contract).toBeUndefined();
  });

  it("the branch of an existing target repo reaches target.branch, where repo-setup reads it", () => {
    const dir = setup(undefined, {
      ...INTAKE,
      target: { id: "tanstack-deco", repo: "acme/store", branch: "parity/one-screen" },
    });
    expect(item(dir, "target-branch")).toMatchObject({
      value: "parity/one-screen",
      from: "intake",
    });
    confirmContract(dir, { revision: contractView(dir).revision, by: "ana" });
    expect(state(dir).target).toMatchObject({ repo: "acme/store", branch: "parity/one-screen" });
    // One repo-setup already recorded is kept.
    const recorded = setup(
      { target: { branch: "migration" } },
      { ...INTAKE, target: { id: "tanstack-deco", branch: "other" } },
    );
    confirmContract(recorded, { revision: contractView(recorded).revision, by: "ana" });
    expect(state(recorded).target.branch).toBe("migration");
  });

  it("confirms only what was shown", () => {
    const dir = setup();
    const shown = contractView(dir).revision;
    writeFileSync(
      join(dir, "intake.json"),
      JSON.stringify({ ...INTAKE, budget: { fixRounds: 9 } }),
    );
    expect(confirmContract(dir, { revision: shown, by: "ana" })).toMatchObject({
      ok: false,
      status: 409,
      error: expect.stringContaining("changed"),
    });
    expect(confirmContract(dir, { revision: undefined, by: "ana" })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(state(dir).autonomy).toBeUndefined();
  });

  it("keeps what the state already holds: confirming never overwrites a recorded decision", () => {
    const dir = setup({
      phase: "discovery",
      budget: { fixRounds: 7, tokens: 5_000_000 },
      autonomy: { decisions: "delegated", contextRestart: { mode: "off" } },
    });
    expect(item(dir, "fix-rounds")).toMatchObject({ value: 7, from: "state" });
    expect(confirmContract(dir, { revision: contractView(dir).revision, by: "ana" }).ok).toBe(true);
    const s = state(dir);
    expect(s.budget).toMatchObject({ fixRounds: 7, tokens: 5_000_000, stackPrs: true });
    expect(s.autonomy).toMatchObject({ decisions: "delegated", contextRestart: { mode: "off" } });
  });

  it("a hole is not a default: no intake, or a source nobody settled, cannot be confirmed", () => {
    const none = setup({ phase: "discovery" }, null);
    expect(contractView(none).open).toEqual(["intake"]);
    const bad = setup({ phase: "discovery" }, { site: {} });
    expect(contractView(bad)).toMatchObject({
      intake: { state: "invalid" },
      open: ["intake (invalid)"],
    });
    // `live-only` is the owner's own words: an intake that says nothing about the source asks it.
    const silent = setup({ phase: "discovery" }, { ...INTAKE, source: undefined });
    const v = contractView(silent);
    expect(v.open).toEqual(["source"]);
    expect(confirmContract(silent, { revision: v.revision, by: "ana" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("source"),
    });
    expect(state(silent).autonomy).toBeUndefined();
    // Settled on record (by discovery, or by the owner), it is no longer open.
    writeFileSync(
      join(silent, "migration.json"),
      JSON.stringify({ source: { confirmed: "repo", repo: "/src" } }),
    );
    expect(contractView(silent).open).toEqual([]);
  });

  it("the spending ceiling: unset is no ceiling and writes nothing; the form's is recorded on the confirmation", () => {
    const none = setup();
    expect(item(none, "max-usd")).toMatchObject({ group: "budget", value: null, from: "unset" });
    confirmContract(none, { revision: contractView(none).revision, by: "ana@example.com" });
    expect(state(none).budget).not.toHaveProperty("maxUsd");

    const set = setup({ phase: "discovery" }, { ...INTAKE, budget: { fixRounds: 4, maxUsd: 80 } });
    expect(item(set, "max-usd")).toMatchObject({ value: 80, from: "intake" });
    confirmContract(set, { revision: contractView(set).revision, by: "ana@example.com" });
    expect(state(set).budget).toMatchObject({ fixRounds: 4, maxUsd: 80 });
    // A ceiling the owner moved since (an answer, by hand) is the contract's: the form does not take it back.
    const moved = setup(
      { phase: "discovery", budget: { maxUsd: 120 } },
      { ...INTAKE, budget: { maxUsd: 80 } },
    );
    expect(item(moved, "max-usd")).toMatchObject({ value: 120, from: "state" });
  });

  it("an unreadable state is refused, never replaced by a fresh one", () => {
    const dir = setup();
    const revision = contractView(dir).revision;
    writeFileSync(join(dir, "migration.json"), "{ torn");
    expect(confirmContract(dir, { revision, by: "ana" })).toMatchObject({ ok: false, status: 409 });
    expect(readFileSync(join(dir, "migration.json"), "utf8")).toBe("{ torn");
  });

  it("a supervised contract never lets the run go on by itself", () => {
    const dir = setup({ phase: "discovery" }, { ...INTAKE, autonomy: { mode: "supervised" } });
    expect(confirmContract(dir, { revision: contractView(dir).revision, by: "ana" }).ok).toBe(true);
    expect(state(dir).autonomy.mode).toBe("supervised");
    expect(contractGate(dir)).toMatch(/supervised/);
  });

  it("shows the mode with its origin before the confirmation, and a recorded one wins", () => {
    const silent = setup();
    expect(item(silent, "mode")).toMatchObject({ value: "autonomous", from: "default" });
    for (const intake of [INTAKE, { ...INTAKE, autonomy: { mode: "autonomous" } }]) {
      const dir = setup({ phase: "discovery", autonomy: { mode: "supervised" } }, intake);
      expect(item(dir, "mode")).toMatchObject({ value: "supervised", from: "state" });
      const { revision } = contractView(dir);
      expect(confirmContract(dir, { revision, by: "ana" }).ok).toBe(true);
      expect(state(dir).autonomy.mode).toBe("supervised");
      expect(contractGate(dir)).toMatch(/supervised/);
    }
  });

  // [what the intake says, the item that shows it]. `notes` has no item: only the revision covers it.
  it.each<[Record<string, unknown>, string | null, unknown]>([
    [{ kind: "storefront-replatform" }, "kind", "storefront-replatform"],
    [{ target: { ...INTAKE.target, commerce: "nuvemshop" } }, "target-commerce", "nuvemshop"],
    [{ target: { ...INTAKE.target, hosting: "end" } }, "hosting", "end"],
    [{ scope: { ...INTAKE.scope, pages: ["/", "/cart"] } }, "pages", ["/", "/cart"]],
    [{ scope: { ...INTAKE.scope, cmsContent: false } }, "cms-content", false],
    [{ scope: { ...INTAKE.scope, catalog: true } }, "catalog", true],
    [{ board: { destination: "studio" } }, "board", "studio"],
    [{ board: { org: "acme" } }, "board-org", "acme"],
    [{ accounts: { loginTest: "create" } }, "login-test", "create"],
    [{ autonomy: { contextRestart: { mode: "off" } } }, "context-restart", { mode: "off" }],
    [{ kind: "framework-upgrade", upgrade: { content: "bundled" } }, "upgrade-content", "bundled"],
    [{ source: { design: { file: "/a.fig", mode: "redesign" } } }, "design-mode", "redesign"],
    [{ notes: "ship the blog first" }, null, null],
  ])(
    "an intake that now says %j is shown, and refuses the revision read before it",
    (change, name, value) => {
      const dir = setup();
      const shown = contractView(dir).revision;
      writeFileSync(join(dir, "intake.json"), JSON.stringify({ ...INTAKE, ...change }));
      if (name) expect(item(dir, name)).toMatchObject({ value, from: "intake" });
      expect(confirmContract(dir, { revision: shown, by: "ana" })).toMatchObject({
        ok: false,
        status: 409,
        error: expect.stringContaining("changed"),
      });
    },
  );

  it("a recorded null on a PR limit is no limit: shown so, and kept", () => {
    const dir = setup({
      phase: "discovery",
      budget: { maxPrFiles: null, maxPrLines: null, tokens: null },
    });
    for (const name of ["max-pr-files", "max-pr-lines"]) {
      const x = item(dir, name);
      expect(x).toMatchObject({ value: null, from: "state" });
      expect(x && show(x)).toBe("sem limite");
    }
    // Any other null is still "not set".
    const tokens = item(dir, "tokens");
    expect(tokens).toMatchObject({ value: null, from: "unset" });
    expect(tokens && show(tokens)).toBe("padrão da execução");
    expect(confirmContract(dir, { revision: contractView(dir).revision, by: "ana" }).ok).toBe(true);
    expect(state(dir).budget).toMatchObject({ maxPrFiles: null, maxPrLines: null });
  });

  it("an agent cannot write it through `parity state`, in any form", () => {
    const dir = setup();
    vi.stubEnv("PARITY_AGENT", "runner");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = join(dir, "..", "a.json");
    writeFileSync(
      file,
      JSON.stringify({ autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z" } }),
    );
    expect(stateSetCommand({ dir, merge: true, file })).not.toBe(0);
    expect(stateSetCommand({ dir, key: "autonomy", json: '{"confirmedAt":"x"}' })).not.toBe(0);
    expect(state(dir).autonomy).toBeUndefined();
    // Any other key is still the runner's to write.
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(stateSetCommand({ dir, key: "stage", json: '"pages"' })).toBe(0);
    err.mockRestore();
  });
});

describe("an optimize run's contract (#1069)", () => {
  const OPT = {
    site: { prodUrl: "https://www.example.com" },
    kind: "optimize",
    source: { codeAccess: "repo", repo: "acme/store" },
    target: { id: "tanstack-deco", repo: "acme/store" },
  };

  it("says how many pages the baseline measures, where the work lands, and records the kind", () => {
    const dir = setup({ phase: "discovery" }, OPT);
    expect(item(dir, "optimize-pages")).toMatchObject({
      from: "default",
      value: { perTemplate: 1, floor: 3, ceiling: 8, viewports: ["mobile", "desktop"], runs: 3 },
    });
    expect(item(dir, "target-branch")).toMatchObject({ value: "parity/optimize", from: "default" });
    expect(show(item(dir, "optimize-pages") as never)).toContain("de 3 a 8");
    expect(item(dir, "hosting")).toBeUndefined();
    const r = confirmContract(dir, { revision: contractView(dir).revision, by: "owner" });
    expect(r.ok).toBe(true);
    expect(state(dir)).toMatchObject({
      kind: "optimize",
      target: { repo: "acme/store", branch: "parity/optimize" },
    });
  });

  it("says where the rounds stop, a budget in the state over the default, and only for an optimize run", () => {
    const dir = setup({ phase: "discovery" }, OPT);
    expect(item(dir, "optimize-budget")).toMatchObject({
      from: "default",
      value: { target: 90, rounds: 5, minutes: 240, usd: 20 },
    });
    expect(show(item(dir, "optimize-budget") as never)).toContain("meta 90");
    const own = setup({ phase: "discovery", budget: { optimize: { rounds: 2, usd: -1 } } }, OPT);
    // A negative limit is no limit anyone set: the default stands for it.
    expect(item(own, "optimize-budget")).toMatchObject({
      from: "state",
      value: { target: 90, rounds: 2, minutes: 240, usd: 20 },
    });
    expect(item(setup(), "optimize-budget")).toBeUndefined();
  });

  it("a migration's contract is as before: no baseline item, and no kind written at confirmation", () => {
    const dir = setup();
    expect(item(dir, "optimize-pages")).toBeUndefined();
    expect(item(dir, "target-branch")).toMatchObject({ from: "unset" });
    expect(confirmContract(dir, { revision: contractView(dir).revision, by: "owner" }).ok).toBe(
      true,
    );
    expect(state(dir)).not.toHaveProperty("kind");
  });
});

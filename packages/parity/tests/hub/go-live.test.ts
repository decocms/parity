import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { type GoLiveDeps, HAND_OVER, runGoLive } from "../../src/hub/go-live.ts";
import { answerQuestion, parkQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      ...{ phase: "go-live", round: 4 },
      source: { prodUrl: "https://shop.example.com" },
      target: { repo: "acme/store", branch: "parity/migration" },
    }),
  );
  emitEvent(dir, "golive-sources-end", { key: "g4", round: 4, status: "passed", sources: [] });
  emitEvent(dir, "perf-opt-end", {
    status: "improved",
    reason: "rose 9",
    kept: true,
    branch: "parity/perf-optimization",
    pr: 7,
  });
});
afterEach(() => tmp.cleanup());

type Item = [string, "pass" | "fail" | "unknown"];
const readiness = (items: Item[], exit = items.every(([, s]) => s === "pass") ? 0 : 1) => ({
  exit,
  out: JSON.stringify({
    ready: exit === 0,
    items: items.map(([id, status]) => ({ id, status, label: id, detail: id })),
  }),
});
const READY_BUT_CUTOVER: Item[] = [
  ["cards", "pass"],
  ["coverage", "pass"],
  ["cutover", "unknown"],
];

function deps(o: { readiness: { exit: number; out: string }; prs?: object[] }) {
  const gh: string[][] = [];
  const parity: string[][] = [];
  const d: GoLiveDeps = {
    env: { GH_TOKEN: "org-token" },
    parity: async (args) => {
      parity.push(args);
      return o.readiness;
    },
    run: async (argv, x) => {
      expect(x.env).toEqual({ GH_TOKEN: "org-token" });
      gh.push(argv);
      const [, a, b] = argv;
      if (a === "repo") return { exit: 0, out: "main\n", err: "" };
      if (a === "pr" && b === "list") return { exit: 0, out: JSON.stringify(o.prs ?? []), err: "" };
      if (a === "pr" && b === "create")
        return { exit: 0, out: "https://github.com/acme/store/pull/12\n", err: "" };
      return { exit: 1, out: "", err: "unexpected" };
    },
  };
  return { d, gh, parity, verbs: () => gh.map((a) => a.slice(1, 3).join(" ")) };
}

describe("the go-live gate and hand-over", () => {
  it("does not start before the go-live sources passed this round", async () => {
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ round: 5, target: { repo: "acme/store" } }),
    );
    const x = deps({ readiness: readiness(READY_BUT_CUTOVER) });
    const r = await runGoLive({ dir }, x.d);
    expect(r).toMatchObject({ status: "inconclusive" });
    expect(r.reason).toContain("not run");
    expect(x.parity).toEqual([]);
  });

  it("sources that held go on only on a person's advance to the round's question, and readiness still judges", async () => {
    emitEvent(dir, "golive-sources-end", { key: "g4", round: 4, status: "failed", sources: [] });
    const held = deps({ readiness: readiness(READY_BUT_CUTOVER) });
    expect(await runGoLive({ dir }, held.d)).toMatchObject({ status: "inconclusive" });
    expect(held.parity).toEqual([]);
    const q = parkQuestion(dir, {
      code: "agent",
      ...{ kind: "hard-stop", phase: "run", question: "held", options: ["retry", "advance"] },
      ...{ applied: "blocked", blocks: "run: go-live r4" },
    });
    expect(q.ok && answerQuestion(dir, q.value.id, "advance").ok).toBe(true);
    const accepted = deps({ readiness: readiness([["cards", "fail"]]) });
    expect(await runGoLive({ dir }, accepted.d)).toMatchObject({ status: "not-ready" });
    expect(accepted.parity).toHaveLength(1);
  });

  it("an item readiness could not judge, or no item at all, is not a pass: no PR", async () => {
    const a = deps({
      readiness: readiness(
        [
          ["cards", "pass"],
          ["coverage", "unknown"],
        ],
        2,
      ),
    });
    expect(await runGoLive({ dir }, a.d)).toMatchObject({
      status: "inconclusive",
      unknown: ["coverage"],
    });
    const b = deps({ readiness: readiness([], 0) });
    expect((await runGoLive({ dir }, b.d)).reason).toBe("readiness judged no item");
    expect([...a.verbs(), ...b.verbs()]).toEqual([]);
  });

  it("a failing item is not ready, and opens nothing", async () => {
    const x = deps({
      readiness: readiness([
        ["cards", "fail"],
        ["cutover", "unknown"],
      ]),
    });
    expect(await runGoLive({ dir }, x.d)).toMatchObject({
      status: "not-ready",
      failing: ["cards"],
    });
    expect(x.verbs()).toEqual([]);
  });

  it("opens the go-live PR to the default branch, parks one question per person's item once, and never merges", async () => {
    const x = deps({ readiness: readiness(READY_BUT_CUTOVER) });
    const r = await runGoLive({ dir }, x.d);
    expect(x.parity[0]).toEqual(["readiness", "--dir", dir, "--cutover", "--json"]);
    expect(r).toMatchObject({ status: "waiting", pr: { number: 12 } });
    expect(r.reason).toContain("cutover items");
    const create = x.gh.find((a) => a[2] === "create") ?? [];
    expect(create.slice(create.indexOf("--base"), create.indexOf("--base") + 4)).toEqual([
      "--base",
      "main",
      "--head",
      "parity/migration",
    ]);
    expect(x.gh.flat()).not.toContain("merge");
    const qs = readQuestions(dir);
    expect(HAND_OVER.length).toBe(3);
    expect(qs.map((q) => q.blocks)).toEqual(HAND_OVER.map((i) => `go-live: ${i}`));
    expect(qs.every((q) => q.status === "open" && q.kind === "hard-stop")).toBe(true);
    expect(qs[1]?.question).toContain("gh api repos/acme/store/actions/permissions --jq .enabled");
    // Again: the PR is found, nothing is opened or parked twice.
    const y = deps({
      readiness: readiness(READY_BUT_CUTOVER),
      prs: [{ number: 12, url: "u", state: "OPEN" }],
    });
    await runGoLive({ dir }, y.d);
    expect(y.verbs()).toEqual(["repo view", "pr list"]);
    expect(readQuestions(dir)).toHaveLength(3);
  });

  it("opens no PR for a migration that lands on the default branch, and still asks for the hand-over", async () => {
    const file = join(dir, "migration.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({ ...state, target: { repo: "acme/store", branch: "main" } }),
    );
    const all: Item[] = [
      ["cards", "pass"],
      ["cutover", "pass"],
    ];
    const x = deps({ readiness: readiness(all) });
    const r = await runGoLive({ dir }, x.d);
    expect(x.verbs()).toEqual(["repo view"]);
    expect(r.status).toBe("waiting");
    expect(r.pr).toBeUndefined();
    const qs = readQuestions(dir);
    expect(qs).toHaveLength(3);
    expect(qs[0]?.question).toContain("already on main");
    for (const q of qs) answerQuestion(dir, q.id, "done");
    expect(await runGoLive({ dir }, deps({ readiness: readiness(all) }).d)).toMatchObject({
      status: "done",
      reason: expect.stringContaining("the site is on main"),
    });
  });

  it("lets Actions stay off", async () => {
    await runGoLive({ dir }, deps({ readiness: readiness(READY_BUT_CUTOVER) }).d);
    expect(readQuestions(dir)[1]?.question).toContain("or leave it off");
  });

  describe("says what the run knows about Actions, in the PR body and the questions", () => {
    const setTarget = (actions?: string) => {
      const file = join(dir, "migration.json");
      const state = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(
        file,
        JSON.stringify({ ...state, target: { ...state.target, ...(actions ? { actions } : {}) } }),
      );
    };
    const keepOn = () => {
      const q = parkQuestion(dir, {
        code: "agent",
        ...{
          kind: "hard-stop",
          phase: "repo-setup",
          question: "switch off?",
          options: ["disable", "keep on"],
        },
        ...{ applied: "blocked", blocks: "repo-setup: disable-actions:acme/store" },
      });
      expect(q.ok && answerQuestion(dir, q.value.id, "keep on").ok).toBe(true);
    };
    const go = async () => {
      const x = deps({ readiness: readiness(READY_BUT_CUTOVER) });
      await runGoLive({ dir }, x.d);
      const create = x.gh.find((a) => a[2] === "create") ?? [];
      const prBody = create[create.indexOf("--body") + 1] ?? "";
      const qs = readQuestions(dir).filter((q) => q.phase === "go-live");
      const of = (item: string) => qs.find((q) => q.blocks === `go-live: ${item}`)?.question;
      return { prBody, qs, of };
    };

    it("off when repo-setup recorded it off", async () => {
      setTarget("disabled");
      const { prBody, of } = await go();
      expect(prBody).toContain("Actions are off on this repository since repo-setup");
      expect(of("deploy")).toContain("(with Actions off it has none)");
      expect(of("actions")).toMatch(/^GitHub Actions is off for acme\/store since repo-setup\./);
    });

    it("on when the owner kept them on at repo-setup: no 'off', no Actions question", async () => {
      keepOn();
      const { prBody, qs, of } = await go();
      expect(qs.map((q) => q.blocks)).toEqual(["go-live: deploy", "go-live: dns"]);
      expect(prBody).toContain("the owner chose to keep them on at repo-setup");
      expect(prBody).not.toMatch(/Actions are off|questions parked for the deploy, Actions/);
      expect(of("deploy")).not.toMatch(/Actions off|Actions are off/);
    });

    it("a recorded 'disabled' wins over an older 'keep on'", async () => {
      keepOn();
      setTarget("disabled");
      const { prBody, qs } = await go();
      expect(qs).toHaveLength(3);
      expect(prBody).toContain("Actions are off");
    });

    it("unknown when nothing was recorded, said as unknown", async () => {
      const { prBody, of } = await go();
      expect(prBody).toContain("whether Actions are on is not recorded");
      expect(prBody).not.toContain("Actions are off");
      expect(of("deploy")).toContain("(if Actions are off it has none)");
      expect(of("actions")).toMatch(
        /^Whether GitHub Actions is on for acme\/store is not recorded/,
      );
      expect(of("actions")).not.toContain("is off for");
    });
  });

  it("is done only when the gate passes with the cutover and the owner did all three", async () => {
    const prs = [{ number: 12, url: "u", state: "OPEN" }];
    const all: Item[] = [
      ["cards", "pass"],
      ["cutover", "pass"],
    ];
    await runGoLive({ dir }, deps({ readiness: readiness(all), prs }).d);
    const qs = readQuestions(dir);
    for (const q of qs.slice(0, 2)) expect(answerQuestion(dir, q.id, "done").ok).toBe(true);
    const r = await runGoLive({ dir }, deps({ readiness: readiness(all), prs }).d);
    expect(r).toMatchObject({ status: "waiting" });
    expect(r.reason).toContain("dns");
    answerQuestion(dir, qs[2]?.id as string, "done");
    expect(await runGoLive({ dir }, deps({ readiness: readiness(all), prs }).d)).toMatchObject({
      status: "done",
    });
  });

  it("an empty go-live list is not ready: with no cutover item, all three answered is still not done", async () => {
    const prs = [{ number: 12, url: "u", state: "OPEN" }];
    const noList: Item[] = [["cards", "pass"]];
    await runGoLive({ dir }, deps({ readiness: readiness(noList), prs }).d);
    const qs = readQuestions(dir);
    expect(qs).toHaveLength(3);
    for (const q of qs) answerQuestion(dir, q.id, "done");
    const r = await runGoLive({ dir }, deps({ readiness: readiness(noList), prs }).d);
    expect(r.status).toBe("waiting");
    expect(r.reason).toContain("waiting for the cutover items");
  });

  it("an owner's stop, or a go-live PR a person closed, is not worked around", async () => {
    await runGoLive({ dir }, deps({ readiness: readiness(READY_BUT_CUTOVER) }).d);
    answerQuestion(dir, readQuestions(dir)[0]?.id as string, "stop");
    const prs = [{ number: 12, url: "u", state: "OPEN" }];
    expect(
      await runGoLive({ dir }, deps({ readiness: readiness(READY_BUT_CUTOVER), prs }).d),
    ).toMatchObject({ status: "failed" });
    const closed = deps({
      readiness: readiness(READY_BUT_CUTOVER),
      prs: [{ number: 12, url: "u", state: "CLOSED" }],
    });
    expect(await runGoLive({ dir }, closed.d)).toMatchObject({ status: "failed" });
    expect(closed.verbs()).not.toContain("pr create");
  });
});

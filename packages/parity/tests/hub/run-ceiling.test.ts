import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stateSetCommand } from "../../src/commands/state.ts";
import { dispatch } from "../../src/hub/dispatch.ts";
import {
  CEILING_BLOCKS,
  admitDispatch,
  amountOf,
  readCeiling,
  releaseDispatch,
} from "../../src/hub/run-ceiling.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { INIT, fakeSdk, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const taken: string[] = [];
beforeEach(() => {
  tmp = makeTmpDir();
  dir = tmp.path;
});
afterEach(() => {
  // A reservation lives in this process until its dispatch ends: one test's must not count in the next one.
  for (const id of taken.splice(0)) releaseDispatch(dir, id);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  tmp.cleanup();
});

const ts = "2026-12-01T10:00:00.000Z";
const writeState = (budget: Record<string, unknown> | undefined) =>
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({ phase: "fix", ...(budget ? { budget } : {}) }),
  );
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const lines = (file: string, rows: object[]) =>
  writeFileSync(join(dir, file), rows.map((r) => `${JSON.stringify({ ts, ...r })}\n`).join(""));
/** A dispatch that ran and ended, with what it cost on its ledger line (null = no price). */
const ran = (id: string, agent: string, costUsd: number | null, maxBudgetUsd = 5) => ({
  events: [
    { type: "agent-start", id, agent: `parity:${agent}`, source: "dispatch", maxBudgetUsd },
    { type: "agent-stop", id, agent: `parity:${agent}`, sessionId: `s-${id}`, source: "dispatch" },
  ],
  usage:
    costUsd === null
      ? {
          kind: "agent",
          dispatchId: id,
          agent: `parity:${agent}`,
          model: "acme-unpriced-model",
          costUsd: null,
          models: { "acme-unpriced-model": { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 } },
        }
      : { kind: "agent", dispatchId: id, agent: `parity:${agent}`, model: "m", costUsd },
});
const log = (...runs: Array<ReturnType<typeof ran> | { events: object[]; usage?: object }>) => {
  lines(
    "events.jsonl",
    runs.flatMap((r) => r.events),
  );
  lines(
    "llm-usage.jsonl",
    runs.flatMap((r) => (r.usage ? [r.usage] : [])),
  );
};
const ceilingQuestions = () => readQuestions(dir).filter((q) => q.blocks === CEILING_BLOCKS);
const admit = (id: string, maxBudgetUsd = 5) => {
  const r = admitDispatch(dir, { id, maxBudgetUsd });
  if (!r) taken.push(id);
  return r;
};

describe("absent: nothing changes", () => {
  it("no ceiling reads as none, lets every dispatch in, and parks nothing", () => {
    writeState({ fixRounds: 10 });
    log(ran("d-1", "fixer", 400));
    expect(readCeiling(dir)).toBeNull();
    for (const id of ["d-2", "d-3", "d-4"]) expect(admit(id)).toBeNull();
    expect(existsSync(join(dir, "questions.jsonl"))).toBe(false);
    expect(state().budget).toEqual({ fixRounds: 10 });
  });
});

describe("reached", () => {
  it("refuses the next dispatch and parks ONE question with what was spent and on what", () => {
    writeState({ maxUsd: 20 });
    log(ran("d-1", "fixer", 12.5), ran("d-2", "porter", 8));
    const first = admit("d-3");
    expect(first?.questionId).toBeTruthy();
    expect(admit("d-4")?.questionId).toBe(first?.questionId);
    const qs = ceilingQuestions();
    expect(qs).toHaveLength(1);
    const text = String(qs[0]?.question);
    expect(text).toContain("$20.00");
    expect(text).toContain("$20.50 spent at list price");
    expect(text).toContain("a subscription is not billed per token");
    expect(text).toMatch(/fixer \$12\.50, porter \$8\.00/);
    expect(text).not.toMatch(/floor/);
    expect(qs[0]).toMatchObject({ kind: "hard-stop", status: "open" });
  });

  it("a delegated, autonomous contract does not decide it: the question is still parked for the owner", () => {
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        budget: { maxUsd: 20 },
        autonomy: { mode: "autonomous", decisions: "delegated", confirmedAt: ts },
      }),
    );
    log(ran("d-1", "fixer", 25));
    expect(admit("d-2")?.questionId).toBeTruthy();
    expect(ceilingQuestions()).toEqual([
      expect.objectContaining({ kind: "hard-stop", status: "open" }),
    ]);
  });

  it("under the ceiling, the same log lets the dispatch in (the false-positive fixture)", () => {
    writeState({ maxUsd: 30 });
    log(ran("d-1", "fixer", 12.5), ran("d-2", "porter", 8));
    expect(admit("d-3", 5)).toBeNull();
    expect(ceilingQuestions()).toHaveLength(0);
  });

  it("a ceiling lower than what was already spent is accepted and simply parks", () => {
    writeState({ maxUsd: 1 });
    log(ran("d-1", "fixer", 12.5));
    expect(readCeiling(dir)?.reached).toBe(true);
    expect(admit("d-2")).not.toBeNull();
    expect(state().budget.maxUsd).toBe(1);
  });

  it("a value that is not a positive number is not 'no ceiling': it parks and says why", () => {
    writeState({ maxUsd: "50" });
    expect(admit("d-1")?.reason).toMatch(/budget\.maxUsd is "50", which is not a positive number/);
  });
});

describe("reached with agents running", () => {
  it("counts each running dispatch at its own maximum, from the log and from this process", () => {
    writeState({ maxUsd: 20 });
    // $8 spent, one agent running with a $6 ceiling: $14 committed.
    log(ran("d-1", "fixer", 8), {
      events: [
        {
          type: "agent-start",
          id: "d-2",
          agent: "parity:porter",
          source: "dispatch",
          maxBudgetUsd: 6,
        },
      ],
    });
    expect(admit("d-3", 5)).toBeNull(); // 14 < 20: let in, and counted at $5 from now: 19
    expect(admit("d-4", 5)).toBeNull(); // 19 < 20: let in, 24
    const over = admit("d-5", 5); // 24 ≥ 20
    expect(over?.reason).toMatch(/3 running, counted at their own ceiling \(\$16\.00\)/);
    expect(over?.reason).toMatch(/\$8\.00 spent/);
    // The running ones finish under their maximum: it is under the ceiling again, and the question is closed for it.
    releaseDispatch(dir, "d-3");
    releaseDispatch(dir, "d-4");
    expect(admit("d-6", 5)).toBeNull();
    expect(ceilingQuestions()[0]).toMatchObject({
      status: "answered",
      answer: "resumed",
      by: "run-ceiling",
    });
  });

  it("agents started together cannot pass on one reading", () => {
    writeState({ maxUsd: 10 });
    log({ events: [] });
    const let_in = ["a", "b", "c", "d"].filter((id) => admit(id, 4) === null);
    expect(let_in).toEqual(["a", "b", "c"]); // 0, 4, 8 < 10; at 12 the fourth waits
  });
});

describe("unknown cost", () => {
  it("never reads as zero: an unpriced dispatch counts at its ceiling, and the text says the figures are a floor", () => {
    writeState({ maxUsd: 100 });
    log(ran("d-1", "fixer", 3), ran("d-2", "porter", null, 7), {
      // A session that ran and left no ledger line, from before the ceiling was recorded on its start.
      events: [
        { type: "agent-start", id: "d-3", agent: "parity:qa", source: "dispatch" },
        { type: "agent-stop", id: "d-3", agent: "parity:qa", sessionId: "s-3", source: "dispatch" },
      ],
    });
    const c = readCeiling(dir);
    expect(c?.spend).toMatchObject({
      knownUsd: 3,
      floor: true,
      unpriced: { count: 2, usd: 7, unknown: 1 },
    });
    expect(c?.spend.committedUsd).toBe(10);
    expect(c?.why).toMatch(
      /2 finished dispatch\(es\) with no price, counted at their own ceiling \(\$7\.00\), 1 of them with none recorded/,
    );
    expect(c?.why).toMatch(/a floor, not the total/);
  });

  it("a dispatch refused before it ran, or that never began a session, bought nothing", () => {
    writeState({ maxUsd: 100 });
    log({
      events: [
        { type: "agent-start", id: "d-1", agent: "parity:qa", source: "dispatch", maxBudgetUsd: 5 },
        { type: "agent-stop", id: "d-1", agent: "parity:qa", signal: "denied", source: "dispatch" },
        { type: "agent-start", id: "d-2", agent: "parity:qa", source: "dispatch", maxBudgetUsd: 5 },
        { type: "agent-stop", id: "d-2", agent: "parity:qa", source: "dispatch" },
      ],
    });
    expect(readCeiling(dir)?.spend).toMatchObject({
      committedUsd: 0,
      floor: false,
      unpriced: { count: 0 },
    });
  });

  it("an agent of a killed hub still counts: closed `lost` by the next one, which never heard its session", () => {
    writeState({ maxUsd: 100 });
    // As `closeAgent` writes it when the next hub finds the dispatch with no end.
    const lost = (id: string, max?: number) => [
      {
        type: "agent-start",
        id,
        agent: "parity:fixer",
        source: "dispatch",
        ...(max ? { maxBudgetUsd: max } : {}),
      },
      {
        type: "agent-stop",
        id,
        agent: "parity:fixer",
        ok: false,
        status: "lost",
        source: "page-loop",
      },
    ];
    log({ events: [...lost("d-1", 6), ...lost("d-2")] });
    const c = readCeiling(dir);
    expect(c?.spend).toMatchObject({ committedUsd: 6, unpriced: { count: 2, usd: 6, unknown: 1 } });
    expect(c?.why).toMatch(/1 of them with none recorded.*a floor, not the total/);
  });
});

describe("raised and resumed", () => {
  it("the owner's answer is the new ceiling, written once, and the run goes on", () => {
    writeState({ maxUsd: 20, fixRounds: 10 });
    log(ran("d-1", "fixer", 21));
    const q = admit("d-2")?.questionId as string;
    expect(answerQuestion(dir, q, "US$ 80,50", { by: "owner@example.com", via: "hub" }).ok).toBe(
      true,
    );
    expect(admit("d-3")).toBeNull();
    expect(state().budget).toEqual({ maxUsd: 80.5, fixRounds: 10 });
    readCeiling(dir);
    const set = readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"run-ceiling-set"'));
    expect(set).toHaveLength(1);
    expect(JSON.parse(set[0] as string)).toMatchObject({ question: q, maxUsd: 80.5, from: 20 });
  });

  it("a number too low parks again; a word that is no amount changes nothing", () => {
    writeState({ maxUsd: 20 });
    log(ran("d-1", "fixer", 21));
    const q1 = admit("d-2")?.questionId as string;
    answerQuestion(dir, q1, "21", { by: "owner@example.com", via: "hub" });
    const q2 = admit("d-3")?.questionId as string;
    expect(q2).not.toBe(q1);
    expect(state().budget.maxUsd).toBe(21);
    answerQuestion(dir, q2, "stop", { by: "owner@example.com", via: "hub" });
    expect(readCeiling(dir)?.reached).toBe(true);
    expect(state().budget.maxUsd).toBe(21);
  });

  it("reads amounts as a person types them, and nothing else", () => {
    expect(["80", "$80", "US$ 80", "80 usd", "80,5", "80.25"].map(amountOf)).toEqual([
      80, 80, 80, 80, 80.5, 80.25,
    ]);
    expect(["", "stop", "0", "-5", "eighty", "80 reais", "1.000"].map(amountOf)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("an agent cannot raise it", () => {
  it("`parity state` refuses an agent's change of budget.maxUsd in any form, and keeps its other budget writes", () => {
    writeState({ maxUsd: 20, used: 1 });
    vi.stubEnv("PARITY_AGENT", "runner");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const file = join(dir, "b.json");
    writeFileSync(file, JSON.stringify({ budget: { maxUsd: 500 } }));
    expect(stateSetCommand({ dir, merge: true, file })).not.toBe(0);
    expect(stateSetCommand({ dir, key: "budget", merge: true, json: '{"maxUsd":500}' })).not.toBe(
      0,
    );
    expect(stateSetCommand({ dir, key: "budget", json: '{"used":1}' })).not.toBe(0); // dropping it is a change too
    expect(state().budget).toEqual({ maxUsd: 20, used: 1 });
    expect(stateSetCommand({ dir, key: "budget", merge: true, json: '{"used":2}' })).toBe(0);
    expect(state().budget).toEqual({ maxUsd: 20, used: 2 });
    // The owner, outside a dispatch, sets it by hand.
    vi.stubEnv("PARITY_AGENT", "");
    expect(stateSetCommand({ dir, key: "budget", merge: true, json: '{"maxUsd":50}' })).toBe(0);
    expect(state().budget.maxUsd).toBe(50);
  });

  it("an answer written by the run itself is never read as a new ceiling", () => {
    writeState({ maxUsd: 20 });
    log(ran("d-1", "fixer", 21));
    const q = admit("d-2")?.questionId as string;
    answerQuestion(dir, q, "500", { by: "run-ceiling", via: "hub" });
    expect(readCeiling(dir)?.limitUsd).toBe(20);
  });
});

describe("dispatch() is a door", () => {
  let r: ReturnType<typeof rig>;
  beforeEach(() => {
    vi.stubEnv("PARITY_HUB_URL", "");
    r = rig();
  });
  afterEach(() => r.cleanup());

  it("at the ceiling it starts nothing: no SDK call, no agent-start, the question parked", async () => {
    writeFileSync(join(r.dir, "migration.json"), JSON.stringify({ budget: { maxUsd: 1 } }));
    writeFileSync(
      join(r.dir, "llm-usage.jsonl"),
      `${JSON.stringify({ ts, kind: "agent", dispatchId: "d-0", model: "m", costUsd: 2 })}\n`,
    );
    const sdk = fakeSdk([INIT, success()]);
    const out = await dispatch(r.input(), sdk.deps);
    expect(out).toMatchObject({ status: "parked", costUsd: 0, sessionId: null });
    expect(out.questionId).toBeTruthy();
    expect(sdk.seen).toHaveLength(0);
    expect(r.events("agent-start")).toHaveLength(0);
    expect(r.events("run-ceiling-refused")).toHaveLength(1);
  });

  it("with no ceiling it runs as before, and its start records the most it may cost", async () => {
    const sdk = fakeSdk([INIT, success()]);
    const out = await dispatch(r.input({ maxBudgetUsd: 3 }), sdk.deps);
    expect(out.status).toBe("done");
    expect(sdk.seen).toHaveLength(1);
    expect(r.events("agent-start")[0]).toMatchObject({ maxBudgetUsd: 3, source: "dispatch" });
  });
});

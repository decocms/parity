import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activityRows } from "../../../cockpit/src/lib/activity.ts";
import { DONE, EVENT_WORDS, eventLabel, eventWords } from "../../../cockpit/src/lib/event-words.ts";
import type { HubEvent } from "../../../cockpit/src/lib/hub.ts";
import { S } from "../../../cockpit/src/lib/strings.ts";
import { STEP_ENDS } from "../../src/hub/run-router.ts";
import { HUB_ASKED } from "../../src/hub/session-ask.ts";

const ROOT = join(__dirname, "../../../..");
const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules" || f === "dist") return [];
    return statSync(p).isDirectory() ? walk(p, ext) : ext.test(f) ? [p] : [];
  });

/** Every event type this repo writes: the CLI's emitEvent, the plugin hooks' emit, `parity event <type>` in agents and skills, the run loop's step ends. */
function emitted(): Set<string> {
  const types = new Set<string>([HUB_ASKED, ...Object.values(STEP_ENDS).map((s) => s.event)]);
  const add = (files: string[], re: RegExp) => {
    for (const f of files)
      for (const m of readFileSync(f, "utf8").matchAll(re)) types.add(m[1] as string);
  };
  add(
    walk(join(ROOT, "packages/parity/src"), /\.ts$/),
    /emitEvent\(\s*[\w.]+\s*,\s*"([a-z0-9-]+)"/g,
  );
  add(walk(join(ROOT, "hooks"), /\.mjs$/), /\bemit(?:Event)?\(\s*[\w.]+\s*,\s*"([a-z0-9-]+)"/g);
  add(
    [
      ...walk(join(ROOT, "agents"), /\.md$/),
      ...walk(join(ROOT, "skills"), /\.md$/),
      ...walk(join(ROOT, "packages/parity/skills"), /\.md$/),
    ],
    /parity event ([a-z][a-z0-9-]+)/g,
  );
  return types;
}

describe("every event type the repo emits reads in Portuguese", () => {
  it("has words, in event-words.ts or S.event", () => {
    const types = emitted();
    // The scan is a claim about the code: an empty or shrunken one would pass having checked nothing.
    expect(types.size).toBeGreaterThan(150);
    const missing = [...types].filter((t) => !EVENT_WORDS[t] && !S.event[t]).sort();
    expect(missing).toEqual([]);
  });

  it("a type nobody wrote words for still reads as words, not as its name", () => {
    expect(eventLabel("shiny-new-thing")).toBe("shiny new thing");
    expect(eventLabel("run-step-start")).toBe("passo começou");
  });

  it("knows every status that ends a run-loop step well", () => {
    const done = Object.values(STEP_ENDS).flatMap((s) => [...s.done]);
    expect(done.length).toBeGreaterThan(10);
    expect(done.filter((d) => !DONE.has(d))).toEqual([]);
  });
});

// The shape of a real run's first half hour, with its names replaced.
const RUN: HubEvent[] = [
  { ts: "2027-01-01T01:51:21.453Z", type: "state-set", key: "autonomy", by: "hub" },
  {
    ts: "2027-01-01T01:51:21.453Z",
    type: "contract-confirmed",
    by: "owner@example.com",
    mode: "autonomous",
  },
  {
    ts: "2027-01-01T01:51:21.458Z",
    type: "run-loop-start",
    id: "run-1a2b3c4d",
    by: "host.local/run-1a2b3c4d-0000",
  },
  {
    ts: "2027-01-01T01:51:21.463Z",
    type: "run-step-start",
    id: "run-1a2b3c4d",
    step: "inventory",
    attempt: 1,
  },
  {
    ts: "2027-01-01T01:51:21.513Z",
    type: "agent-start",
    agent: "parity:scout",
    id: "d-1",
    task: "task: full-discovery",
  },
  {
    ts: "2027-01-01T01:51:43.900Z",
    type: "agent-stop",
    agent: "parity:scout",
    id: "d-1",
    ok: true,
  },
  {
    ts: "2027-01-01T01:51:43.905Z",
    type: "phase-change",
    phase: "reconcile",
    from: "discovery",
    by: "run-loop",
  },
  {
    ts: "2027-01-01T01:51:53.554Z",
    type: "target-repo-end",
    status: "ready",
    repo: "acme/store-a",
    branch: "parity/migration",
    missing: ["a", "b"],
  },
  {
    ts: "2027-01-01T01:53:32.908Z",
    type: "inventory-end",
    status: "complete",
    routes: 733,
    templates: 42,
    sections: 140,
    attention: 340,
  },
  {
    ts: "2027-01-01T02:23:34.901Z",
    type: "plan-end",
    status: "failed",
    reason: "parity capture did not run to an end: it took too long / ! more detail",
  },
  {
    ts: "2027-01-01T02:23:34.906Z",
    type: "run-step-start",
    id: "run-1a2b3c4d",
    step: "plan",
    attempt: 2,
  },
  {
    ts: "2027-01-01T02:32:01.021Z",
    type: "run-step-start",
    id: "run-1a2b3c4d",
    step: "golden",
    attempt: 1,
  },
];

describe("the Atividade rows of a run the hub drives", () => {
  const rows = activityRows(RUN, false, eventWords(RUN));
  const row = (type: string, n = 0) => rows.filter((r) => r.type === type)[n];

  it("hides the state writes unless noise is asked for", () => {
    expect(rows.some((r) => r.type === "state-set")).toBe(false);
    expect(activityRows(RUN, true, eventWords(RUN)).find((r) => r.type === "state-set")?.what).toBe(
      'gravou "autonomy" no estado da migração',
    );
  });

  it("says the step, the numbers and the target in words, and who did it as 'o hub'", () => {
    expect(row("run-step-start", 0)?.what).toBe("começou: Gravação da loja atual");
    expect(row("run-step-start", 1)?.what).toBe("começou: Plano das páginas (2ª tentativa)");
    expect(row("inventory-end")?.what).toBe(
      "inventário: 733 rotas, 42 modelos de página, 140 seções; 340 pedem atenção",
    );
    expect(row("target-repo-end")).toMatchObject({
      page: "store-a",
      result: { ok: true, text: "feito" },
    });
    expect(row("phase-change")?.agent).toBe("o hub");
    expect(row("run-step-start")?.agent).toBe("o hub");
    expect(row("run-loop-start")?.agent).toBe("o hub");
    // A person who signed something stays who they are; an agent keeps its own name.
    expect(row("contract-confirmed")?.agent).toBe("owner@example.com");
    expect(row("agent-start")?.agent).toBe("scout");
  });

  it("shows a failure as a failure, with its reason's first clause", () => {
    expect(row("plan-end")?.result).toEqual({ ok: false, text: "falhou" });
    expect(row("plan-end")?.what).toBe(
      "plano falhou: parity capture did not run to an end: it took too long",
    );
  });

  it("outside a run the hub drives, an event with no agent is not claimed for the hub", () => {
    const plugin: HubEvent[] = [
      { ts: "2027-01-01T01:00:00.000Z", type: "phase-change", phase: "porting" },
    ];
    expect(activityRows(plugin, false, eventWords(plugin))[0]?.agent).toBe("orquestrador");
  });
});

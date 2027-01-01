import { describe, expect, it } from "vitest";
import { type SessionFacts, taskLine, whenLine } from "../../../cockpit/src/lib/session-words.ts";

const NOW = Date.parse("2027-01-01T02:38:43.000Z");
const s = (o: Partial<SessionFacts>): SessionFacts => ({
  agent: "parity:scout",
  role: "hunter",
  state: "finished",
  task: "",
  startedAt: "2027-01-01T01:51:21.000Z",
  ...o,
});

describe("how long it took, and when, said apart", () => {
  it("a session that took 20 s and ended 47 min ago says both, not '47 min'", () => {
    const line = whenLine(s({ stoppedAt: "2027-01-01T01:51:41.000Z", ok: true }), NOW);
    expect(line).toBe("levou 20 s · terminou há 47 min");
  });

  it("a failed one says so; a running one, for how long; one with no end, when it began", () => {
    expect(
      whenLine(
        s({
          stoppedAt: "2027-01-01T02:51:21.000Z",
          startedAt: "2027-01-01T01:30:21.000Z",
          ok: false,
        }),
        Date.parse("2027-01-01T02:53:21.000Z"),
      ),
    ).toBe("levou 1 h 21 min · falhou há 2 min");
    expect(
      whenLine(s({ stoppedAt: "2027-01-01T01:51:41.000Z", ok: false, aborted: true }), NOW),
    ).toBe("levou 20 s · interrompido há 47 min");
    expect(whenLine(s({ state: "running" }), Date.parse("2027-01-01T01:54:21.000Z"))).toBe(
      "rodando há 3 min",
    );
    expect(whenLine(s({ state: "lost" }), NOW)).toBe("começou há 47 min");
  });
});

describe("the task in a line a person reads", () => {
  it("says what it does instead of the agent's prompt", () => {
    const line = taskLine(
      s({
        task: "task: full-discovery ## Discovery Your task is `full-discovery` of this migration's source",
      }),
    );
    expect(line).toBe("Lê a loja atual: plataforma, código e jornada de compra");
    expect(line).not.toMatch(/##|Your task/);
  });

  it("says on which component and page, and the round", () => {
    expect(
      taskLine(
        s({
          agent: "parity:porter",
          role: "porter",
          task: "Port the Header",
          component: "Header",
          page: "/",
        }),
      ),
    ).toBe("Porta · componente Header, página /");
    expect(
      taskLine(
        s({ agent: "parity:fixer", role: "fixer", task: "Fix it", component: "Footer", round: 2 }),
      ),
    ).toBe("Corrige · componente Footer (rodada 2)");
  });

  it("an agent it does not know says the first line of its prompt, never nothing", () => {
    expect(taskLine(s({ agent: "parity:newcomer", task: "task: tidy-up ## Tidy" }))).toBe(
      "tidy-up",
    );
    expect(taskLine(s({ agent: "parity:newcomer", task: "" }))).toBe("—");
    expect(taskLine(s({ loop: true, agent: "orchestrator", role: "orchestrator" }))).toBe(
      "Conduz a migração passo a passo",
    );
  });
});

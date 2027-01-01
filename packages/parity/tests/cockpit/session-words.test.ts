import { describe, expect, it } from "vitest";
import { type SessionFacts, whenLine } from "../../../cockpit/src/lib/session-words.ts";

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
    expect(whenLine(s({ state: "running" }), Date.parse("2027-01-01T01:54:21.000Z"))).toBe(
      "rodando há 3 min",
    );
    expect(whenLine(s({ state: "lost" }), NOW)).toBe("começou há 47 min");
  });
});

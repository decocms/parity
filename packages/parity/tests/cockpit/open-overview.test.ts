import { describe, expect, it } from "vitest";
import type { HomeKind, HomeState } from "../../../cockpit/src/lib/home.ts";
import { Q, blockAnswer } from "../../../cockpit/src/lib/open-overview.ts";
import type { Verdict } from "../../../cockpit/src/lib/verdict.ts";

const home = (kind: HomeKind, o: Partial<HomeState> = {}): HomeState => ({
  kind,
  tone: "neutral",
  chip: kind,
  title: `acme: ${kind}`,
  lines: [`line of ${kind}`],
  since: null,
  action: null,
  ...o,
});
const none: Pick<Verdict, "blockers"> = { blockers: [] };
const KINDS: HomeKind[] = [
  "loading",
  "unknown",
  "not-started",
  "setting-up",
  "working",
  "waiting",
  "stopped",
  "done",
];

describe("O que me bloqueia?", () => {
  it('says "nada" only of a run that runs with no open question, as the card does', () => {
    expect(KINDS).toHaveLength(8);
    const nothing = KINDS.filter((k) => blockAnswer(home(k), none, 0).head === Q.nothing);
    expect(nothing).toEqual(["setting-up", "working"]);
    // The same two with a question open: the question, never "nada".
    for (const k of nothing)
      expect(blockAnswer(home(k), none, 2)).toEqual({
        head: Q.questions(2),
        sub: Q.questionsSub,
        answer: true,
      });
  });

  it("a run that was not read is not known, not unblocked", () => {
    expect(blockAnswer(home("unknown"), none, 0).head).toBe(Q.unknown);
    expect(blockAnswer(home("loading"), none, 0).head).toBe(Q.unknown);
  });

  it("a stopped run names what its button is for", () => {
    expect(
      blockAnswer(home("stopped", { action: { do: "resume", label: "Retomar" } }), none, 0).head,
    ).toBe(Q.resume);
    expect(
      blockAnswer(home("not-started", { action: { do: "start", label: "Começar" } }), none, 0).head,
    ).toBe(Q.start);
    expect(
      blockAnswer(home("stopped", { action: { do: "accounts", label: "Conectar" } }), none, 0).head,
    ).toBe(Q.accounts);
    const budget = blockAnswer(
      home("stopped", { action: { do: "budget", label: "Aumentar" } }),
      { blockers: [{ kind: "budget", label: "o orçamento" }] },
      0,
    );
    expect(budget.head).toBe(Q.budget);
  });

  it("a recorded halt is said by its name, even while the run still shows as working", () => {
    const v: Pick<Verdict, "blockers"> = { blockers: [{ kind: "halt", label: "limite de uso" }] };
    expect(blockAnswer(home("working"), v, 0).head).toBe("limite de uso");
  });
});

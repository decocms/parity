import { describe, expect, it } from "vitest";
import { bridgeSource, routeToTool } from "../../../cockpit/src/lib/api.ts";

const ok = (v: unknown) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });

/** A host that records every request and answers from a table keyed by tool name. */
function host(answers: Record<string, unknown>) {
  const calls: Array<{ method: string; params: { name: string; arguments: Record<string, unknown> } }> = [];
  const rpc = async (method: string, params: unknown) => {
    const p = params as { name: string; arguments: Record<string, unknown> };
    calls.push({ method, params: p });
    return ok(answers[p.name] ?? { error: "none" });
  };
  return { calls, rpc };
}

describe("cockpit bridge source", () => {
  it("maps every read route the screens use to a hub tool", () => {
    const routes: Array<[string, string]> = [
      ["/api/hub", "RUN_OVERVIEW"],
      ["/api/overview", "PLAN_OVERVIEW"],
      ["/api/components", "COMPONENTS"],
      ["/api/context", "HUB_CONTEXT"],
      ["/api/events", "EVENTS_TAIL"],
      ["/api/card?name=Header", "COMPONENT_CARD"],
      ["/api/rounds/round-3.md", "ROUNDS"],
      ["/api/time", "TIME"],
      ["/api/time?round=2", "TIME"],
      ["/api/milestones", "MILESTONES"],
      ["/api/capabilities", "CAPABILITIES"],
      ["/api/capacity", "CAPACITY"],
      ["/api/sessions", "SESSIONS"],
      ["/api/usage", "LLM_USAGE"],
    ];
    expect(routes.length).toBeGreaterThan(5); // floor
    for (const [path, tool] of routes) expect(routeToTool(path)?.name).toBe(tool);
    expect(routeToTool("/api/card?name=Header")?.args).toEqual({ name: "Header" });
    expect(routeToTool("/api/time?round=2")?.args).toEqual({ round: 2 });
    expect(routeToTool("/api/shot")).toBeNull();
  });

  it("turns a read into tools/call and unwraps the events tail", async () => {
    const h = host({ EVENTS_TAIL: { total: 2, hidden: 0, events: [{ ts: "t", type: "loop-start" }] }, HUB_CONTEXT: { prodUrl: "https://p" } });
    const s = bridgeSource(h.rpc, () => null);
    expect(await s.json("/api/events")).toEqual([{ ts: "t", type: "loop-start" }]);
    expect(await s.json("/api/context")).toEqual({ prodUrl: "https://p" });
    expect(h.calls.map((c) => [c.method, c.params.name])).toEqual([
      ["tools/call", "EVENTS_TAIL"],
      ["tools/call", "HUB_CONTEXT"],
    ]);
    expect(h.calls[0]?.params.arguments).toMatchObject({ all: true });
  });

  it("sends writes as tools and scopes every call to the chosen migration", async () => {
    const h = host({ TASK_ADD: { ok: true, id: "t1" }, ANSWER_QUESTION: { ok: true } });
    let mig: string | null = null;
    const s = bridgeSource(h.rpc, () => mig);
    await s.call("TASK_ADD", { text: "fix the header" });
    mig = "acme";
    await s.call("ANSWER_QUESTION", { id: "q1", answer: "yes" });
    expect(h.calls[0]?.params).toEqual({ name: "TASK_ADD", arguments: { text: "fix the header" } });
    expect(h.calls[1]?.params).toEqual({ name: "ANSWER_QUESTION", arguments: { id: "q1", answer: "yes", migration: "acme" } });
  });

  it("lists migrations unscoped, and null when the hub serves one", async () => {
    const many = host({ RUN_OVERVIEW: { migrations: [{ id: "a" }, { id: "b" }] } });
    expect(await bridgeSource(many.rpc, () => "a").json("/api/migrations")).toEqual([{ id: "a" }, { id: "b" }]);
    expect(many.calls[0]?.params.arguments).toEqual({});
    const one = host({ RUN_OVERVIEW: { hasState: true } });
    expect(await bridgeSource(one.rpc, () => null).json("/api/migrations")).toBeNull();
  });

  it("reports a failed tool as null, and has no stream", async () => {
    const s = bridgeSource(async () => ({ isError: true, content: [{ type: "text", text: "boom" }] }), () => null);
    expect(await s.json("/api/hub")).toBeNull();
    expect((await s.call("TASK_ADD", { text: "x" })).isError).toBe(true);
    expect(s.subscribe(() => {})).toBeTypeOf("function");
  });
});

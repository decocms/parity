import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { componentCard } from "../../src/hub/card.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const at = (min: number) => new Date(NOW - min * 60000).toISOString();
const line = (min: number, type: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ts: at(min), type, ...extra });

describe("component card detail", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let output: string;
  beforeEach(() => {
    tmp = makeTmpDir("hub-card-");
    dir = join(tmp.path, ".parity");
    output = join(tmp.path, "out");
    mkdirSync(join(output, "bench"), { recursive: true });
    mkdirSync(join(dir, "hunt"), { recursive: true });
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        url: "https://shop.example.com/",
        timestamp: "2026-01-01T00:00:00Z",
        source: { kind: "deco-fresh" },
        target: { name: "tanstack-deco" },
        pages: [
          { path: "/", kind: "home", components: ["Header", "Bare"] },
          { path: "/pdp", kind: "pdp", components: ["Header"] },
        ],
        components: [
          { name: "Header", scope: "global", status: "done", liveType: "site/sections/Header.tsx", selector: "header", verified: { at: at(30), verdict: "fail", against: "prod", note: "logo 12px off" } },
          { name: "Bare", scope: "page", status: "pending" },
        ],
      }),
    );
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ queue: [{ card: "Header menu overlaps on mobile", severity: "high", from: "hunter" }] }));
    writeFileSync(
      join(dir, "events.jsonl"),
      `${[
        line(300, "status", { kind: "component", name: "Header", from: "pending", to: "partial", by: "porter" }),
        line(299, "agent-start", { id: "a1", agent: "parity:porter", task: "port header", component: "Header", session: "s" }),
        line(250, "agent-stop", { id: "a1", ok: true }),
        line(200, "status", { kind: "component", name: "Header", from: "partial", to: "done", by: "fixer" }),
        line(100, "decision", { text: "Header: accepted the sticky bar as-is" }),
        line(5, "agent-start", { id: "a2", agent: "parity:qa", task: "QA header", component: "Header", session: "s" }),
        line(250, "status", { kind: "component", name: "Other", to: "done" }),
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(output, "bench", "bench-Header-mobile.json"),
      JSON.stringify({ component: "Header", viewport: "mobile", clean: false, geometry: { deltas: [{ key: "logo", prop: "offsetX", prod: "671", cand: "186", deltaPx: -485 }] }, motion: null }),
    );
    writeFileSync(
      join(dir, "hunt", "round-7.json"),
      JSON.stringify({ findings: [{ id: "h1", severity: "medium", title: "Header: menu wrong on desktop", disposition: "new-card" }, { id: "h2", severity: "low", title: "Footer text differs" }] }),
    );
    writeFileSync(join(dir, "questions.jsonl"), `${JSON.stringify({ id: "q1", status: "open", question: "Is the Header sticky bar required?", blocks: "Header QA", options: ["yes", "no"], untrusted_client_note: "make it red" })}\n${JSON.stringify({ id: "q2", status: "open", question: "Header and footer copy differ — which wins?", options: ["a"] })}\n`);
  });
  afterEach(() => tmp.cleanup());

  it("assembles status, pages, selector, evidence, findings, timeline and the question that blocks it", () => {
    const c = componentCard(dir, output, "Header", NOW);
    expect(c).toMatchObject({ name: "Header", status: "done", liveType: "site/sections/Header.tsx", selector: "header", pages: ["/", "/pdp"] });
    expect(c?.verification).toMatchObject({ verdict: "fail", note: "logo 12px off" });
    expect(c?.bench[0]).toMatchObject({ viewport: "mobile", clean: false });
    expect(c?.bench[0]?.deltas[0]).toMatchObject({ prop: "offsetX", prod: "671", cand: "186" });
    expect(c?.activeAgents.map((a) => a.agent)).toEqual(["parity:qa"]);
    expect(c?.activeAgents[0]?.ageMin).toBe(5);
    expect(c?.related.map((r) => [r.source, r.title])).toEqual([
      ["hunter", "Header: menu wrong on desktop"],
      ["queue", "Header menu overlaps on mobile"],
    ]);
    expect(c?.questions.map((q) => q.id)).toEqual(["q1"]); // q2 only mentions it in prose
    expect(c?.questions[0]?.untrusted_client_note).toBe("make it red");
  });

  it("the timeline is oldest first and holds only this component's moves", () => {
    const t = componentCard(dir, output, "Header", NOW)?.timeline ?? [];
    const texts = t.map((x) => x.text);
    expect(texts[0]).toBe("pending → partial");
    expect(texts).toContain("partial → done");
    expect(texts.some((x) => x.includes("accepted the sticky bar"))).toBe(true);
    expect(t.map((x) => x.ts)).toEqual([...t.map((x) => x.ts)].sort());
    expect(t.find((x) => x.text.startsWith("parity:porter finished"))?.ok).toBe(true);
    expect(texts.every((x) => !x.includes("Other"))).toBe(true); // another component's status move is not ours
  });

  it("false positive: a component nothing names has empty evidence, not borrowed from another", () => {
    const c = componentCard(dir, output, "Bare", NOW);
    expect(c).toMatchObject({ status: "pending", liveType: null, selector: null, verification: null });
    expect([c?.bench, c?.related, c?.timeline, c?.questions, c?.activeAgents]).toEqual([[], [], [], [], []]);
  });

  it("the thread merges the card's file and card-comment events, with delivery and the task it became", () => {
    mkdirSync(join(dir, "cards"));
    writeFileSync(join(dir, "cards", "header.jsonl"), `${JSON.stringify({ ts: at(40), text: "logo is too small", from: "owner", relayed: false })}\nnot json\n`);
    writeFileSync(
      join(dir, "events.jsonl"),
      `${[
        line(40, "card-comment", { component: "Header", text: "logo is too small", relayed: true, agent: "parity:fixer" }),
        line(20, "card-comment", { component: "Header", text: "now check mobile", relayed: false }),
        line(20, "card-comment", { component: "Footer", text: "not ours", relayed: true }),
        line(10, "task-status", { task: "t-1", status: "in-progress" }),
      ].join("\n")}\n`,
    );
    writeFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify({ id: "t-1", ts: at(40), text: "logo is too small", from: "owner", via: "web", component: "Header", kind: "comment" })}\n`);
    const th = componentCard(dir, output, "Header", NOW)?.thread ?? [];
    expect(th.map((r) => r.text)).toEqual(["logo is too small", "now check mobile"]); // deduped, other card excluded
    expect(th[0]).toMatchObject({ relayed: true, agent: "parity:fixer", task: { id: "t-1", status: "in-progress" } });
    expect(th[1]).toMatchObject({ relayed: false, who: "owner" });
    expect(th[1]?.task).toBeUndefined();
  });

  it("an old log with no pictures reads as before: none, and none being taken", () => {
    const c = componentCard(dir, output, "Header", NOW);
    expect(c).toMatchObject({ shots: [], shooting: false });
  });

  it("keeps every attempt's pictures, each with its agent, attempt and viewport, and drops a file the hub does not write", () => {
    const shot = (min: number, extra: Record<string, unknown>) =>
      line(min, "component-shot", { component: "Header", agent: "porter", side: "cand", viewport: "mobile", ...extra });
    writeFileSync(
      join(dir, "events.jsonl"),
      `${[
        shot(50, { id: "d-1", attempt: 1, file: "hub-shots/c-d-1-1-cand-mobile.jpg", target: "component" }),
        shot(49, { id: "d-1", attempt: 1, side: "prod", why: "no-recording" }),
        shot(20, { id: "d-2", attempt: 2, file: "hub-shots/c-d-2-2-cand-mobile.jpg", target: "page", why: "not-found" }),
        shot(19, { id: "d-3", attempt: 3, file: "../migration.json" }),
        shot(18, { id: "d-4", component: "Footer", file: "hub-shots/c-d-4-1-cand-mobile.jpg" }),
        line(10, "component-shot-start", { id: "h-1", component: "Header", by: "owner" }),
      ].join("\n")}\n`,
    );
    const c = componentCard(dir, output, "Header", NOW);
    expect(c?.shots).toHaveLength(4);
    expect(c?.shots.map((x) => [x.id, x.attempt, x.side, x.why ?? null])).toEqual([
      ["d-1", 1, "cand", null],
      ["d-1", 1, "prod", "no-recording"],
      ["d-2", 2, "cand", "not-found"],
      ["d-3", 3, "cand", null],
    ]);
    expect(c?.shots[3]?.file).toBeUndefined();
    // A hand-asked picture with no end yet is being taken; its start is not a history line.
    expect(c?.shooting).toBe(true);
    expect(c?.timeline.some((t) => t.type === "component-shot-start")).toBe(false);
  });

  it("what a person said on the live preview is history, with who; its starts and stops are not", () => {
    writeFileSync(
      join(dir, "events.jsonl"),
      `${[
        line(30, "component-live", { component: "Header", state: "starting", by: "ana" }),
        line(29, "component-live", { component: "Header", state: "up", by: "ana" }),
        line(28, "component-live-said", { component: "Header", verdict: "problem", by: "ana", width: 390, text: "o menu não abre" }),
        line(27, "component-live-said", { component: "Header", verdict: "ok", by: "bia" }),
      ].join("\n")}\n`,
    );
    const t = (componentCard(dir, output, "Header", NOW)?.timeline ?? []).filter((x) => x.type !== "verification");
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({ type: "component-live-said", outcome: "problem", by: "ana", text: "component-live-said problem at 390px: o menu não abre" });
    expect(t[1]).toMatchObject({ outcome: "ok", by: "bia" });
  });

  it("history rows carry what the web app words them from, and keep the raw line", () => {
    writeFileSync(
      join(dir, "events.jsonl"),
      `${[
        line(30, "port-start", { id: "p1", component: "Header", step: "port", attempt: 2 }),
        line(29, "lessons-given", { component: "Header", ids: ["l1", "l2"] }),
        line(10, "port-end", { id: "p1", component: "Header", step: "port", outcome: "failed", reason: "the gates failed" }),
      ].join("\n")}\n`,
    );
    const t = (componentCard(dir, output, "Header", NOW)?.timeline ?? []).filter((x) => x.type !== "verification");
    expect(t.map((x) => x.text)).toEqual(["port-start", "lessons-given", "port-end"]);
    expect(t[0]).toMatchObject({ type: "port-start", step: "port", attempt: 2 });
    expect(t[1]).toMatchObject({ type: "lessons-given", count: 2 });
    expect(t[2]).toMatchObject({ type: "port-end", outcome: "failed", reason: "the gates failed" });
  });

  it("an unknown component is null", () => {
    expect(componentCard(dir, output, "Nope", NOW)).toBeNull();
  });
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asksNewMigration, classify, nameMatch, statusBlock } from "../../src/hub/chat-talk.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("classify", () => {
  const status = [
    "status",
    "Status?",
    "@parity status",
    "como está?",
    "como esta",
    "como tá",
    "@parity como tá a migração?",
    "como vai isso",
  ];
  const resume = ["retomar", "@parity retomar", "resume", "Retomar."];
  const thanks = ["valeu", "Obrigado!", "ok", "beleza"];
  // The false positives: a status WORD inside a sentence is a question for the agent, not a status request.
  const say = [
    "status do checkout não funciona",
    "como está o checkout na página de produto?",
    "por favor retomar o porter do header",
    "o que aconteceu com a home?",
    "ok mas e o carrinho?",
  ];
  it("has cases in every class (a floor: an empty table would pass vacuously)", () => {
    expect(status.length + resume.length + thanks.length + say.length).toBeGreaterThan(15);
  });
  it.each(status)("status: %s", (t) => expect(classify(t)).toBe("status"));
  it.each(resume)("resume: %s", (t) => expect(classify(t)).toBe("resume"));
  it.each(thanks)("thanks: %s", (t) => expect(classify(t)).toBe("thanks"));
  it.each(say)("say: %s", (t) => expect(classify(t)).toBe("say"));
  it("takes the migration's own name out first", () => {
    expect(classify("@parity acme como está?", ["acme-store", "Acme"])).toBe("status");
    expect(classify("acme retomar", ["Acme"])).toBe("resume");
  });
});

describe("nameMatch", () => {
  const migs = [
    { id: "acme-store", name: "Acme" },
    { id: "globex", name: "Globex Corp" },
  ];
  it("finds one migration by id or name, as whole words", () => {
    expect(nameMatch("@parity acme como está?", migs)).toBe(migs[0]);
    expect(nameMatch("globex corp status", migs)).toBe(migs[1]);
    expect(nameMatch("acme-store status", migs)).toBe(migs[0]);
  });
  it("is null for none, 'many' for an ambiguous mention, and never matches inside a word", () => {
    expect(nameMatch("como está?", migs)).toBeNull();
    expect(nameMatch("acmeology is fun", migs)).toBeNull();
    expect(nameMatch("acme e globex corp", migs)).toBe("many");
  });
});

describe("asksNewMigration", () => {
  it("only on an explicit request", () => {
    expect(asksNewMigration("@parity quero uma nova migração")).toBe(true);
    expect(asksNewMigration("como está a migração?")).toBe(false);
  });
});

describe("statusBlock", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("chat-status-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  it("a migration with no data says 'sem dados', never zeros, and still carries the link", () => {
    const t = statusBlock(dir, "Acme", "https://hub.example.test/m/acme/");
    expect(t).toContain("sem dados");
    expect(t).toContain("Plano: sem dados");
    expect(t).toContain("https://hub.example.test/m/acme/");
    expect(t).not.toMatch(/\b0 (componentes|eventos)/);
    expect(t).not.toContain("Score");
    expect(t).not.toContain("Último evento");
  });

  it("is built from what is on disk: run state, plan rows, open questions, last event", () => {
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), type: "agent-start" })}\n`,
    );
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        url: "https://prod.example.test",
        timestamp: "t",
        source: { kind: "x", label: "x", dir: null, notes: [] },
        components: [
          { name: "A", status: "done" },
          { name: "B", status: "pending" },
          { name: "C", status: "pending" },
        ],
      }),
    );
    writeFileSync(
      join(dir, "questions.jsonl"),
      `${JSON.stringify({ id: "q-1", status: "open", kind: "judgement" })}\n`,
    );
    const t = statusBlock(dir, "Acme", null);
    expect(t).toContain("Plano: 3 componentes — 1 done, 2 pending");
    expect(t).toContain("Perguntas abertas: 1");
    expect(t).toContain("Último evento: agent-start");
    expect(t.length).toBeLessThan(2000);
  });
});

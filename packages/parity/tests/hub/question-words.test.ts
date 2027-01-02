import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SETUP_STEPS } from "../../../cockpit/src/lib/home.ts";
import {
  QUESTION_CODES,
  type QuestionCode,
  STEP_NAMES,
  WORDS,
  codeOf,
  wordsOf,
} from "../../src/hub/question-words.ts";
import { parkQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SRC = join(import.meta.dirname, "../../src");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );

/**
 * Every shape a writer of `questions.jsonl` parks, read from the source: a `code: "…"` on a park line, or the first
 * argument of the routers' park helpers. The words module itself is the table, not a writer.
 */
function parkedCodes(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const helper = /\b(?:need|park|ask|stopper)\(\s*"([a-z][\w-]*)",/g;
  const field = /\bcode: "([a-z][\w-]*)"/g;
  for (const f of files(SRC)) {
    if (f.endsWith("question-words.ts")) continue;
    const text = readFileSync(f, "utf8");
    if (!/parkQuestion\(|do: "park"|ParkInput/.test(text)) continue;
    for (const re of [helper, field])
      for (const m of text.matchAll(re)) {
        const code = m[1] as string;
        found.set(code, [...(found.get(code) ?? []), f.slice(SRC.length + 1)]);
      }
  }
  return found;
}

describe("every question the run parks has words", () => {
  const parked = parkedCodes();

  it("reads the park sites from the source, and there are as many as the words know", () => {
    // The floor first: a scan that found nothing would pass every check below.
    expect(parked.size).toBeGreaterThanOrEqual(80);
    expect(QUESTION_CODES.length).toBe(parked.size);
  });

  it("each shape parked in the source has words, and each word is parked somewhere", () => {
    const unknown = [...parked.keys()].filter((c) => !(c in WORDS));
    expect(unknown, `parked with no words in question-words.ts: ${unknown.join(", ")}`).toEqual([]);
    const dead = QUESTION_CODES.filter((c) => !parked.has(c));
    expect(dead, `words no writer parks: ${dead.join(", ")}`).toEqual([]);
  });

  it.each(QUESTION_CODES)(
    "%s says what stopped, what to do, and each answer by what it does",
    (code) => {
      const options = ["retry", "stop", "skip", "approve", "deny", "done"];
      const w = wordsOf({
        id: "q-x-1",
        code,
        options,
        cause: { step: "golden", count: 2, reason: "exit 1" },
        page: "/p",
      });
      expect(w.code).toBe(code);
      expect(w.title.length).toBeGreaterThan(8);
      expect(w.todo.length).toBeGreaterThan(8);
      const said = [w.title, w.why, w.todo, ...w.answers.flatMap((a) => [a.label, a.effect])].join(
        " ",
      );
      expect(said).not.toMatch(/undefined|NaN|\$\{|\[object/);
      // The value sent is the run's own, whatever the button says.
      expect(w.answers.map((a) => a.value)).toEqual(options);
      // Each button says what happens, never the value ("retry"); most say "Tentar de novo", some say better.
      for (const a of w.answers) expect(a.label, a.value).not.toBe(a.value);
      expect(w.answers.find((a) => a.value === "stop")?.confirm).toBe(true);
    },
  );

  it("names the steps as the overview does", () => {
    expect(SETUP_STEPS.length).toBeGreaterThan(5);
    for (const s of SETUP_STEPS) expect(STEP_NAMES[s.id]).toBe(s.label);
  });
});

describe("the stopped run's question, as it was written", () => {
  // The shape seen on a real run: a recording that died with a native stack and no message.
  const golden = {
    id: "q-run-4",
    kind: "hard-stop",
    phase: "run",
    blocks: "run: golden",
    options: ["retry", "stop"],
    question:
      'golden failed 2 times in a row, the last with: parity run left no recording (exit null): 57: 0x1045658a8 node::Start(int, char**) [/usr/local/bin/node] / 58: 0x187003e00 start [/usr/lib/dyld]. Fix what stops it, then answer "retry", or "stop".',
  };

  it("says which step stopped, how often, that it is parity's own, and what each button does", () => {
    const w = wordsOf(golden);
    expect(w.code).toBe("run-step-failed");
    expect(w.title).toBe("Gravação da loja atual parou");
    expect(w.why).toBe(
      "Falhou 2 vezes seguidas. Da última vez, o processo do parity caiu sem dizer por quê.",
    );
    expect(w.ours).toBe(
      "Isso é uma falha do próprio parity, não da loja nem de algo que você fez. Uma atualização do parity costuma resolver.",
    );
    expect(w.todo).toMatch(/^Não é nada do seu lado/);
    expect(w.yours).toBe(false);
    expect(w.answers).toEqual([
      expect.objectContaining({ value: "retry", label: "Tentar de novo" }),
      expect.objectContaining({ value: "stop", label: "Parar a migração", confirm: true }),
    ]);
    // Nothing of the raw stack in the words: it stays in the question, under "Detalhes técnicos".
    expect(JSON.stringify(w)).not.toMatch(/node::|0x1045/);
  });

  it("the same question written with its code and cause reads the same", () => {
    const w = wordsOf({
      ...golden,
      code: "run-step-failed",
      cause: {
        step: "golden",
        count: 2,
        reason: "parity run left no recording (exit null): node::Start",
      },
    });
    expect(w).toEqual(wordsOf(golden));
  });

  it("a failure of the store or of access is not called parity's own (false positive)", () => {
    const github = wordsOf({
      ...golden,
      code: "run-step-failed",
      cause: { step: "golden", count: 2, reason: "HTTP 403 from GitHub" },
    });
    expect(github.ours).toBeUndefined();
    expect(github.yours).toBe(true);
    // An agent's step that ran long is the work's size, not our tool's timeout.
    const porting = wordsOf({
      ...golden,
      code: "run-step-failed",
      cause: { step: "porting", count: 2, reason: "timed out" },
    });
    expect(porting.ours).toBeUndefined();
    const recording = wordsOf({
      ...golden,
      code: "run-step-failed",
      cause: { step: "golden", count: 2, reason: "timed out" },
    });
    expect(recording.ours).toMatch(/falha do próprio parity/);
    expect(recording.why).toMatch(/passou do tempo/);
    const memory = wordsOf({
      ...golden,
      code: "run-step-failed",
      cause: { step: "porting", count: 2, reason: "FATAL ERROR: JavaScript heap out of memory" },
    });
    expect(memory.why).toMatch(/ficou sem memória/);
    // A shape whose sentence does not name the cause gets it in the note.
    const gate = wordsOf({
      id: "q-x",
      code: "porting-gate",
      cause: { count: 3, reason: "JavaScript heap out of memory" },
    });
    expect(gate.why).toContain("o parity ficou sem memória");
    expect(gate.ours).toMatch(/falha do próprio parity, não da loja/);
  });

  it("an empty triage shows what the triage asks, and says it found nothing only when it asked nothing", () => {
    const q = { id: "q", code: "page-empty-triage", kind: "hard-stop", page: "/p", question: "x" };
    expect(wordsOf(q)).toMatchObject({ title: expect.stringContaining("não achou o que corrigir") });
    expect(wordsOf({ ...q, cause: { reason: "port the pop-up?" } })).toMatchObject({
      ...{ title: expect.stringContaining("deixou uma decisão para você"), why: "port the pop-up?" },
    });
  });

  it("names the component, so two such questions open together can be told apart", () => {
    const of = (blocks?: string) =>
      wordsOf({ id: "q-x", code: "porting-component-unknown", question: "x", blocks }).title;
    expect(of("porting: component menu-open")).toBe(
      "O componente menu-open não tem de onde ser portado",
    );
    expect(of()).toBe("Um componente não tem de onde ser portado");
  });
  it("names the program the machine lacks when the gates cannot run", () => {
    const gate = wordsOf({
      id: "q-x",
      code: "porting-gate",
      question:
        "The target's gates gave no verdict 2 times in a row, so no ported component can land. The last time: `yarn install` did not finish: spawn yarn ENOENT",
    });
    expect(gate.why).toBe(
      "Elas não deram veredito 2 vezes seguidas, então nenhum componente entra. Da última vez, o programa yarn não está instalado na máquina que roda a migração.",
    );
    expect(gate.ours).toBeUndefined();
  });
});

describe("a question written before the code", () => {
  const cases: Array<[string, Partial<Parameters<typeof codeOf>[0]>, QuestionCode | null]> = [
    [
      "the loop stuck",
      { blocks: "run: loop", question: "The run loop makes no progress: x." },
      "run-loop-stuck",
    ],
    [
      "the loop restarted",
      { blocks: "run: loop", question: "The run loop was started again, and it stays stopped" },
      "run-loop-restarted",
    ],
    [
      "a page's loop",
      { blocks: "page /p: loop", question: "The loop of page /p makes no progress" },
      "page-loop-stuck",
    ],
    ["the credential", { blocks: "run: github credential" }, "github-credential"],
    ["a page's measurement", { blocks: "page /p: measurement" }, "page-nothing-measured"],
    ["a page guard", { blocks: "page /p: route scope" }, "page-guard"],
    ["a card", { blocks: "card acme-12", options: ["retry", "as-is", "defer"] }, "card-give-up"],
    [
      "a component",
      { blocks: "porting: component Header", options: ["retry", "from-capture", "skip"] },
      "porting-component-unknown",
    ],
    [
      "a component that failed",
      { blocks: "porting: component Header", options: ["retry", "skip"] },
      "porting-component-failed",
    ],
    ["a catalog load", { blocks: "catalog: load r1 abc" }, "catalog-load-approve"],
    ["a stuck catalog load", { blocks: "catalog: load stuck r1 #2" }, "catalog-load-stuck"],
    ["a go-live item", { blocks: "go-live: dns" }, "go-live-item"],
    ["a drift", { blocks: "go-live: drift abc123" }, "source-drift"],
    [
      "hosting",
      {
        blocks: "workflows: hosting",
        question: "Install the deco-hosting GitHub App on acme/site, then answer",
      },
      "hosting-app",
    ],
    ["an approval", { id: "q-approval-0123456789abcdef-1" }, "approval"],
    [
      "a person's page step",
      { blocks: "page /p: merge of PR 3", step: "merge", page: "/p", options: ["done", "failed"] },
      "page-hand-over",
    ],
    [
      "a client's note",
      { phase: "client-notes", kind: "judgement", blocks: "client-notes: x" },
      "client-note",
    ],
    [
      "a step's failure",
      {
        blocks: "run: inventory",
        question: "inventory failed 2 times in a row, the last with: x. Fix what stops it",
      },
      "run-step-failed",
    ],
    [
      "something else on a step",
      { blocks: "run: inventory", question: "Something nobody wrote words for." },
      null,
    ],
    ["nothing known", { blocks: "acme: something" }, null],
  ];
  it.each(cases)("%s", (_, q, code) => {
    expect(codeOf({ id: "q-x-1", ...q })).toBe(code);
  });

  it("an unknown one is shown as written, answerable in free text, with its options as they are", () => {
    const w = wordsOf({ id: "q-x-1", question: "Pick a colour?", options: ["teal", "retry"] });
    expect(w.code).toBe("unknown");
    expect(w.body).toBe(true);
    expect(w.text).toBe(true);
    expect(w.answers.map((a) => a.label)).toEqual(["teal", "Tentar de novo"]);
  });
});

describe("the record", () => {
  const tmp = makeTmpDir();
  afterEach(() => tmp.cleanup());
  it("keeps the code and the cause beside the sentence, which stays as written", () => {
    const question =
      'golden failed 2 times in a row, the last with: x. Fix what stops it, then answer "retry", or "stop".';
    const r = parkQuestion(tmp.path, {
      ...{ code: "run-step-failed", cause: { step: "golden", count: 2, reason: "x" } },
      ...{
        kind: "hard-stop",
        phase: "run",
        question,
        options: ["retry", "stop"],
        applied: "blocked",
        blocks: "run: golden",
      },
    });
    expect(r.ok).toBe(true);
    const [q] = readQuestions(tmp.path);
    expect(q).toMatchObject({
      code: "run-step-failed",
      cause: { step: "golden", count: 2, reason: "x" },
      question,
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  type HomeInput,
  type HomeState,
  SETUP_STEPS,
  contractSummary,
  goLivePr,
  homeState,
  pageRows,
  refusalWords,
  routeWords,
  setupSteps,
  valueWords,
} from "../../../cockpit/src/lib/home.ts";
import type {
  ContractRead,
  HubEvent,
  HubOverview,
  InventoryProgress,
  Question,
  RunRead,
} from "../../../cockpit/src/lib/hub.ts";
import { STEP_ENDS } from "../../src/hub/run-router.ts";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const at = (min: number) => new Date(NOW - min * 60000).toISOString();

const hub = (
  o: {
    phase?: string;
    round?: number;
    setupDone?: boolean;
    status?: HubOverview["runState"]["status"];
    halts?: HubOverview["runState"]["halts"];
    budget?: { fixRounds?: number; used?: number };
  } = {},
) =>
  ({
    hasState: true,
    state: {
      phase: o.phase,
      round: o.round,
      budget: o.budget,
      stack: "vtex-io",
      platform: "faststore-v4",
    },
    runState: {
      status: o.status ?? "no-events",
      lastEventAt: at(30),
      ageMin: 30,
      reason: null,
      halts: o.halts,
    },
    loop:
      o.setupDone === undefined
        ? null
        : {
            setup: { done: o.setupDone, phases: [] },
            budget: null,
            finished: false,
            current: null,
            rounds: [],
          },
    agents: [],
    summaries: [],
    scores: [],
    stepSince: null,
  }) as unknown as HubOverview;

const run = (state: RunRead["state"], o: Partial<RunRead> = {}): RunRead => ({
  state,
  reason: "x",
  questions: [],
  plugin: null,
  refusal: null,
  inHub: true,
  ...o,
});

const contract = (o: Partial<ContractRead> = {}): ContractRead => ({
  state: "unconfirmed",
  mode: "autonomous",
  confirmedAt: null,
  confirmedBy: null,
  intake: { state: "valid" },
  items: [
    { group: "source", item: "target", value: "faststore-v4", from: "intake" },
    { group: "source", item: "target-repo", value: "acme/store", from: "intake" },
    { group: "scope", item: "routes", value: "whole site", from: "default" },
    { group: "budget", item: "fix-rounds", value: 8, from: "intake" },
    { group: "autonomy", item: "mode", value: "autonomous", from: "default" },
    { group: "autonomy", item: "hard-stops", value: ["deploy", "domain"], from: "default" },
  ],
  open: [],
  revision: "r1",
  canConfirm: true,
  ...o,
});

const q = (id: string, o: Partial<Question> = {}): Question => ({
  id,
  status: "open",
  question: `Pergunta ${id}?`,
  options: ["sim", "não"],
  ...o,
});

const input = (o: Partial<HomeInput> = {}): HomeInput => ({
  name: "Acme",
  hub: hub(),
  run: run("idle"),
  contract: contract(),
  questions: [],
  events: [],
  now: NOW,
  ...o,
});

const NOTHING_NEEDS_YOU = /nada precisa de você/i;
const says = (s: HomeState) => [s.title, ...s.lines].join(" ");

describe("the first screen: one state, one sentence, one action", () => {
  it("not started: ready, the summary in words, and Começar", () => {
    const s = homeState(input());
    expect(s.kind).toBe("not-started");
    expect(s.title).toBe("Tudo pronto para começar.");
    expect(s.action).toEqual({ do: "start", label: "Começar" });
    expect(s.lines[0]).toBe(
      "Vai migrar o site inteiro, de VTEX IO para FastStore v4, no repositório acme/store.",
    );
    expect(s.lines.join(" ")).toContain("Até 8 rodadas de correção");
    expect(says(s)).not.toMatch(NOTHING_NEEDS_YOU);
  });

  it("contract confirmed but not running: still not started, Começar only starts", () => {
    const s = homeState(input({ contract: contract({ state: "confirmed", confirmedAt: at(5) }) }));
    expect(s.kind).toBe("not-started");
    expect(s.action).toEqual({ do: "start", label: "Começar" });
    // A run that ended waiting on the contract with a confirmed one is a stop, not "ready".
    expect(
      homeState(input({ run: run("waiting"), contract: contract({ state: "confirmed" }) })).kind,
    ).toBe("stopped");
  });

  it("the server's 'contract not confirmed' refusal does not turn Começar off: confirming is its first step", () => {
    const s = homeState(
      input({
        run: run("idle", {
          refusal: "the run contract is not confirmed: the owner confirms it in the hub",
        }),
      }),
    );
    expect(s.action).toEqual({ do: "start", label: "Começar" });
    expect(homeState(input({ startFix: "accounts" })).action).toEqual({
      do: "accounts",
      label: "Conectar conta",
    });
    const plugin = homeState(
      input({ run: run("idle", { refusal: "a plugin session conducts this migration" }) }),
    );
    expect(plugin.action).toMatchObject({
      do: "start",
      disabled: expect.stringContaining("plugin"),
    });
  });

  it("a contract item still open: Começar is there, off, with what is missing in words", () => {
    const s = homeState(input({ contract: contract({ open: ["source", "target-repo"] }) }));
    expect(s.kind).toBe("not-started");
    expect(s.title).toBe("Acme ainda não começou.");
    expect(s.action).toEqual({
      do: "start",
      label: "Começar",
      disabled: "Falta responder: Código da loja atual, Repositório novo.",
    });
  });

  it("a contract that could not be read is not a ready one", () => {
    expect(homeState(input({ contract: null })).action).toMatchObject({
      do: "start",
      disabled: expect.stringContaining("contrato"),
    });
  });

  it("setting up: the parallel steps, each with its state and time", () => {
    const events: HubEvent[] = [
      { ts: at(10), type: "run-loop-start", id: "r1" },
      { ts: at(9), type: "run-step-start", step: "inventory", id: "r1" },
      { ts: at(9), type: "inventory-start", prod: "https://example.com" },
      { ts: at(9), type: "run-step-start", step: "target-repo", id: "r1" },
      { ts: at(7), type: "target-repo-end", status: "ready" },
      { ts: at(7), type: "run-step-start", step: "template", id: "r1" },
    ];
    const s = homeState(
      input({
        hub: hub({ phase: "repo-setup", setupDone: false }),
        run: run("running", { since: at(10) }),
        events,
      }),
    );
    expect(s.kind).toBe("setting-up");
    expect(s.title).toBe("Acme está sendo preparada.");
    const porting = homeState(
      input({
        hub: hub({ phase: "porting", setupDone: false }),
        run: run("running", { since: at(10) }),
        events,
      }),
    );
    expect(porting.chip).toBe("escrevendo componentes");
    // Does it need me, what now, what next: before the list, in the person's words.
    expect(s.lines).toEqual([
      "Nada precisa de você agora. Agora: inventário da loja, template.",
      "Depois: leitura da loja atual, plano das páginas, gravação da loja atual, regras do projeto, publicação, instalação e build; então começa a migração das páginas.",
    ]);
    const steps = s.steps ?? [];
    expect(steps.length).toBe(SETUP_STEPS.length + 1);
    const by = Object.fromEntries(steps.map((x) => [x.id, x]));
    expect(by.inventory).toMatchObject({ state: "running", startedAt: at(9), endedAt: null });
    expect(by["target-repo"]).toMatchObject({ state: "done", startedAt: at(9), endedAt: at(7) });
    expect(by.template).toMatchObject({ state: "running", startedAt: at(7) });
    expect(by.workflows?.state).toBe("pending");
    expect(by.build?.state).toBe("pending");
  });

  it("production's recording and the template, side by side: two running (#908)", () => {
    const events: HubEvent[] = [
      { ts: at(12), type: "run-loop-start", id: "r1" },
      { ts: at(11), type: "plan-end", status: "planned" },
      { ts: at(11), type: "run-step-start", step: "golden", id: "r1" },
      { ts: at(10), type: "run-step-start", step: "target-repo", id: "r1" },
      { ts: at(9), type: "target-repo-end", status: "ready" },
      { ts: at(9), type: "run-step-start", step: "template", id: "r1" },
    ];
    const s = homeState(
      input({
        hub: hub({ phase: "template-bootstrap", setupDone: false }),
        run: run("running", { since: at(12) }),
        events,
      }),
    );
    const steps = s.steps ?? [];
    expect(steps.length).toBe(SETUP_STEPS.length + 1);
    const live = steps.filter((x) => x.state === "running").map((x) => x.id);
    expect(live).toEqual(["golden", "template"]);
  });

  it("pages written while production is recorded: both said, and that no page is compared before it ends", () => {
    const events: HubEvent[] = [
      { ts: at(50), type: "run-loop-start", id: "r1" },
      { ts: at(49), type: "plan-end", status: "planned" },
      { ts: at(49), type: "run-step-start", step: "golden", id: "r1" },
      { ts: at(30), type: "phase-change", phase: "porting" },
      { ts: at(30), type: "run-step-start", step: "porting", id: "r1" },
    ];
    const lines = (phase: string, more: HubEvent[] = []) =>
      homeState(
        input({
          hub: hub({ phase, setupDone: false }),
          run: run("running", { since: at(50) }),
          events: [...events, ...more],
        }),
      ).lines;
    expect(lines("porting")).toHaveLength(2);
    expect(lines("porting")[0]).toBe(
      "Nada precisa de você agora. A gravação e os componentes andam juntos.",
    );
    expect(lines("porting")[1]).toMatch(
      /^Depois: .*instalação e build; então começa a migração das páginas\.$/,
    );
    // The recording in: no longer two things, and no more "two at once".
    const recorded = lines("porting", [{ ts: at(5), type: "golden-end", status: "recorded" }]);
    expect(recorded.join(" ")).not.toContain("andam juntos");
    // The setup with the recording running is the old words: nothing is written yet.
    expect(lines("template-bootstrap")[0]).toBe(
      "Nada precisa de você agora. Agora: gravação da loja atual.",
    );
  });

  it("a step started under a run that no longer runs is interrupted, never running forever", () => {
    const steps = setupSteps([{ ts: at(9), type: "run-step-start", step: "template" }], false);
    expect(steps.find((x) => x.id === "template")?.state).toBe("stopped");
    // A second try: the first try's end belongs to the first.
    const retry = setupSteps(
      [
        { ts: at(9), type: "inventory-start" },
        { ts: at(8), type: "inventory-end", status: "failed" },
        { ts: at(5), type: "inventory-start" },
      ],
      true,
    );
    expect(retry.find((x) => x.id === "inventory")).toMatchObject({
      state: "running",
      startedAt: at(5),
    });
  });

  it("working: page now, and only here 'nada precisa de você'", () => {
    const s = homeState(
      input({
        hub: hub({ phase: "fix", round: 2, setupDone: true, status: "running" }),
        run: run("running", { since: at(40) }),
      }),
    );
    expect(s.kind).toBe("working");
    expect(s.title).toBe("Acme está sendo migrada.");
    expect(says(s)).toMatch(NOTHING_NEEDS_YOU);
    // Questions not read: it does not claim nothing waits on the person.
    expect(
      says(
        homeState(
          input({
            hub: hub({ phase: "fix", setupDone: true }),
            run: run("running"),
            questions: null,
          }),
        ),
      ),
    ).not.toMatch(NOTHING_NEEDS_YOU);
  });

  it("waiting for you: the first question with its options, and how many more", () => {
    const s = homeState(
      input({
        hub: hub({ phase: "fix", setupDone: true }),
        run: run("running"),
        questions: [q("q1"), q("q2", { status: "answered" }), q("q3"), q("q4")],
      }),
    );
    expect(s.kind).toBe("waiting");
    expect(s.title).toBe("Acme espera 3 respostas suas.");
    expect(s.question).toMatchObject({
      id: "q1",
      text: "Pergunta q1?",
      options: ["sim", "não"],
      more: 2,
    });
    expect(says(s)).not.toMatch(NOTHING_NEEDS_YOU);
  });

  it("a question and a stop at the same time: the question is the action, the stop is said", () => {
    const s = homeState(
      input({
        hub: hub({ phase: "fix" }),
        run: run("failed", { reason: "the porter crashed", since: at(20) }),
        questions: [q("q1")],
      }),
    );
    expect(s.kind).toBe("waiting");
    expect(s.title).toBe("Acme espera uma resposta sua.");
    expect(s.lines.join(" ")).toContain("parou com um erro");
    expect(s.technical).toBe("the porter crashed");
    expect(s.action).toBeNull();
  });

  it("waiting with every question answered: the one thing left is Retomar, and the card says so", () => {
    // The live case: "Tentar de novo" answered, the run ended waiting, and the card said "A execução espera uma
    // pessoa" over no question at all.
    const s = homeState(
      input({
        hub: hub({ phase: "reconcile" }),
        run: run("waiting", { reason: "q-run-1 is open", since: at(5) }),
        contract: contract({ state: "confirmed" }),
        questions: [q("q1", { status: "answered" })],
      }),
    );
    expect(s).toMatchObject({ kind: "stopped", action: { do: "resume", label: "Retomar" } });
    expect(s.lines[0]).toBe(
      "Tudo respondido: ela volta a andar quando alguém tocar em Retomar.",
    );
    expect(says(s)).not.toMatch(/espera uma pessoa/);
    expect(says(s)).not.toMatch(NOTHING_NEEDS_YOU);
  });

  it("a supervised contract's refusal is said as the contract's, not as a plugin session", () => {
    const why =
      "the run contract is supervised: every step waits for a person, and the hub runs only an autonomous contract. To hand the run to the hub, the owner sets the mode; or the plugin keeps conducting it";
    expect(refusalWords(why)).toBe("O contrato é supervisionado: o hub só conduz uma migração autônoma.");
  });

  it("paused with questions open can be resumed without answering them; waiting for them cannot", () => {
    const q = [{ id: "q1", status: "open", question: "Retry?" }];
    const at = (state: "paused" | "waiting") =>
      homeState(input({ hub: hub({ phase: "fix" }), run: run(state), questions: q as never }));
    expect(at("paused")).toMatchObject({ kind: "waiting", action: { do: "resume", label: "Retomar" } });
    expect(at("waiting")).toMatchObject({ kind: "waiting", action: null });
  });
  it("stopped: why, since when, and the button that solves it", () => {
    const paused = homeState(
      input({
        hub: hub({ phase: "fix" }),
        run: run("paused", { reason: "paused in the hub by someone", since: at(15) }),
      }),
    );
    expect(paused).toMatchObject({
      kind: "stopped",
      chip: "pausada",
      action: { do: "resume", label: "Retomar" },
    });
    expect(paused.title).toMatch(/^Acme está pausada desde as \d\d:\d\d\.$/);
    expect(paused.lines).toContain("Alguém pausou a execução.");
    expect(says(paused)).not.toMatch(NOTHING_NEEDS_YOU);

    const accounts = homeState(
      input({ hub: hub({ phase: "fix" }), run: run("paused"), startFix: "accounts" }),
    );
    expect(accounts.action).toEqual({ do: "accounts", label: "Conectar conta" });

    const memory = homeState(
      input({
        hub: hub({ phase: "fix", halts: [{ reason: "machine-down", sinceMin: 3, sentence: "" }] }),
        run: run("failed", { reason: "worker refused: not enough memory" }),
      }),
    );
    expect(memory).toMatchObject({ tone: "bad", action: { do: "resume" } });
    expect(memory.lines.join(" ")).toContain("sem memória");

    const budget = homeState(
      input({
        hub: hub({ phase: "fix", status: "stopped", budget: { fixRounds: 5, used: 5 } }),
        run: run("waiting"),
        contract: contract({ state: "confirmed" }),
      }),
    );
    expect(budget.action).toEqual({ do: "budget", label: "Aumentar orçamento" });

    const limit = homeState(input({ run: run("limit", { until: at(-30), since: at(5) }) }));
    expect(limit).toMatchObject({
      kind: "stopped",
      action: { do: "accounts", label: "Conectar outra conta" },
    });
    expect(limit.lines[0]).toMatch(/volta sozinha às \d\d:\d\d/);
  });

  it("done: the result and the go-live PR, or that there is none on record", () => {
    const events: HubEvent[] = [
      {
        ts: at(3),
        type: "golive-end",
        status: "done",
        pr: { number: 42, url: "https://github.com/acme/store/pull/42" },
      },
    ];
    const s = homeState(input({ hub: hub({ phase: "done" }), run: run("done"), events }));
    expect(s).toMatchObject({
      kind: "done",
      title: "Acme está migrada.",
      action: { do: "pr", url: "https://github.com/acme/store/pull/42" },
    });
    expect(homeState(input({ run: run("done") })).action).toBeNull();
    expect(goLivePr([{ ts: at(1), type: "golive-end", pr: { number: "x" } }])).toBeNull();
  });

  it("an old plugin migration with no hub run: stopped since its last event, Retomar, never 'ready to start'", () => {
    const s = homeState(
      input({
        hub: hub({ phase: "fix", round: 3 }),
        run: run("idle"),
        contract: contract({ state: "confirmed" }),
      }),
    );
    expect(s.kind).toBe("stopped");
    expect(s.action).toEqual({ do: "resume", label: "Retomar" });
    expect(s.lines[0]).toContain("plugin");
    // A plugin session that conducts it right now reads as working, and says to pause it there.
    const live = homeState(
      input({
        hub: hub({ phase: "fix", setupDone: true, status: "running" }),
        run: run("idle", { plugin: "a plugin session in tmux" }),
      }),
    );
    expect(live.kind).toBe("working");
    expect(live.lines[0]).toContain("plugin");
  });

  it("the event log missing: the steps are unknown, never pending; nothing read at all is unknown", () => {
    const s = homeState(
      input({
        hub: hub({ phase: "discovery", setupDone: false }),
        run: run("running"),
        events: null,
      }),
    );
    expect(s.kind).toBe("setting-up");
    expect(s.steps?.length).toBe(SETUP_STEPS.length + 1);
    expect(s.steps?.every((x) => x.state === "unknown")).toBe(true);
    expect(says(s)).not.toMatch(NOTHING_NEEDS_YOU);

    const none = homeState(input({ hub: null, run: null, events: null }));
    expect(none).toMatchObject({ kind: "unknown", action: { do: "reload" } });
    // No run route (an MCP host, an older hub) and a log that says nothing: unknown, not "not started".
    const host = homeState(input({ run: null, events: null }));
    expect(host.kind).toBe("unknown");
    expect(host.lines[0]).toContain("não pôde ser lido");
  });

  it("still reading is its own state", () => {
    expect(homeState(input({ hub: undefined, run: undefined })).kind).toBe("loading");
  });

  it("says neither its phase nor that nothing needs the person before it has read them", () => {
    // The run answers first: its phase is not known yet.
    expect(homeState(input({ hub: undefined, run: run("running") })).kind).toBe("loading");
    const setup = homeState(input({ hub: hub({ phase: "porting" }), run: run("running"), questions: null }));
    expect(setup.kind).toBe("setting-up");
    expect(setup.lines.join(" ")).toContain("As perguntas ainda não foram lidas.");
    expect(setup.lines.join(" ")).not.toContain("Nada precisa de você");
  });

  it("only a running run with no open question says nothing needs the person", () => {
    const states = [
      input(),
      input({ contract: contract({ state: "confirmed" }) }),
      input({ run: run("paused"), hub: hub({ phase: "fix" }) }),
      input({ run: run("failed"), hub: hub({ phase: "fix" }) }),
      input({
        run: run("waiting"),
        hub: hub({ phase: "fix" }),
        contract: contract({ state: "confirmed" }),
      }),
      input({ run: run("limit") }),
      input({ run: run("done") }),
      input({ run: null, hub: null }),
      input({ run: null }),
      input({ run: run("running"), questions: [q("q1")] }),
    ].map(homeState);
    expect(states.length).toBe(10);
    for (const s of states) expect(says(s), s.kind).not.toMatch(NOTHING_NEEDS_YOU);
  });
});

describe("the setup steps mirror the run's step ends", () => {
  it("each end event and its success words are the router's", () => {
    expect(SETUP_STEPS.length).toBeGreaterThanOrEqual(6);
    for (const s of SETUP_STEPS) {
      const end = STEP_ENDS[s.id as keyof typeof STEP_ENDS];
      expect(end, s.id).toBeDefined();
      expect(s.end).toBe(end.event);
      expect([...s.done].sort()).toEqual([...end.done].sort());
    }
  });
});

describe("the contract and the route, in words", () => {
  it("names the route only when both sides are known, never a raw id", () => {
    expect(routeWords("vtex-io", "faststore-v4")).toBe("VTEX IO → FastStore v4");
    expect(routeWords(undefined, "tanstack-deco")).toBe("para deco TanStack");
    expect(routeWords("vtex-io", "brand-new-target")).toBeNull();
  });
  it("says on the card that the hub merges, and where: Começar is what confirms it", () => {
    const c = contract();
    const merge = { by: "hub", repo: "acme/store", base: "migration", migrationOnly: false };
    c.items.push({ item: "merge", value: merge, from: "intake" } as ContractRead["items"][number]);
    expect(contractSummary(c)).toContain("O hub mergeia sozinho em acme/store, branch migration.");
    expect(contractSummary(contract()).join(" ")).not.toContain("mergeia");
  });
  it("says values as words and leaves an object for the raw click", () => {
    expect(valueWords({ item: "hard-stops", value: ["deploy", "delete"], from: "default" })).toBe(
      "publicar, apagar algo",
    );
    expect(valueWords({ item: "max-usd", value: null, from: "unset" })).toBe("sem teto");
    expect(valueWords({ item: "max-usd", value: 80, from: "state" })).toBe("até US$ 80, a preço de tabela");
    expect(valueWords({ item: "pr-mode", value: false, from: "intake" })).toBe(
      "cada correção entra sozinha",
    );
    expect(valueWords({ item: "max-pr-files", value: null, from: "state" })).toBe("sem limite");
    expect(valueWords({ item: "done-when", value: { score: 90 }, from: "intake" })).toBeNull();
    expect(contractSummary(contract()).join(" ")).not.toMatch(/[a-z]+-[a-z]+:|\{|"/);
  });
});

describe("the table of pages", () => {
  const progress = (templates: InventoryProgress["templates"]): InventoryProgress => ({
    measured: true,
    inventory: null,
    store: {
      pct: 50,
      weighting: "each template once",
      templates: templates.length,
      measuredTemplates: templates.length,
    },
    templates,
    uncovered: [],
    stale: [],
  });
  const t = (
    id: string,
    kind: string,
    o: Partial<InventoryProgress["templates"][number]> = {},
  ) => ({
    id,
    kind,
    sections: 4,
    migrated: 2,
    pending: 2,
    leftOut: [],
    unplanned: [],
    pct: 50,
    score: null,
    covered: true,
    ...o,
  });

  it("one row per page kind: mean %, lowest score, what is next", () => {
    const rows = pageRows({
      inventory: { kinds: { pdp: { routes: 1200 }, home: { routes: 1 } } },
      progress: progress([
        t("pdp-a", "pdp", { pct: 100, pending: 0, score: { value: 92, page: "/p", runId: "r" } }),
        t("pdp-b", "pdp", { pct: 50, score: { value: 80, page: "/q", runId: "r" } }),
        t("home-a", "home", { pct: 100, pending: 0, score: { value: 100, page: "/", runId: "r" } }),
      ]),
    });
    expect(rows?.length).toBe(2);
    expect(rows?.[0]).toEqual({
      kind: "home",
      label: "Página inicial",
      routes: 1,
      pct: 100,
      score: 100,
      next: "pronta",
      notCovered: [],
    });
    expect(rows?.[1]).toEqual({
      kind: "pdp",
      label: "Produto",
      routes: 1200,
      pct: 75,
      score: 80,
      next: "migrar 2 seções",
      notCovered: [],
    });
  });
  it("ready is the server's word, group by group: a visual 96 is, a higher average short of a group is not", () => {
    const row = (...scores: Array<{ value: number; said: string; atTarget: boolean }>) =>
      pageRows({
        inventory: { kinds: {} },
        progress: progress(
          scores.map((s, i) => t(`p${i}`, "pdp", { pending: 0, score: { ...s, page: "/p", runId: "r" } })),
        ),
      })?.[0];
    const ok = { value: 98, said: "Visual 96", atTarget: true };
    const short = { value: 99, said: "SEO 98 de 100", atTarget: false };
    expect(row(ok)).toMatchObject({ score: 98, said: "Visual 96", next: "pronta" });
    expect(row(ok, short)).toMatchObject({ score: 99, said: "SEO 98 de 100", next: "corrigir as diferenças" });
  });
  it("a score that leaves a section out says which, once per kind, with its app (#1067)", () => {
    const off = [
      { section: "footer#main", app: "acme.footer@1.x", why: "the new site has its own" },
    ];
    const rows = pageRows({
      inventory: { kinds: { pdp: { routes: 10 } } },
      progress: progress([
        t("pdp-a", "pdp", { score: { value: 95, page: "/p", runId: "r" }, notCovered: off }),
        t("pdp-b", "pdp", { score: { value: 90, page: "/q", runId: "r" }, notCovered: off }),
      ]),
    });
    expect(rows?.length).toBe(1);
    expect(rows?.[0]?.notCovered).toEqual(["footer#main (app acme.footer@1.x)"]);
  });
  it("no inventory, or one with no template, draws no table", () => {
    expect(pageRows(null)).toBeNull();
    expect(pageRows({ inventory: null, progress: progress([]) })).toBeNull();
    expect(pageRows({ inventory: { kinds: {} }, progress: progress([]) })).toBeNull();
  });
  it("a template the plan does not cover asks for the plan first; no score is not measured, never 0", () => {
    const rows = pageRows({
      inventory: { kinds: {} },
      progress: progress([t("plp-a", "plp", { covered: false, pct: null })]),
    });
    expect(rows?.[0]).toMatchObject({
      pct: null,
      score: null,
      routes: null,
      next: "entrar no plano",
    });
  });
});

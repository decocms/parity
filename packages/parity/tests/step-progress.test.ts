import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETUP_STEPS, setupSteps } from "../../cockpit/src/lib/home.ts";
import type { HubEvent } from "../../cockpit/src/lib/hub.ts";
import {
  type StepsProgress,
  pausedAsWaiting,
  stepFailed,
  stepLeft,
  stepLine,
  stepPaused,
  stepRetry,
} from "../../cockpit/src/lib/step-line.ts";
import { parityProcess } from "../src/hub/page-loop.ts";
import { crawlInventory } from "../src/migrate/inventory-crawl.ts";
import { startHub } from "../src/server/hub.ts";
import {
  PROGRESS_ENV,
  inStep,
  liveProgress,
  progressFile,
  progressTo,
  stepProgress,
} from "../src/step-progress.ts";
import { makeTmpDir } from "./helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  tmp.cleanup();
});
const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
/** A pid that was alive and is not. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("the progress file", () => {
  it("says another kind of work at once: what follows may hold the thread for minutes", () => {
    const f = join(tmp.path, "p.json");
    const w = progressTo(f);
    w.say({ what: "capture", done: 1, total: 2 });
    w.say({ what: "capture", done: 2, total: 2 });
    expect(read(f)).toMatchObject({ what: "capture", done: 1 }); // the same work is still written once a second
    w.say({ what: "checks" });
    expect(read(f).what).toBe("checks");
    w.clear();
  });

  it("is written at once, then at most once a second, and the last one said is not lost", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const file = progressFile(tmp.path, "plan");
    const w = progressTo(file);
    for (let done = 1; done <= 9; done++) w.say({ what: "page", done, total: 9 });
    expect(read(file).done).toBe(1);
    vi.advanceTimersByTime(900);
    expect(read(file).done).toBe(1);
    vi.advanceTimersByTime(200);
    expect(read(file).done).toBe(9);
    // Cleared with a write pending: it does not come back.
    w.say({ what: "checks" });
    w.clear();
    vi.advanceTimersByTime(5_000);
    expect(existsSync(file)).toBe(false);
  });

  it("says where the current count began, and begins again on a new count", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const file = progressTo(progressFile(tmp.path, "golden"), 0);
    file.say({ what: "flow", label: "home" });
    expect(read(file.file).since).toBeUndefined();
    vi.advanceTimersByTime(5 * 60_000); // the flows: minutes that are not the pages' pace
    file.say({ what: "capture", done: 0, total: 40 });
    const began = read(file.file).since;
    vi.advanceTimersByTime(60_000);
    file.say({ what: "capture", done: 4, total: 40 });
    expect(read(file.file)).toMatchObject({ done: 4, since: began, from: 0 });
    vi.advanceTimersByTime(60_000);
    file.say({ what: "capture", done: 0, total: 12 }); // the next pass
    expect(read(file.file)).toMatchObject({ from: 0 });
    expect(read(file.file).since).not.toBe(began);
  });

  it("does nothing outside a step, and never throws where it cannot write", async () => {
    vi.stubEnv(PROGRESS_ENV, "");
    stepProgress({ what: "checks" });
    expect(liveProgress(tmp.path)).toEqual({});
    writeFileSync(join(tmp.path, "a-file"), "");
    const w = progressTo(join(tmp.path, "a-file", "plan.json"));
    expect(() => w.say({ what: "checks" })).not.toThrow();
    expect(() => w.clear()).not.toThrow();
    // `.parity/step-progress` is a file: the step still gives its answer.
    writeFileSync(join(tmp.path, "step-progress"), "");
    const ran = await inStep(tmp.path, "plan", async () => {
      stepProgress({ what: "checks" });
      return "planned";
    });
    expect(ran).toBe("planned");
  });

  it("lives as long as its step, each beside the others, a throw included", async () => {
    let open = () => {};
    const held = new Promise<void>((done) => {
      open = done;
    });
    const plan = inStep(tmp.path, "plan", async () => {
      stepProgress({ what: "page", label: "/a", done: 3, total: 24 });
      await held;
      throw new Error("no");
    });
    const inventory = inStep(tmp.path, "inventory", async () => {
      stepProgress({ what: "sitemap" });
      await held;
    });
    expect(liveProgress(tmp.path)).toMatchObject({
      plan: { what: "page", label: "/a", done: 3, total: 24 },
      inventory: { what: "sitemap" },
    });
    open();
    await expect(plan).rejects.toThrow("no");
    await inventory;
    expect(liveProgress(tmp.path)).toEqual({});
  });

  it("the inventory says each sitemap and page it reads, counted only once the pages to read are known", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const said: unknown[] = [];
    const pages = ["/a", "/b"].map((p) => `<url><loc>https://example.com${p}</loc></url>`).join("");
    await inStep(tmp.path, "inventory", () =>
      crawlInventory(
        { prod: "https://example.com", bounds: { concurrency: 1, delayMs: 0 } },
        {
          sleep: async () => {},
          fetch: async (u) => {
            const now = liveProgress(tmp.path).inventory;
            if (now) said.push([now.what, now.label, now.done, now.total]);
            vi.advanceTimersByTime(1_500);
            return u.endsWith("/sitemap.xml")
              ? new Response(`<urlset>${pages}</urlset>`)
              : new Response("no", { status: 404 });
          },
        },
      ),
    );
    expect(said).toContainEqual(["sitemap", "/sitemap.xml", undefined, undefined]);
    expect(said).toContainEqual(["page", "/", undefined, undefined]);
    expect(said).toContainEqual(["page", "/b", 3, 3]);
  });

  it("is handed to the command a step starts, and to no command outside one", async () => {
    const script = join(tmp.path, "says.mjs");
    writeFileSync(script, `console.log(process.env.${PROGRESS_ENV} ?? "none")`);
    const argv = process.argv[1] as string;
    // One a parent left in the hub's own environment is not a step's.
    vi.stubEnv(PROGRESS_ENV, "/left/behind.json");
    process.argv[1] = script;
    try {
      const run = () => parityProcess(tmp.path)([], new AbortController().signal);
      expect((await inStep(tmp.path, "plan", run)).out.trim()).toBe(progressFile(tmp.path, "plan"));
      expect((await run()).out.trim()).toBe("none");
    } finally {
      process.argv[1] = argv;
    }
  });
});

describe("what the hub reads of it", () => {
  const put = (step: string, rec: unknown) => {
    const f = progressFile(tmp.path, step);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, typeof rec === "string" ? rec : JSON.stringify(rec));
  };
  const at = "2026-12-31T12:00:00.000Z";
  const pid = process.pid;

  it("drops a dead process's file and a broken one, and keeps a live one", () => {
    put("plan", { what: "page", pid: deadPid(), at });
    put("golden", "{");
    put("template", { what: "constructor", pid, at });
    put("inventory", { what: "page", pid, at });
    expect(liveProgress(tmp.path)).toEqual({ inventory: { what: "page", at } });
  });

  it("says no count without a known total, and cleans a third party's text", () => {
    put("plan", { what: "page", done: 3, pid, at });
    put("golden", { what: "capture", done: 13, total: 12, pid, at });
    put("inventory", { what: "page", label: `/a\u202e\n<b>${"x".repeat(900)}`, pid, at });
    const live = liveProgress(tmp.path);
    expect(live.plan).toEqual({ what: "page", at });
    expect(live.golden).toEqual({ what: "capture", at });
    expect(live.inventory?.label).toMatch(/^\/a <b>x+$/);
    expect(live.inventory?.label).toHaveLength(160);
  });

  it("is served to the first screen", async () => {
    writeFileSync(join(tmp.path, "migration.json"), "{}");
    put("plan", { what: "page", label: "/a", done: 1, total: 2, pid, at });
    const hub = await startHub({ port: 0, uiDir: "", migrations: [{ id: "acme", dir: tmp.path }] });
    try {
      const r = await fetch(`${hub.url}/api/step-progress`);
      expect(await r.json()).toEqual({
        plan: { what: "page", label: "/a", done: 1, total: 2, at },
      });
    } finally {
      await hub.close();
    }
  });
});

describe("a setup step's second line", () => {
  const ts = (min: number) =>
    new Date(Date.parse("2026-12-31T12:00:00Z") + min * 60_000).toISOString();
  const lines = (events: HubEvent[], progress: StepsProgress | null = null, running = true) => {
    const steps = setupSteps(events, running);
    expect(steps.length).toBe(SETUP_STEPS.length + 1);
    return Object.fromEntries(steps.map((s) => [s.id, stepLine(s, events, progress)]));
  };
  const start = (step: string, min = 0): HubEvent => ({
    ts: ts(min),
    type: "run-step-start",
    step,
  });

  it("running: what it does now, with the count only when it is known", () => {
    const now = { at: ts(1) };
    expect(
      lines([start("plan"), start("inventory"), start("template"), start("golden")], {
        plan: { what: "page", label: "/smartphones", done: 3, total: 24, ...now },
        inventory: { what: "sitemap", ...now },
        template: { what: "command", label: "gh repo clone", ...now },
      }),
    ).toMatchObject({
      plan: "página 3 de 24 · /smartphones",
      inventory: "lendo o mapa do site",
      template: "rodando · gh repo clone",
      // Runs and said nothing: its state alone.
      golden: null,
      "target-repo": null,
    });
  });

  it("a file an earlier try left, or of a step that ended or stopped, is not what it does now", () => {
    const left: StepsProgress = { plan: { what: "page", label: "/old", at: ts(1) } };
    expect(lines([start("plan", 2)], left).plan).toBeNull();
    expect(lines([start("plan")], left, false).plan).toBeNull();
    const failed = { ts: ts(3), type: "plan-end", status: "failed", reason: "no" };
    expect(lines([start("plan"), failed], left).plan).toBeNull();
    const ended = {
      ts: ts(3),
      type: "plan-end",
      status: "planned",
      pages: { inScope: 24, total: 30 },
    };
    expect(lines([start("plan"), ended], left).plan).toBe("24 páginas no plano");
  });

  it("done: what its end event says it found", () => {
    const end = (type: string, rest: object): HubEvent => ({ ts: ts(1), type, ...rest });
    const inv = { routes: 733, templates: 42, sections: 140 };
    expect(
      lines([
        end("inventory-end", { status: "complete", ...inv }),
        end("target-repo-end", { status: "ready", repo: "acme/store-a" }),
        end("plan-end", { status: "planned", pages: { inScope: 1, total: 1 } }),
        end("golden-end", { status: "recorded", pages: 22, missing: ["/a", "/b"] }),
        end("template-end", { status: "adopted", reason: "x" }),
        end("workflows-end", { status: "done", removed: [] }),
      ]),
    ).toMatchObject({
      inventory: "733 rotas, 42 modelos de página, 140 seções",
      "target-repo": "acme/store-a",
      plan: "1 página no plano",
      golden: "22 páginas gravadas, 2 ficaram de fora",
      template: "o repositório já tinha código",
      workflows: null,
    });
    expect(lines([end("inventory-end", { status: "partial", ...inv })]).inventory).toContain(
      "leitura parcial",
    );
  });

  it("running: an estimate from its own pace, and none before there is enough to judge", () => {
    const now = Date.parse(ts(10));
    const count = (done: number, sinceMin: number, atMin = 10) => ({
      golden: {
        what: "capture" as const,
        done,
        total: 40,
        since: ts(sinceMin),
        from: 0,
        at: ts(atMin),
      },
    });
    const left = (p: StepsProgress, at = now) => {
      const s = setupSteps([start("golden")], true).find((x) => x.id === "golden");
      if (!s) throw new Error("golden is a setup step");
      return stepLeft(s, p, at);
    };
    // 10 pages in 5 minutes: 30 left at 2 a minute.
    expect(left(count(10, 5))).toBe("faltam cerca de 15 min");
    // Two pages, or ten in seconds: not enough to judge.
    expect(left(count(2, 5))).toBeNull();
    expect(left(count(10, 9.99))).toBeNull();
    // Written with no count start (an older hub): no estimate, never a guess.
    expect(left({ golden: { what: "capture", done: 10, total: 40, at: ts(10) } })).toBeNull();
    // Behind its own pace since the last write: no estimate rather than "0 min".
    expect(left(count(10, 5), now + 60 * 60_000)).toBeNull();
    // A step that is not running, or a file an earlier try left: nothing.
    const done = setupSteps(
      [start("golden"), { ts: ts(11), type: "golden-end", status: "recorded" }],
      true,
    )[4];
    expect(done?.state).toBe("done");
    expect(stepLeft(done as never, count(10, 5), now)).toBeNull();
    expect(left(count(10, -10, -1))).toBeNull();
  });

  it("a step that failed says whether it will be tried again or waits for an answer", () => {
    const ev: HubEvent[] = [
      start("golden", 0),
      {
        ts: ts(9),
        type: "golden-end",
        status: "failed",
        reason: "parity run left no recording (exit null): node::Start",
      },
    ];
    const golden = setupSteps(ev, false).find((x) => x.id === "golden");
    expect(golden?.state).toBe("failed");
    expect(stepFailed(golden as never, ev)).toBe("o processo do parity caiu; vai tentar de novo");
    // The second failure parks `run: golden`: the run asks instead of trying again.
    const asked = [{ id: "q-run-1", status: "open", blocks: "run: golden" }];
    expect(stepFailed(golden as never, ev, asked)).toBe(
      "o processo do parity caiu; espera a sua resposta",
    );
    // A reason nobody has words for is not guessed at; an answered question is not a wait.
    const plain: HubEvent[] = [
      start("golden", 0),
      { ts: ts(9), type: "golden-end", status: "failed", reason: "acme" },
    ];
    const p = setupSteps(plain, false).find((x) => x.id === "golden");
    expect(stepFailed(p as never, plain, [{ ...asked[0], status: "answered" } as never])).toBe(
      "falhou; vai tentar de novo",
    );
    // A step that did not fail has no such note.
    const ok: HubEvent[] = [
      start("golden", 0),
      { ts: ts(9), type: "golden-end", status: "recorded", pages: 3 },
    ];
    expect(
      stepFailed(setupSteps(ok, false).find((x) => x.id === "golden") as never, ok),
    ).toBeNull();
  });

  it("a step that failed and ran again says so, with why and the time of both tries", () => {
    const ev: HubEvent[] = [
      { ...start("plan", 0), attempt: 1 },
      {
        ts: ts(30),
        type: "plan-end",
        status: "failed",
        reason: "parity capture did not run to an end: it took too long",
      },
      { ...start("plan", 30), attempt: 2 },
      { ts: ts(38), type: "plan-end", status: "planned", pages: { inScope: 42 } },
    ];
    const plan = setupSteps(ev, true).find((x) => x.id === "plan");
    expect(plan?.state).toBe("done");
    expect(stepRetry(plan as never, ev)).toBe(
      "2ª tentativa; a 1ª parou após 30 min porque passou do tempo · 38 min no total",
    );
    // Still running its second try: the total runs to now.
    const running = ev.slice(0, 3);
    const r = setupSteps(running, true).find((x) => x.id === "plan");
    expect(stepRetry(r as never, running, Date.parse(ts(40)))).toBe(
      "2ª tentativa; a 1ª parou após 30 min porque passou do tempo · 40 min no total",
    );
    // A first try, and a step that writes its own start beside the loop's, are one try: nothing to say.
    const inv: HubEvent[] = [
      start("inventory"),
      { ts: ts(0), type: "inventory-start" },
      { ts: ts(2), type: "inventory-end", status: "complete" },
    ];
    expect(stepRetry(setupSteps(inv, true)[0] as never, inv)).toBeNull();
    expect(stepRetry(plan as never, ev.slice(0, 2))).toBeNull();
  });

  it("a try a pause ended is said as paused, never as parity crashing, and its step waits to be resumed", () => {
    // One real failure, then a person paused the run 10 minutes into the second try: its end said "exit null".
    const ev: HubEvent[] = [
      { ...start("golden", 0), attempt: 1 },
      { ts: ts(12), type: "golden-end", status: "failed", reason: "heap out of memory" },
      { ...start("golden", 20), attempt: 2 },
      {
        ts: ts(30),
        type: "golden-end",
        status: "failed",
        reason: "parity run left no recording (exit null)",
      },
      { ts: ts(30), type: "run-step-paused", step: "golden", attempt: 2 },
    ];
    // What the bundle's own state reads of the raw log: a failure.
    expect(setupSteps(ev, false).find((x) => x.id === "golden")?.state).toBe("failed");
    const seen = pausedAsWaiting(ev);
    const paused = setupSteps(seen, false).find((x) => x.id === "golden");
    expect(paused).toMatchObject({ state: "waiting", endedAt: ts(30) });
    expect(stepPaused(paused as never, ev)).toBe(
      "pausada após 10 min; recomeça quando a migração for retomada",
    );
    expect(stepFailed(paused as never, ev)).toBeNull();
    // Resumed: the try before is said as paused, not as "o processo do parity caiu".
    const resumed = [...ev, { ...start("golden", 40), attempt: 3 }];
    const r = setupSteps(pausedAsWaiting(resumed), true).find((x) => x.id === "golden");
    expect(r?.state).toBe("running");
    expect(stepPaused(r as never, resumed)).toBeNull();
    expect(stepRetry(r as never, resumed, Date.parse(ts(45)))).toBe(
      "3ª tentativa; a 2ª foi pausada após 10 min · 27 min no total",
    );
    // With no marker, the same end is a failure, as it was.
    const raw = ev.slice(0, 4);
    expect(pausedAsWaiting(raw)).toBe(raw);
    const failed = setupSteps(pausedAsWaiting(raw), false).find((x) => x.id === "golden");
    expect(failed?.state).toBe("failed");
    expect(stepPaused(failed as never, raw)).toBeNull();
  });

  it("the total is the time the tries worked: the waits for an answer between them are not counted", () => {
    // Three tries of a recording, each failing after about 18 min, with the run waiting on an answer in between.
    const ev: HubEvent[] = [
      { ...start("golden", 0), attempt: 1 },
      { ts: ts(18), type: "golden-end", status: "failed", reason: "heap out of memory" },
      { ts: ts(19), type: "question-parked", id: "q-run-1" },
      { ...start("golden", 70), attempt: 1 },
      { ts: ts(88), type: "golden-end", status: "failed", reason: "heap out of memory" },
      { ...start("golden", 145), attempt: 2 },
      { ts: ts(164), type: "golden-end", status: "recorded", pages: 42 },
    ];
    const g = setupSteps(ev, true).find((x) => x.id === "golden");
    expect(g?.state).toBe("done");
    expect(stepRetry(g as never, ev)).toBe(
      "3ª tentativa; a 2ª parou após 18 min porque o parity ficou sem memória · 55 min no total",
    );
    // A try with no end on record (its process died) ends at the last thing it wrote, not at the next try.
    const died: HubEvent[] = [
      start("golden", 0),
      { ts: ts(10), type: "state-set", key: "golden" },
      start("golden", 60),
      { ts: ts(65), type: "golden-end", status: "recorded", pages: 1 },
    ];
    const d = setupSteps(died, true).find((x) => x.id === "golden");
    expect(stepRetry(d as never, died)).toBe(
      "2ª tentativa; a 1ª parou após 10 min porque foi interrompida · 15 min no total",
    );
  });

  it("the recording of the store says which of its parts it is in, and counts photos, not pages", () => {
    const at = { at: ts(1) };
    const golden = (p: StepsProgress["golden"]) =>
      lines([start("golden")], { golden: p as NonNullable<StepsProgress["golden"]> }).golden;
    expect(golden({ what: "ab-test", label: "/", ...at })).toBe(
      "parte 1 de 5 · vendo se há teste A/B · /",
    );
    expect(golden({ what: "flow", label: "listing (desktop)", ...at })).toBe(
      "parte 2 de 5 · navegando na loja · listing (desktop)",
    );
    expect(golden({ what: "capture", label: "/acme", done: 12, total: 42, ...at })).toBe(
      "parte 3 de 5 · fotografando as páginas: 12 de 42 fotos · /acme",
    );
    expect(golden({ what: "checks", ...at })).toBe("parte 4 de 5 · conferindo as fotos");
    expect(golden({ what: "checks", done: 12, total: 57, ...at })).toBe(
      "parte 4 de 5 · conferindo as fotos: 12 de 57 verificações",
    );
    expect(golden({ what: "varies", ...at })).toBe(
      "parte 5 de 5 · vendo o que muda sozinho na loja",
    );
    // Another step's capture keeps its own words: the parts are the recording's.
    expect(
      lines([start("plan")], { plan: { what: "capture", done: 3, total: 9, ...at } }).plan,
    ).toBe("captura 3 de 9");
  });

  it("an end with no numbers says nothing, never zero", () => {
    const end = (type: string, status: string): HubEvent => ({ ts: ts(1), type, status });
    const said = lines([
      end("inventory-end", "complete"),
      end("plan-end", "planned"),
      end("golden-end", "recorded"),
      end("target-repo-end", "ready"),
    ]);
    expect([said.inventory, said.plan, said.golden, said["target-repo"]]).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
});

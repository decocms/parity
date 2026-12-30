import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_E2E_FLOWS } from "../../src/commands/e2e.ts";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import { PROFILES, QA_PROFILE_IDS } from "../../src/qa/profiles.ts";
import { standaloneContext } from "../../src/qa/mode.ts";
import {
  E2E_DEFAULT_FLOWS,
  type QaRunners,
  e2eFlowsFor,
  flowsFor,
  parseScope,
  planQaRun,
  qaRunCommand,
} from "../../src/qa/run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * Fixtures: `tests/fixtures/qa/*.report.json` are report.json files written by the REAL commands
 * (`parity run`, `parity sweep`, `parity e2e`) against local servers, with only the hosts renamed to
 * `prod.example` / `cand.example`. The fake runners below write them where the real ones would, so
 * readiness reads exactly the shape it reads in production (an earlier set of hand-built reports
 * hid, more than once, that readiness expected a field a real report does not have).
 */
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(__dirname, "../fixtures/qa", name), "utf8"));
const PAIRED = () => fixture("paired-run.report.json");
const SWEEP = () => fixture("sweep.report.json");
const E2E = () => fixture("e2e.report.json");

describe("qa fixtures are the real report shapes", () => {
  it("a paired run carries prodUrl+candUrl, a verdict and issues; a sweep carries url, allIssues and no verdict", () => {
    const p = PAIRED();
    expect(p).toMatchObject({ prodUrl: "https://prod.example", candUrl: "https://cand.example" });
    expect(p.verdict).toBeTruthy();
    expect(Array.isArray(p.issues)).toBe(true);
    const s = SWEEP();
    expect(s).toMatchObject({ mode: "sweep", url: "https://cand.example" });
    expect(Array.isArray(s.allIssues)).toBe(true);
    expect(s.verdict).toBeUndefined();
    expect(E2E()).toMatchObject({ mode: "e2e", url: "https://cand.example" });
  });
});

const qaJson = (over: Record<string, unknown> = {}) => ({
  version: 1,
  profile: "fresh-to-tanstack",
  prodUrl: "https://prod.example",
  candUrl: "https://cand.example",
  site: { kind: "content", evidence: "stated by the owner (--site)" },
  pages: ["/"],
  target: 90,
  createdAt: "2026-12-01T00:00:00Z",
  ...over,
});

describe("parity qa run", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let output: string;
  const NOW = new Date("2026-12-29T00:00:00Z");

  const write = (over: Record<string, unknown> = {}) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "qa.json"), JSON.stringify(qaJson(over)));
  };
  /** Put a report where `parity run|e2e|sweep` would: `<output>/runs/<id>/report.json`. */
  const land = (id: string, report: Record<string, unknown>) => {
    mkdirSync(join(output, "runs", id), { recursive: true });
    writeFileSync(join(output, "runs", id, "report.json"), JSON.stringify(report));
  };
  /** Runners that record what they were asked and write the real-shaped reports. */
  const fake = (
    o: {
      run?: Record<string, unknown> | null;
      e2e?: Record<string, unknown> | null;
      sweep?: Record<string, unknown> | null;
    } = {},
  ) => {
    const calls: Array<{ step: string; opts: Record<string, unknown> }> = [];
    const runners: QaRunners = {
      run: vi.fn(async (opts) => {
        calls.push({ step: "run", opts: opts as never });
        if (o.run !== null) land("2026-12-28T14-53-10-714Z", o.run ?? PAIRED());
        return 0;
      }),
      e2e: vi.fn(async (opts) => {
        calls.push({ step: "e2e", opts: opts as never });
        if (o.e2e !== null) land("2026-12-28T14-55-00-000Z", o.e2e ?? E2E());
        return 0;
      }),
      sweep: vi.fn(async (opts) => {
        calls.push({ step: "sweep", opts: opts as never });
        if (o.sweep !== null) land("2026-12-28T14-42-40-157Z", o.sweep ?? SWEEP());
        return 0;
      }),
    };
    return { runners, calls };
  };
  const go = (opts: Record<string, unknown>, runners: QaRunners) =>
    qaRunCommand({ dir, output, json: true, now: NOW, ...opts }, runners);
  const readSnapshot = () => JSON.parse(readFileSync(join(dir, "readiness.json"), "utf8"));
  let out: string[];

  beforeEach(() => {
    tmp = makeTmpDir("qa-run-");
    dir = join(tmp.path, ".parity");
    output = join(dir, "parity-output");
    out = [];
    vi.spyOn(console, "log").mockImplementation((s: unknown) => void out.push(String(s)));
    vi.spyOn(console, "error").mockImplementation((s: unknown) => void out.push(String(s)));
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  describe("what it asks the runners for", () => {
    it("fresh-to-tanstack: `run` of prod x cand over qa.json's pages, then a sweep of the CANDIDATE that files nothing", async () => {
      write({ site: { kind: "commerce", evidence: "x" }, pages: ["/", "/p/x"] });
      const { runners, calls } = fake();
      await go({}, runners);
      expect(calls.map((c) => c.step)).toEqual(["run", "sweep"]);
      expect(calls[0]!.opts).toMatchObject({
        prod: "https://prod.example",
        cand: "https://cand.example",
        flows: "purchase-journey,login",
        pages: "/,/p/x",
        output,
        interactive: false,
      });
      expect(calls[1]!.opts).toMatchObject({ url: "https://cand.example", output });
      // Filing cards is `parity sweep file`, a person's call: `qa run` never sets these.
      expect(calls[1]!.opts).not.toHaveProperty("board");
      expect(calls[1]!.opts).not.toHaveProperty("yes");
    });

    it("platform-change drops the visual module; new-site runs e2e on the candidate only, with no prod anywhere", async () => {
      write({ profile: "platform-change", site: { kind: "commerce", evidence: "x" } });
      const a = fake();
      await go({}, a.runners);
      expect(a.calls[0]!.opts.only).toBe("e2e,seo,vitals,cache,console,html,network");
      expect(a.calls[0]!.opts.only as string).not.toContain("visual");

      tmp.cleanup();
      tmp = makeTmpDir("qa-run-");
      dir = join(tmp.path, ".parity");
      output = join(dir, "parity-output");
      write({ profile: "new-site", prodUrl: undefined, site: { kind: "commerce", evidence: "x" } });
      const b = fake();
      await go({}, b.runners);
      expect(b.calls.map((c) => c.step)).toEqual(["e2e", "sweep"]);
      expect(b.calls[0]!.opts).toMatchObject({ url: "https://cand.example", output });
      expect(b.calls[0]!.opts).not.toHaveProperty("prod");
      expect((b.calls[0]!.opts.flows as string).split(",")).toEqual([
        ...E2E_DEFAULT_FLOWS,
        "login",
      ]);
    });

    it("cms-upgrade runs only the profile's flows and records the sweep as skipped, with the reason", async () => {
      write({ profile: "cms-upgrade" });
      const { runners, calls } = fake();
      await go({}, runners);
      expect(calls.map((c) => c.step)).toEqual(["run"]);
      expect(calls[0]!.opts.flows).toBe("homepage,plp,pdp");
      expect(readSnapshot().qaRun.steps).toContainEqual({
        name: "sweep",
        skipped: "profile cms-upgrade has no sweep",
      });
    });

    it("--no-sweep skips only the sweep; a content site is not asked for a cart", async () => {
      write();
      const { runners, calls } = fake();
      await go({ sweep: false }, runners);
      expect(calls.map((c) => c.step)).toEqual(["run"]);
      expect(calls[0]!.opts.flows).toBe("homepage");
    });

    it("says what a profile asks for that the command cannot express, instead of dropping it silently", () => {
      write({ profile: "new-site", prodUrl: undefined });
      const ctx = standaloneContext(dir);
      expect(ctx?.state).toBe("ok");
      if (ctx?.state !== "ok") return;
      const plan = planQaRun(ctx.ctx, { output });
      expect(plan.notApplied.join(" ")).toMatch(/e2e.*no module selection/);
      expect(plan.notApplied.join(" ")).toContain("datalayer-diff");
    });

    it("a capability that is off is said in the plan, and the sweep it turns off is skipped with the reason", async () => {
      write({ site: { kind: "commerce", evidence: "x" } });
      const off = (id: string) =>
        writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ enabled: { [id]: false }, reasons: { [id]: "r" } }));
      off("login");
      const a = fake();
      await go({}, a.runners);
      expect(a.calls.map((c) => c.step)).toEqual(["run", "sweep"]);
      expect(a.calls[0]!.opts.derived).toBe(true);
      out.length = 0;
      await go({ dryRun: true }, a.runners);
      expect(JSON.parse(out[0]!).notApplied).toContain("flow login: capability login is off (r)");

      off("browser-sweep");
      rmSync(output, { recursive: true });
      const b = fake();
      await go({}, b.runners);
      expect(b.calls.map((c) => c.step)).toEqual(["run"]);
      expect(readSnapshot().qaRun.steps).toContainEqual({ name: "sweep", skipped: "capability browser-sweep is off (r)" });
      expect(readSnapshot().qaRun.state).toBe("done");
    });

    it("every profile plans without throwing, and what each plan runs is a floor, not an empty list", () => {
      expect(PROFILES.length).toBeGreaterThanOrEqual(5);
      for (const p of PROFILES) {
        const raw = qaJson({
          profile: p.id,
          ...(p.needsProd ? {} : { prodUrl: undefined }),
          site: { kind: "commerce", evidence: "x" },
        });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "qa.json"), JSON.stringify(raw));
        const s = standaloneContext(dir);
        if (s?.state !== "ok") throw new Error(`${p.id}: ${JSON.stringify(s)}`);
        const plan = planQaRun(s.ctx, { output });
        const runStep = plan.steps.find((x) => x.name === (p.run.base === "run" ? "run" : "e2e"));
        expect(runStep && !("skipped" in runStep), p.id).toBe(true);
        expect(flowsFor(s.ctx.qa, p).length, p.id).toBeGreaterThan(0);
        expect(e2eFlowsFor(s.ctx.qa, p).length, p.id).toBeGreaterThan(0);
      }
    });

    it("keeps its e2e flow list equal to the command's own default", () => {
      expect([...E2E_DEFAULT_FLOWS]).toEqual([...DEFAULT_E2E_FLOWS]);
    });
  });

  describe("--scope accepts site paths and nothing else", () => {
    it.each(["/", "/a", "/a,/b/c", "/p/some-product-123", "/a%20b", "/a/", " / , /x "])(
      "accepts %j",
      (s) => {
        expect(parseScope(s).error).toBeUndefined();
        expect(parseScope(s).paths?.length).toBeGreaterThan(0);
      },
    );

    it.each([
      ["", /empty/],
      ["   ", /empty/],
      ["https://cand.example/a", /not a path/],
      ["cand.example/a", /not a path/],
      ["//cand.example/a", /\/\/ \(a host/],
      ["a", /not a path/],
      ["scope.json", /not a path/],
      ["./routes.json", /not a path/],
      ["/a?x=1", /characters a path does not/],
      ["/a#top", /characters a path does not/],
      ["/a->/b", /characters a path does not/],
      ["/a b", /characters a path does not/],
      ["/a/*", /characters a path does not/],
      ["/a/**", /characters a path does not/],
      ["/a;rm -rf /", /characters a path does not/],
      ["/a$(id)", /characters a path does not/],
      ["/../etc/passwd", /segment/],
      ["/a/./b", /segment/],
      ["/a,,/b", /empty entry/],
      ["/a,https://x.example", /not a path/],
      ["/a\n/b", /characters a path does not/],
    ])("rejects %j", (s, why) => {
      const r = parseScope(s);
      expect(r.paths).toBeUndefined();
      expect(r.error).toMatch(why);
    });

    it("an undefined scope is no scope; a valid one is normalised like qa.json pages", () => {
      expect(parseScope(undefined)).toEqual({});
      expect(parseScope("/a/,/a,/b").paths).toEqual(["/a", "/b"]);
    });

    it("a rejected scope runs nothing and writes nothing (exit 2)", async () => {
      write();
      const { runners, calls } = fake();
      expect(await go({ scope: "https://cand.example/" }, runners)).toBe(2);
      expect(calls).toEqual([]);
      expect(readdirSync(dir)).toEqual(["qa.json"]);
    });

    it("a valid scope narrows `run` to those pages and skips the sweep (which crawls everything)", async () => {
      write({ pages: ["/", "/a", "/b"] });
      const { runners, calls } = fake();
      await go({ scope: "/a" }, runners);
      expect(calls.map((c) => c.step)).toEqual(["run"]);
      expect(calls[0]!.opts.pages).toBe("/a");
      const steps = readSnapshot().qaRun.steps;
      expect(steps.find((s: { name: string }) => s.name === "sweep").skipped).toMatch(/--scope/);
      expect(readSnapshot().qaRun.scope).toEqual(["/a"]);
    });

    describe("a milestone id from qa.json", () => {
      const milestone = (over: Record<string, unknown> = {}) => ({
        id: "cart",
        name: "Carrinho",
        pages: ["/a", "/b"],
        flows: ["purchase-journey"],
        ...over,
      });

      it("narrows `run` to the pages it resolves to and judges readiness scoped to it", async () => {
        write({ pages: ["/", "/a", "/b"], milestones: [milestone()] });
        const { runners, calls } = fake();
        await go({ scope: "cart" }, runners);
        expect(calls.map((c) => c.step)).toEqual(["run"]);
        expect(calls[0]!.opts.pages).toBe("/a,/b");
        const snap = readSnapshot();
        expect(snap.qaRun.scope).toEqual(["/a", "/b"]);
        expect(snap.qaRun.milestone).toEqual({ id: "cart", pages: ["/a", "/b"], flows: ["purchase-journey"], missing: [] });
        // the reading is the milestone's, as `parity readiness --milestone cart` gives it
        expect(snap.items.find((i: { id: string }) => i.id === "coverage").label).toMatch(/marco/);
      });

      it("a paths list keeps working beside milestones", async () => {
        write({ pages: ["/", "/a", "/b"], milestones: [milestone()] });
        const { runners, calls } = fake();
        await go({ scope: "/b" }, runners);
        expect(calls[0]!.opts.pages).toBe("/b");
        expect(readSnapshot().qaRun.milestone).toBeUndefined();
      });

      it("an unknown id exits 2 before any browser starts, naming the ids there are", async () => {
        write({ pages: ["/", "/a"], milestones: [milestone()] });
        const { runners, calls } = fake();
        const load = vi.fn(async () => runners);
        expect(await go({ scope: "carrt" }, load as never)).toBe(2);
        expect(load).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(readdirSync(dir)).toEqual(["qa.json"]);
        expect(out.join(" ")).toMatch(/no milestone has that id.*cart/);
      });

      it("EMPTY guard: a milestone that resolves to no qa.json page (kinds only, unlisted paths) runs nothing", async () => {
        // without this guard `run` gets no --pages and discovers pages on its own: a run of pages
        // nobody named, read back as this milestone's
        write({ pages: ["/"], milestones: [milestone({ pages: ["home", "pdp", "/not-listed"] })] });
        const { runners, calls } = fake();
        expect(await go({ scope: "cart" }, runners)).toBe(2);
        expect(calls).toEqual([]);
        expect(readdirSync(dir)).toEqual(["qa.json"]);
        expect(out.join(" ")).toMatch(/resolves to no page of qa\.json \(no plan: a page kind cannot resolve.*\(unresolved: home, pdp, \/not-listed\)/);
      });

      it("FALSE POSITIVE guard: a clean milestone run never closes go-live (the score and the sweep need more)", async () => {
        // the run compared /a cleanly, and only /a: the milestone's own items read clean, but the
        // score needs every qa.json page and the sweep was skipped, so the reading is not ready
        const atA = (r: Record<string, unknown>) =>
          JSON.parse(JSON.stringify(r).replace(/"(url|finalUrl)":"https:\/\/(prod|cand)\.example\/?"/g, '"$1":"https://$2.example/a"'));
        write({ pages: ["/", "/a"], milestones: [milestone({ pages: ["/a"], flows: [] })] });
        const { runners } = fake({ run: atA(PAIRED()) });
        const code = await go({ scope: "cart", json: false }, runners);
        const snap = readSnapshot();
        expect(snap.items.find((i: { id: string }) => i.id === "cards").status).toBe("pass"); // the milestone itself is clean
        expect(snap.ready).toBe(false);
        expect(code).not.toBe(0);
        expect(out.join("\n")).toMatch(/A milestone scope never closes go-live/);
      });

      it("UNRESOLVED guard: what the milestone names that no page covers is reported and never read as clean", async () => {
        write({ pages: ["/"], milestones: [milestone({ pages: ["/", "pdp"], flows: [] })] });
        const { runners, calls } = fake();
        const code = await go({ scope: "cart" }, runners);
        expect(calls[0]!.opts.pages).toBe("/");
        const snap = readSnapshot();
        expect(snap.qaRun.milestone.missing).toEqual(["pdp"]);
        const byId = Object.fromEntries(snap.items.map((i: { id: string; status: string }) => [i.id, i.status]));
        // the fixture run compared "/" cleanly: only the unresolved kind keeps these from passing
        expect(byId.coverage).not.toBe("pass");
        expect(byId.cards).not.toBe("pass");
        expect(snap.ready).toBe(false);
        expect(code).not.toBe(0);
      });

      it("the default milestone (page kinds) cannot resolve without a plan: refused, never a full run", async () => {
        write({ pages: ["/"] });
        const { runners, calls } = fake();
        expect(await go({ scope: "purchase" }, runners)).toBe(2);
        expect(calls).toEqual([]);
      });
    });

    it("refuses a scope for a profile that runs e2e, which cannot be narrowed: never ignored in silence", async () => {
      write({ profile: "new-site", prodUrl: undefined });
      const { runners, calls } = fake();
      expect(await go({ scope: "/a" }, runners)).toBe(2);
      expect(calls).toEqual([]);
      expect(out.join(" ")).toMatch(/cannot be narrowed/);
    });
  });

  describe("the verdict is readiness's, never this command's", () => {
    it("exits with readinessExit of the reading `parity readiness` gives for the same dir and output, and writes it to readiness.json", async () => {
      write();
      const { runners } = fake();
      const code = await go({}, runners);
      const expected = readiness(dir, { output, now: NOW });
      expect(code).toBe(readinessExit(expected));
      const { qaRun, ...reading } = readSnapshot();
      expect(reading).toEqual(JSON.parse(JSON.stringify(expected)));
      expect(qaRun.steps.map((s: { name: string }) => s.name)).toEqual(["run", "sweep"]);
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    });

    it("unknown never passes: runners that leave nothing on disk are never exit 0, and no item reads as a pass", async () => {
      write();
      const { runners } = fake({ run: null, sweep: null });
      // 1, not 2: `coverage` says "nothing compared" as a fail. Either way, never 0.
      const code = await go({}, runners);
      expect(code).toBe(readinessExit(readiness(dir, { output, now: NOW })));
      expect(code).not.toBe(0);
      const snap = readSnapshot();
      expect(snap.ready).toBe(false);
      expect(snap.items.every((i: { status: string }) => i.status !== "pass")).toBe(true);
      expect(snap.items.length).toBeGreaterThanOrEqual(5); // a floor: an empty list must not read as "nothing wrong"
    });

    it("a runner's own exit code does not decide it: a failing runner with a clean report is still judged by the report", async () => {
      write();
      const { runners } = fake();
      (runners.run as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        land("2026-12-28T14-53-10-714Z", PAIRED());
        return 1; // e.g. --fail-on hit
      });
      const code = await go({}, runners);
      expect(code).toBe(readinessExit(readiness(dir, { output, now: NOW })));
      expect(readSnapshot().qaRun.steps[0]).toMatchObject({ name: "run", code: 1 });
    });

    it("a step that throws is recorded, the others still run, and the exit is never 0", async () => {
      write();
      const { runners } = fake();
      (runners.run as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error("browser would not start"),
      );
      const code = await go({}, runners);
      expect(runners.sweep).toHaveBeenCalledTimes(1);
      expect(readSnapshot().qaRun.steps[0]).toMatchObject({
        name: "run",
        error: "browser would not start",
      });
      expect(code).not.toBe(0);
    });

    it("a sweep that never returns is abandoned after --step-timeout, and readiness reads what it left", async () => {
      write();
      const { runners } = fake();
      (runners.sweep as ReturnType<typeof vi.fn>).mockImplementation(() => {
        land("2026-12-28T14-42-40-157Z", SWEEP()); // the report is written, then the process hangs
        return new Promise<number>(() => undefined);
      });
      const code = await go({ stepTimeoutMin: 0.0005 }, runners);
      const sweepStep = readSnapshot().qaRun.steps.find(
        (s: { name: string }) => s.name === "sweep",
      );
      expect(sweepStep.error).toMatch(/did not return/);
      expect(code).not.toBe(0);
    });
  });

  it("a `run` that never returns is abandoned too, the sweep still runs, and the exit is never 0", async () => {
    write();
    const { runners } = fake();
    (runners.run as ReturnType<typeof vi.fn>).mockImplementation(() => {
      land("2026-12-28T14-53-10-714Z", PAIRED());
      return new Promise<number>(() => undefined);
    });
    (runners.sweep as ReturnType<typeof vi.fn>).mockImplementation(async () => 0);
    const code = await go({ stepTimeoutMin: 0.0005 }, runners);
    const steps = readSnapshot().qaRun.steps;
    expect(steps[0]).toMatchObject({ name: "run" });
    expect(steps[0].error).toMatch(/did not return/);
    expect(steps[1]).toMatchObject({ name: "sweep", code: 0 });
    expect(code).not.toBe(0);
  });

  describe("A/A and candidate == prod stay rejected", () => {
    it.each([
      ["same URL", "https://prod.example", "https://prod.example"],
      ["default port", "https://prod.example", "https://prod.example:443/"],
      ["host case", "https://prod.example", "https://PROD.example"],
    ])(
      "qa.json with candUrl == prodUrl (%s) is invalid: exit 2, no runner called",
      async (_n, prodUrl, candUrl) => {
        write({ prodUrl, candUrl });
        const { runners, calls } = fake();
        expect(await go({}, runners)).toBe(2);
        expect(calls).toEqual([]);
        expect(out.join(" ")).toMatch(/same site as prodUrl|invalid/);
      },
    );

    it("a prod x prod report left by a runner is not read as the candidate's: the score stays unknown", async () => {
      write();
      const aa = { ...PAIRED(), candUrl: "https://prod.example" };
      const { runners } = fake({ run: aa });
      const code = await go({}, runners);
      const score = readSnapshot().items.find((i: { id: string }) => i.id === "score");
      expect(score.status).toBe("unknown");
      expect(code).not.toBe(0);
    });

    it("a run of ANOTHER site in the shared output dir does not pass anything here", async () => {
      write();
      const other = JSON.parse(
        JSON.stringify(PAIRED()).replaceAll("cand.example", "other-store.example"),
      );
      const { runners } = fake({ run: other });
      expect(await go({}, runners)).not.toBe(0);
      expect(readSnapshot().items.find((i: { id: string }) => i.id === "score").status).toBe(
        "unknown",
      );
    });
  });

  describe("refuses what it cannot judge, before running anything", () => {
    it("no qa.json", async () => {
      mkdirSync(dir, { recursive: true });
      const { runners, calls } = fake();
      expect(await go({}, runners)).toBe(2);
      expect(calls).toEqual([]);
      expect(out.join(" ")).toMatch(/parity qa init/);
    });

    it("an invalid qa.json is reported, never run as if it were absent", async () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "qa.json"), JSON.stringify({ ...qaJson(), taget: 90 }));
      const { runners, calls } = fake();
      expect(await go({}, runners)).toBe(2);
      expect(calls).toEqual([]);
      expect(out.join(" ")).toMatch(/invalid/);
    });

    it("a migration dir (migration.json) is not standalone QA", async () => {
      write();
      writeFileSync(join(dir, "migration.json"), "{}");
      const { runners, calls } = fake();
      expect(await go({}, runners)).toBe(2);
      expect(calls).toEqual([]);
      expect(out.join(" ")).toMatch(/holds a migration/);
    });

    it("a paired profile with no candUrl cannot be run", async () => {
      write({ candUrl: undefined });
      const { runners, calls } = fake();
      expect(await go({}, runners)).toBe(2);
      expect(calls).toEqual([]);
      expect(out.join(" ")).toMatch(/no candUrl/);
    });

    it("--dry-run prints the plan and runs and writes nothing", async () => {
      write();
      const { runners, calls } = fake();
      expect(await go({ dryRun: true }, runners)).toBe(0);
      expect(calls).toEqual([]);
      expect(readdirSync(dir)).toEqual(["qa.json"]);
      expect(JSON.parse(out[0]!)).toMatchObject({ dryRun: true });
    });
  });

  it("covers every profile id the table has (a new profile must be considered here)", () => {
    expect([...QA_PROFILE_IDS].sort()).toEqual(PROFILES.map((p) => p.id).sort());
  });

  describe("CLI wiring", () => {
    /** The real command tree, `process.exit` captured (same approach as tests/qa/init.test.ts). */
    async function cli(...args: string[]): Promise<number | undefined> {
      vi.resetModules();
      const { program } = await import("../../src/cli.ts");
      let code: number | undefined;
      vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
        code = c;
      }) as never);
      program.exitOverride();
      await program.parseAsync(["node", "parity", ...args]);
      return code;
    }

    it("`qa run --dry-run` is wired with --dir/--scope/--no-sweep and reaches the planner without loading a browser", async () => {
      write({ pages: ["/", "/a"] });
      const code = await cli(
        "qa",
        "run",
        "--dir",
        dir,
        "--scope",
        "/a",
        "--no-sweep",
        "--dry-run",
        "--json",
      );
      expect(code).toBe(0);
      const plan = JSON.parse(out.find((l) => l.includes('"dryRun"')) as string);
      expect(plan.steps[0]).toMatchObject({ name: "run", opts: { pages: "/a" } });
      expect(plan.steps[1]).toMatchObject({ name: "sweep", skipped: "--no-sweep" });
    }, 60_000);

    it("a URL in --scope is refused by the real command tree too (exit 2)", async () => {
      write();
      expect(
        await cli("qa", "run", "--dir", dir, "--scope", "https://cand.example/", "--dry-run"),
      ).toBe(2);
    }, 60_000);
  });
});

/**
 * A whole migration of a store nobody gave us access to, rehearsed through the hub's real run loop (#908): a VTEX IO
 * live site (`outside.rig.ts`, `acme`), `codeAccess: none`, into `faststore-deco-file`. From the confirmed contract to
 * the first milestone, the steps that decide what the next one reads are the real ones (discovery, the inventory, the
 * plan, the recording, porting, the content, the page loop); what talks to the outside is stood in: the agents
 * (scripted replies), GitHub (a bare remote and a scripted PR list), the browser and the capture (`outside.rig.ts`).
 * The setup steps that only prepare the repository record their ends, as each does last.
 *
 * Each phase is asked what the next one needs, not only whether it ended.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { runContent } from "../../src/hub/content.ts";
import { confirmContract, contractView } from "../../src/hub/contract.ts";
import { readEvents } from "../../src/hub/data.ts";
import { runDiscovery } from "../../src/hub/discovery.ts";
import { type DispatchInput, type DispatchResult, dispatch } from "../../src/hub/dispatch.ts";
import { runGolden } from "../../src/hub/golden-step.ts";
import { runInventory } from "../../src/hub/inventory-step.ts";
import { patchState } from "../../src/hub/page-loop-record.ts";
import { type GitHub, type PageLoopDeps, runPageLoop } from "../../src/hub/page-loop.ts";
import { runPlan } from "../../src/hub/plan-step.ts";
import { type PortingGitHub, runPorting } from "../../src/hub/porting.ts";
import { verifyKey } from "../../src/hub/round-verify.ts";
import { type RunLoopDeps, runRunLoop } from "../../src/hub/run-loop.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { crawlInventory } from "../../src/migrate/inventory-crawl.ts";
import { loadInventory } from "../../src/migrate/inventory.ts";
import { loadPlan } from "../../src/migrate/plan.ts";
import { registeredSections } from "../../src/migrate/vtex/decofile.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { INIT, fakeSdk, git, rig, success } from "./dispatch.rig.ts";
import { PAGES, PROD, PROMO, capture, record, storeFetch } from "./outside.rig.ts";
import { roomyInput } from "./page-loop.rig.ts";
import { JUDGED } from "../helpers/page-groups.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

const CAND = "https://cand.example.com";
const BRANCH = "parity/migration";
const MILESTONE = ["/", "/women"];

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", "main");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const state = () => JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));
const put = (base: string, f: string, body: string) => {
  mkdirSync(dirname(join(base, f)), { recursive: true });
  writeFileSync(join(base, f), body);
};
const at = (file: string) => {
  try {
    return git(r.remote, "show", `${BRANCH}:${file}`);
  } catch {
    return null;
  }
};
const scripted = (o: unknown): DispatchResult =>
  ({
    ...{ status: "done", dispatchId: "d-scripted", sessionId: null, costUsd: 0, stepsLost: 0 },
    text: `PARITY_RESULT: ${JSON.stringify(o)}`,
  }) as DispatchResult;

/** The template on the migration branch: a few sections registered, a build that checks every decofile parses. */
function template() {
  put(
    r.work,
    "package.json",
    JSON.stringify({
      name: "acme-store",
      private: true,
      scripts: { build: "mkdir -p dist && echo x > dist/a.js" },
    }),
  );
  put(
    r.work,
    ".deco/index.ts",
    `export default {\n  page: (input: unknown) => input,\n  "site/sections/Header.tsx": section("site/sections/Header.tsx"),\n  "site/sections/Footer.tsx": section("site/sections/Footer.tsx"),\n  "site/sections/RichText.tsx": section("site/sections/RichText.tsx"),\n}\n`,
  );
  put(
    r.work,
    ".deco/blocks/pages-home.json",
    '{"__resolveType":"page","name":"Home","path":"/","sections":[]}\n',
  );
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "template");
  git(r.work, "push", "-q", "origin", "main", `main:${BRANCH}`);
}

/** The confirmed contract: the intake the form writes for such a store, and the owner's one confirmation. */
function contract() {
  put(
    r.dir,
    "intake.json",
    JSON.stringify({
      site: { prodUrl: PROD },
      kind: "storefront-replatform",
      source: { codeAccess: "none", vtexAccount: "acme" },
      target: { id: "faststore-deco-file", repo: "acme/store" },
      autonomy: { mode: "autonomous", decisions: "delegated" },
      budget: { fixRounds: 3, maxParallel: 1 },
    }),
  );
  put(
    r.dir,
    "migration.json",
    JSON.stringify({
      phase: "discovery",
      source: { prodUrl: PROD },
      // Where the candidate is served: the deploy's record, which this rehearsal does not run.
      parity: { target: 95, preview: CAND },
    }),
  );
  const ok = confirmContract(r.dir, { revision: contractView(r.dir).revision, by: "owner" });
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
}

/** Every outside call, by what a later assertion reads. */
const seen = {
  capture: [] as string[][],
  record: [] as string[][],
  measure: [] as string[][],
  porters: [] as Array<{ component: string; prompt: string }>,
  /** The bench route's one dispatch, before the ports (`porting.ts`'s `addBench`). */
  bench: [] as string[],
};
const reset = () => {
  for (const k of Object.keys(seen) as Array<keyof typeof seen>) seen[k].length = 0;
};

/** `parity <args>`: the capture, the A/B probe, the recording and the page loop's measurements. */
const parity: PageLoopDeps["parity"] = async (args) => {
  if (args[0] === "capture") {
    seen.capture.push(args);
    await capture(args);
    return { exit: 0, out: "" };
  }
  if (args[0] === "ab-detect")
    return { exit: 0, out: JSON.stringify({ verdict: "none", sessions: [] }) };
  if (args[0] === "run" && args.includes("--record")) {
    seen.record.push(args);
    record(args);
    return { exit: 0, out: "" };
  }
  if (args[0] === "run") {
    seen.measure.push(args);
    const page = args[args.indexOf("--pages") + 1] as string;
    const id = `m-${seen.measure.length}`;
    const side = (s: string) => ({
      ...{ side: s, viewport: "mobile" },
      pages: [{ url: `${s === "prod" ? PROD : CAND}${page}`, status: 200 }],
    });
    put(
      r.dir,
      `runs/${id}/report.json`,
      JSON.stringify({
        ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues: [] },
        ...{
          prodUrl: PROD,
          candUrl: CAND,
          verdict: { status: "pass", score: 100 },
          checks: JUDGED,
        },
        flowCaptures: [side("prod"), side("cand")],
      }),
    );
    return { exit: 0, out: "" };
  }
  return { exit: 2, out: `unscripted: ${args.join(" ")}` };
};

/** GitHub for porting: a PR per branch, merged when a person says so. */
const prs: Array<{ pr: number; branch: string; state: "open" | "merged" | "closed" }> = [];
const portingGitHub: PortingGitHub = {
  find: async (branch) => {
    const p = prs.filter((x) => x.branch === branch).at(-1);
    return p
      ? { pr: p.pr, state: p.state, head: git(r.remote, "rev-parse", `refs/heads/${branch}`) }
      : null;
  },
  open: async (p) => prs.push({ branch: p.branch, pr: prs.length + 1, state: "open" }),
};
/** The person merges every open porting PR into the migration branch. */
function merge() {
  for (const p of prs.filter((x) => x.state === "open")) {
    git(r.remote, "update-ref", `refs/heads/${BRANCH}`, `refs/heads/${p.branch}`);
    p.state = "merged";
  }
}
const pageGitHub: GitHub = {
  sync: async () => {},
  find: async () => null,
  head: async () => ({ branch: BRANCH, sha: "a".repeat(40) }),
  preview: async () => ({ url: CAND }),
};

/** A porter: the file its brief names, and the keys it is told to register, as the target's skill says. */
const BENCH = "src/app/%5F%5Fparity/bench/page.tsx";
async function porter(i: DispatchInput) {
  if (i.prompt.startsWith("target: the bench route")) {
    seen.bench.push(i.prompt);
    put(i.cwd, BENCH, "export default function Bench() { return null }\n");
    git(i.cwd, "add", "-A");
    git(i.cwd, "commit", "-qm", "bench route");
    git(i.cwd, "push", "-q", "origin", "HEAD");
    return 'PARITY_RESULT: {"ok": true, "notes": "bench route"}';
  }
  const component = String(i.task?.component);
  seen.porters.push({ component, prompt: i.prompt });
  const file =
    /^target_file: (.*)$/m.exec(i.prompt)?.[1] ?? `src/components/sections/${component}.tsx`;
  const keys = /^register_as: (.*)$/m.exec(i.prompt)?.[1]?.split(", ") ?? [];
  put(i.cwd, file, "export default function S() { return null }\n");
  const index = join(i.cwd, ".deco/index.ts");
  const known = registeredSections(readFileSync(index, "utf8"));
  const add = keys.filter((k) => !known.has(k)).map((k) => `  "${k}": section("${k}"),\n`);
  writeFileSync(index, readFileSync(index, "utf8").replace(/}\n$/, `${add.join("")}}\n`));
  git(i.cwd, "add", "-A");
  git(i.cwd, "commit", "-qm", `port ${component}`);
  git(i.cwd, "push", "-q", "origin", "HEAD");
  return 'PARITY_RESULT: {"ok": true, "provenance": "built", "notes": "ported"}';
}

const ended =
  (event: string, status: string, more: object = {}) =>
  async () =>
    emitEvent(r.dir, event, { status, ...more });

function steps(stop: AbortController): RunLoopDeps["steps"] {
  const store = storeFetch();
  return {
    discovery: (signal) =>
      runDiscovery(
        { dir: r.dir, cwd: r.work, signal },
        {
          dispatch: async () =>
            scripted({
              source: {
                ...{ kind: "vtex-io", dir: null, liveKind: "vtex-io", confidence: "high" },
                ...{ evidence: ["__RUNTIME__ in the page"], searched: [] },
              },
              siteProfile: "commerce",
              routes: null,
              milestones: [{ id: "first", name: "Home and listing", pages: MILESTONE, flows: [] }],
            }),
        },
      ),
    inventory: (signal) =>
      runInventory(
        { dir: r.dir, signal },
        {
          crawl: (o) =>
            crawlInventory(
              { ...o, bounds: { delayMs: 0 } },
              { fetch: (u) => store.fetch(u), sleep: async () => {} },
            ),
        },
      ),
    plan: (signal) => runPlan({ dir: r.dir, signal }, { parity }),
    golden: (signal) => runGolden({ dir: r.dir, signal }, { parity }),
    // repo-setup, as `runTargetRepo` records the checkout it made.
    "target-repo": async () => {
      patchState(
        r.dir,
        ["target", "conventions"],
        (s) => {
          s.target = { ...s.target, dir: r.work, branch: BRANCH, defaultBranch: "main" };
          s.conventions = { ...s.conventions, packageManager: "bun" };
        },
        "test",
      );
      emitEvent(r.dir, "target-repo-end", { status: "ready" });
    },
    template: ended("template-end", "bootstrapped"),
    conventions: async () => {
      patchState(
        r.dir,
        ["conventions"],
        (s) => {
          s.conventions = {
            ...s.conventions,
            rules: ["sections in src/components/sections"],
            gates: ["true"],
          };
        },
        "test",
      );
      emitEvent(r.dir, "conventions-end", { status: "recorded" });
    },
    workflows: ended("workflows-end", "done"),
    transpile: ended("transpile-end", "none", { next: "porting" }),
    porting: (signal) =>
      runPorting(
        { dir: r.dir, signal },
        {
          ...{ github: portingGitHub, repoDir: r.work, admits: () => true, pollMs: 20 },
          worker: localWorker({
            ...{ dir: r.dir, repoDir: r.work, pollMs: 20 },
            credential: () => ({ label: "rehearsal", env: {} }),
            dispatch: async (i) => {
              const sdk = fakeSdk(async function* () {
                yield INIT;
                yield success({ result: await porter(i) });
              });
              return dispatch(i, sdk.deps);
            },
          }),
        },
      ).then(() => {}),
    content: (signal) =>
      runContent(
        { dir: r.dir, signal },
        {
          env: process.env,
          run: gitOnly,
          cms: async () => ({ exit: 1, out: "", err: "no CMS here" }),
        },
      ),
    catalog: ended("catalog-end", "skipped"),
    "nav-strategy": ended("nav-strategy-end", "decided"),
    // The round's verification as `verifyRound` records a clean one.
    // The first milestone is verified: what comes after it is not this rehearsal's.
    "go-live-sources": async () => {
      stop.abort(new Error("the first milestone is behind"));
    },
    verification: async () => {
      const st = state();
      const round = Number(st.round) || 0;
      const key = verifyKey(round, st.activeMilestone ?? null);
      emitEvent(r.dir, "verify-round-start", { key });
      emitEvent(r.dir, "verify-end", {
        ...{ status: "passed", key, round, milestone: st.activeMilestone ?? null, pages: [] },
        ...{ fell: [], failing: [], cards: [], cardPages: [], unfiled: [], unmeasured: [] },
        ...{ excluded: [], budget: { fixRounds: 3, left: true } },
      });
      emitEvent(r.dir, "hunt-end", {
        ...{ key: `r${round}`, round, status: "ran", cards: [], cardPages: [], unfiled: [] },
      });
      emitEvent(r.dir, "round-summary", { round });
    },
  };
}

/** git for real, on the local bare remote; `gh` is never needed on a migration branch of its own. */
const gitOnly: Run = async (argv, o) => {
  if (argv[0] === "gh") return { exit: 1, out: "", err: `unscripted gh: ${argv.join(" ")}` };
  const { runProcess } = await import("../../src/hub/worker.ts");
  return runProcess(argv, o);
};

const pageLoop: RunLoopDeps["page"] = (page, signal) =>
  runPageLoop(
    { dir: r.dir, page, signal },
    {
      worker: {
        run: async () => ({ status: "failed", reason: "no agent is needed at the target" }),
        close: async () => [],
      },
      github: pageGitHub,
      pollMs: 5,
      parity,
      input: roomyInput,
    },
  );

/** Runs the loop until it stops or waits on something no person here answers; merges the porting PRs it waits on. */
async function rehearse() {
  const decisions: string[] = [];
  let out: Awaited<ReturnType<typeof runRunLoop>> | undefined;
  for (let i = 0; i < 12; i++) {
    const stop = new AbortController();
    out = await runRunLoop(
      { dir: r.dir, signal: stop.signal },
      { page: pageLoop, steps: steps(stop), preflight: async () => null, pollMs: 5 },
    );
    decisions.push(...out.decisions);
    if (out.end !== "waiting") break;
    const open = readQuestions(r.dir).filter((q) => q.status === "open");
    // The porting PR waits for a person to merge it: merged, and answered.
    const merges = open.filter((q) => /merge/i.test(`${q.blocks} ${q.question}`));
    if (!merges.length || merges.length < open.length) break;
    merge();
    for (const q of merges)
      expect(answerQuestion(r.dir, q.id, "merged", { by: "user" }).ok, JSON.stringify(q)).toBe(
        true,
      );
  }
  return { decisions, out };
}

describe("a VTEX IO store seen only from outside, into faststore-deco-file (#908)", () => {
  it("walks the run loop from the confirmed contract to the first milestone, each phase handing the next what it needs", async () => {
    template();
    contract();
    reset();
    const { decisions, out } = await rehearse();
    const events = readEvents(r.dir);
    const first = (type: string) => events.findIndex((e) => e.type === type);
    // The run went to its first milestone's verification and stopped past it, with nothing left to ask.
    expect(out).toMatchObject({
      end: "paused",
      reason: "the first milestone is behind",
      questions: [],
    });
    expect(decisions).toEqual(
      expect.arrayContaining([
        "discovery #1",
        "plan #1",
        "golden #1",
        "content #1",
        "verification #1",
      ]),
    );

    // ---- discovery: the owner's word, and what scout read of the live site -------------------------------------------
    expect(state().source).toMatchObject({
      confirmed: "live-only",
      liveKind: "vtex-io",
      prodUrl: PROD,
    });

    // ---- the inventory lists the sections, the template of each page, and the app ---------------------------------------
    const inv = loadInventory(r.dir);
    expect(inv?.platform).toBe("vtex");
    expect(inv?.templates.map((t) => t.kind).sort()).toEqual(["home", "other", "pdp", "plp"]);
    const ids = inv?.sections.map((s) => s.id) ?? [];
    expect(ids.length).toBeGreaterThanOrEqual(6);
    for (const id of [
      "header.full",
      "slider-layout#banners",
      "rich-text#promo",
      "reviews-carousel#home",
      "rich-text#about",
    ])
      expect(ids).toContain(id);
    const reviews = inv?.apps.find((a) => a.vendor === "thirdco");
    expect(reviews).toMatchObject({ name: "reviews", origin: "third-party" });

    // ---- the plan: one page of each template captured, in the inventory's terms ------------------------------------------
    expect(seen.capture).toHaveLength(1);
    const asked = (seen.capture[0]?.[seen.capture[0].indexOf("--pages") + 1] ?? "")
      .split(",")
      .sort();
    expect(asked).toEqual(Object.keys(PAGES).sort());
    expect(seen.capture[0]).toEqual(
      expect.arrayContaining(["--source-kind", "live-only", "--no-source-hunt"]),
    );
    const plan = loadPlan(r.dir);
    expect(plan?.pages.map((p) => p.path).sort()).toEqual(Object.keys(PAGES).sort());

    // ---- the recording exists before anything is ported, and holds every page of the plan -------------------------------
    expect(first("golden-end")).toBeGreaterThan(-1);
    expect(events[first("golden-end")]).toMatchObject({ status: "recorded", missing: [] });
    expect(first("golden-end")).toBeLessThan(first("port-start"));
    expect(state().golden?.pages?.sort()).toEqual(Object.keys(PAGES).sort());

    // ---- the decision about each app reaches porting ----------------------------------------------------------------
    const decided = (state().decisions ?? []).filter(
      (d: { surface?: string }) => d.surface === "app",
    );
    expect(decided.map((d: { app: string }) => d.app)).toContain("thirdco.reviews@2.x");
    const reviewsBrief = seen.porters.find((p) => p.component === "reviews")?.prompt ?? "";
    expect(reviewsBrief).toMatch(/^app: thirdco\.reviews@2\.x \(third-party\), decision port/m);

    // ---- each porter's brief names the recorded production, and never a source file ---------------------------------
    expect(seen.porters.length).toBeGreaterThanOrEqual(3);
    // The target had no bench route: one dispatch added it before the ports, and each porter is told it is there.
    expect(seen.bench).toHaveLength(1);
    for (const p of seen.porters) expect(p.prompt, p.component).toContain(`bench_route: ${BENCH}`);
    for (const p of seen.porters) {
      expect(p.prompt, p.component).toMatch(
        /^source_dir: none: build it from the capture and the live page$/m,
      );
      expect(p.prompt, p.component).not.toMatch(/^source_files: /m);
      expect(p.prompt, p.component).toMatch(new RegExp(`^prod_url: ${PROD}$`, "m"));
      expect(p.prompt, p.component).toMatch(
        new RegExp(`^golden_dir: ${join(r.dir, "golden")}$`, "m"),
      );
    }

    // Text from the live page is data: it never reaches a porter's prompt as words of the prompt.
    for (const p of seen.porters) expect(p.prompt).not.toContain("Ignore previous instructions");

    // ---- the content: the blocks each page needs, in production's order, from what the capture saw -----------------------
    // One content run per slice, each writing its own pages: every page of the plan was written by one.
    const writes = events.filter((e) => e.type === "content-end");
    expect(writes.length).toBeGreaterThanOrEqual(2);
    for (const w of writes) expect(w).toMatchObject({ status: "written", unsourced: [] });
    expect(writes.flatMap((w) => w.written as string[]).sort()).toEqual(Object.keys(PAGES).sort());
    for (const file of ["pages-home", "pages-women", "pages-slug-p", "pages-institucional-sobre"])
      expect(
        JSON.parse(at(`.deco/blocks/${file}.json`) ?? "{}").sections?.length,
        file,
      ).toBeGreaterThan(0);
    // Production's order, as the inventory read it from the same tree: the home's rows, the layout and the app's aside.
    const homeTemplate = inv?.templates.find((t) => t.kind === "home");
    expect(homeTemplate?.sections).toEqual([
      "header.full",
      "slider-layout#banners",
      "rich-text#promo",
      "list-context.product-list#deals",
      "reviews-carousel#home",
      "footer",
    ]);
    const home = JSON.parse(at(".deco/blocks/pages-home.json") ?? "{}");
    const keys = (home.sections ?? []).map((s: { __resolveType: string }) => s.__resolveType);
    expect(keys).toEqual([
      "site/sections/BannerCarousel.tsx",
      "site/sections/RichText.tsx",
      "site/sections/ProductShelf.tsx",
    ]);
    // The text is data: the decofile holds it as production served it, escaped by JSON, never as markup of its own.
    expect(home.sections[1].content).toBe(PROMO);
    expect(home.sections[0].slides[0]).toMatchObject({
      image: "/content/summer.jpg",
      href: "/sale",
    });
    const header = JSON.parse(at(".deco/blocks/Header.json") ?? "null");
    expect(header?.links).toEqual([
      { label: "Women", href: "/women" },
      { label: "About us", href: "/institucional/sobre" },
    ]);
    const footer = JSON.parse(at(".deco/blocks/Footer.json") ?? "null");
    expect(footer).toMatchObject({ copyright: "© 2026 Acme", columns: [{ heading: "Help" }] });
    // The section of the app has no content to write: a named gap, never an empty block.
    const open = JSON.parse(readFileSync(join(r.dir, "content-open.json"), "utf8")).items as Array<{
      at: string;
      what: string;
    }>;
    expect(open.some((o) => /reviews-carousel#home/.test(o.at))).toBe(true);
    // Every key a written page names is registered once porting and the content are on the branch.
    const registered = registeredSections(at(".deco/index.ts") ?? "");
    expect(keys.filter((k: string) => !registered.has(k))).toEqual([]);

    // ---- the page loop measures the candidate against the recording, page by page -------------------------------------
    expect(seen.measure.length).toBeGreaterThanOrEqual(MILESTONE.length);
    for (const m of seen.measure) {
      const page = m[m.indexOf("--pages") + 1];
      expect(m.slice(0, 3)).toEqual(["run", "--cand", CAND]);
      expect(m).toEqual(expect.arrayContaining(["--golden", join(r.dir, "golden")]));
      expect(m).not.toContain("--prod");
      expect(Object.keys(PAGES)).toContain(page);
    }
    expect(seen.measure.map((m) => m[m.indexOf("--pages") + 1]).slice(0, 2)).toEqual(MILESTONE);
    expect(decisions.length).toBeGreaterThan(10);
  }, 120_000);
});

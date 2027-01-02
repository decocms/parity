import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Merger } from "../../src/hub/auto-merge.ts";
import { gateScript, lastPorting, portingGitHub, readGates } from "../../src/hub/porting.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { decideApp } from "../../src/migrate/app-decisions.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { failure, git } from "./dispatch.rig.ts";
import { OK, type Porter, commit, good, store } from "./porting.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");
vi.setConfig({ testTimeout: 120_000 });

let s: ReturnType<typeof store>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  s = store();
});
afterEach(() => {
  vi.unstubAllEnvs();
  s.cleanup();
});
const open = () => readQuestions(s.dir).filter((q) => q.status === "open");
const answer = (id: string, a: string) =>
  expect(answerQuestion(s.dir, id, a, { by: "owner" }).ok).toBe(true);
const DONE = { Header: "done", Hero: "done", Card: "done", Shelf: "done" };

describe("the picture at the end of a port", () => {
  const shotsOf = (id: unknown) => s.events("component-shot").filter((e) => e.id === id);
  const ports = () => s.ends("port");

  it("each port that committed leaves its component's picture, both viewports, at its commit", async () => {
    s.only("Hero");
    await s.run(({ cwd, file, component }) => {
      commit(cwd, { [file]: `export const x = "${component}";\n` });
      return 'PARITY_RESULT: {"ok": true, "provenance": "built", "component": {"selector": "[data-section=hero]", "page": "/"}}';
    });
    expect(ports()).toHaveLength(1);
    const port = ports()[0] as Record<string, unknown>;
    const cand = shotsOf(port.id).filter((e) => e.side === "cand");
    expect(cand.map((e) => e.viewport)).toEqual(["mobile", "desktop"]);
    for (const e of cand) {
      expect(e).toMatchObject({
        agent: "porter",
        component: "Hero",
        attempt: 1,
        target: "component",
      });
      expect(git(s.remote, "cat-file", "-t", String(e.sha))).toBe("commit");
      expect(existsSync(join(s.dir, String(e.file)))).toBe(true);
    }
    // What the porter named, and production's selector from the plan.
    expect(s.shots[0]).toMatchObject({
      said: { selector: "[data-section=hero]", page: "/" },
      prodSelector: ".Hero",
    });
  });

  it("a port that committed nothing says so, and photographs nothing", async () => {
    s.only("Hero");
    await s.run(() => OK);
    const ids = new Set(ports().map((e) => e.id));
    expect(ids.size).toBeGreaterThan(0);
    const shots = s.events("component-shot").filter((e) => ids.has(e.id));
    expect(shots.length).toBe(ids.size * 2);
    for (const e of shots) expect(e).toMatchObject({ side: "cand", why: "no-commit" });
  });
});

describe("a page from zero", () => {
  it("ports the shared one first, then the imported before its importer, and opens one PR", async () => {
    const out = await s.run(async (o) => {
      // These two need nothing of each other: each waits until the other one is at work too.
      if (/Hero|Card/.test(o.component)) await waitFor(() => s.load.max === 2);
      return good(o) as string;
    });
    expect(out).toMatchObject({ end: "waiting", kept: [] });
    expect(s.status()).toEqual(DONE);
    const order = s.seen.map((x) => x.component);
    expect(order).toHaveLength(4);
    expect(order[0]).toBe("Header");
    expect(order.indexOf("Card")).toBeLessThan(order.indexOf("Shelf"));
    expect(s.load.max).toBe(2);
    // Each landed on the batch, and nothing reached the target's branch.
    for (const name of Object.keys(DONE)) {
      expect(s.at(s.batch(), `src/sections/${name}.tsx`)).toContain(name);
      expect(s.at("trunk", `src/sections/${name}.tsx`)).toBeNull();
    }
    expect(s.prs).toHaveLength(1);
    expect(s.prs[0]?.branch).toBe(s.batch());
    expect(open().map((q) => q.blocks)).toEqual(["porting: merge PR 1"]);

    // One of its branches is gone already: the others still go with it, in one push.
    const mine = git(s.remote, "branch", "--list", "--format=%(refname)", "parity/*Hero*", "parity/*hero*").split("\n");
    expect(mine.length).toBeGreaterThan(0);
    for (const ref of mine) git(s.remote, "update-ref", "-d", ref);
    expect(git(s.remote, "branch", "--list", "parity/*").split("\n").length).toBeGreaterThan(2);
    // Merged on GitHub: the next start says so, answers its own question and stops.
    (s.prs[0] as { state: string }).state = "merged";
    expect(await s.run(good)).toMatchObject({ end: "stop", why: "ported", questions: [] });
    expect(lastPorting(s.events("porting-end"))).toMatchObject({ end: "stop", why: "ported" });
    expect(s.seen).toHaveLength(4);
    expect(git(s.remote, "branch", "--list", "parity/*").split("\n")).toHaveLength(1);
  });

  describe("the hub merges the batch where the contract lets it, after the reviewer (#1078)", () => {
    const hub = () =>
      s.put("migration.json", {
        ...JSON.parse(readFileSync(join(s.dir, "migration.json"), "utf8")),
        autonomy: {
          ...{ mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z" },
          contract: {
            merge: { by: "hub", repo: "acme/store", base: "trunk", migrationOnly: true },
          },
        },
      });
    const APPROVE = 'PARITY_RESULT: {"approved": true, "blockers": []}';
    const REFUSE = (file: string) =>
      `PARITY_RESULT: {"approved": false, "blockers": [{"rule": "no-inline-style", "file": "${file}:3", "what": "use a class"}]}`;
    /** A porter, and a reviewer that answers in turn from `reviews`. */
    const agents =
      (reviews: string[]): Porter =>
      (o) =>
        o.prompt.startsWith("target: porting batch")
          ? (reviews.shift() ?? APPROVE)
          : // Sent back: what it fixes is a new commit.
            /What came back/.test(o.prompt)
            ? commit(o.cwd, { [o.file]: `export const x = "${o.component}"; // fixed\n` })
            : good(o);
    let merged: Array<[number, string]>;
    const merger = (): Merger => ({
      read: async (_, n) => ({
        ...{ repo: "acme/store", base: "trunk", head: s.tipOf(s.batch()), state: "open" },
        ...{ mergeable: true, defaultBranch: "trunk", checks: [] },
        pr: n,
      }),
      merge: async (_, n, sha) => {
        merged.push([n, sha]);
        const p = s.prs.find((x) => x.pr === n);
        if (p) Object.assign(p, { state: "merged", head: sha });
      },
    });
    const reviewed = () => s.ends("review").map((e) => e.outcome);
    beforeEach(() => {
      merged = [];
      hub();
    });

    it("reviews the head once and merges on review, build and gates, saying QA follows on the page", async () => {
      s.only("Hero");
      expect(await s.run(agents([APPROVE]), { merger: merger() })).toMatchObject({
        end: "stop",
        why: "ported",
      });
      const head = s.events("port-pr").length && merged[0]?.[1];
      expect(merged).toEqual([[1, head]]);
      expect(reviewed()).toEqual(["ok"]);
      expect(s.events("port-start").find((e) => e.step === "review")?.sha).toBe(head);
      const e = s.events("hub-merged");
      expect(e).toHaveLength(1);
      expect(e[0]).toMatchObject({ qa: "QA follows on the page", pages: ["/"], sha: head });
      expect((e[0]?.verdicts as Array<{ step: string }>).map((v) => v.step).sort()).toEqual([
        "build",
        "gates",
        "reviewer",
      ]);
      expect(open()).toEqual([]);
      const brief = s.seen.find((x) => x.prompt.startsWith("target: porting batch"))?.prompt;
      expect(brief).toContain("pr_number: 1");
      expect(brief).toContain(`head: ${head}`);
      expect(brief).toContain("no-inline-style");
    });

    it("sends a refusal back to the porter of the file it names, then reviews the new head", async () => {
      s.only("Hero", "Card");
      const file = "src/sections/Hero.tsx";
      const out = await s.run(agents([REFUSE(file), APPROVE]), { merger: merger() });
      expect(out).toMatchObject({ end: "stop" });
      expect(reviewed()).toEqual(["rejected", "ok"]);
      expect(s.ends("review")[0]?.sent).toEqual(["Hero"]);
      const heroes = s.seen.filter((x) => x.component === "Hero");
      expect(heroes).toHaveLength(2);
      expect(heroes[1]?.prompt).toMatch(
        /What came back from the last attempts:\n- no-inline-style/,
      );
      expect(s.seen.filter((x) => x.component === "Card")).toHaveLength(1);
      const [first, second] = s.events("port-start").filter((e) => e.step === "review");
      expect(first?.sha).not.toBe(second?.sha);
      expect(merged).toHaveLength(1);
    });

    it("a fix in another of its files lands: the component's own file is there from the first time", async () => {
      s.only("Hero");
      const reviews = agents([REFUSE("src/sections/Hero.tsx"), APPROVE]);
      const elsewhere: Porter = (o) =>
        /What came back/.test(o.prompt)
          ? commit(o.cwd, { "src/lib/reviews.ts": "export const sc = 1;\n" })
          : reviews(o);
      const out = await s.run(elsewhere, { merger: merger() });
      expect(out).toMatchObject({ end: "stop", why: "ported" });
      expect(reviewed()).toEqual(["rejected", "ok"]);
      expect(s.ends("land").map((e) => e.outcome)).toEqual(["ok", "ok"]);
      expect(s.seen.filter((x) => x.component === "Hero")).toHaveLength(2);
      expect(merged).toHaveLength(1);
    });

    it("a person after two refusals, or one that names none of its components", async () => {
      s.only("Hero");
      const file = "src/sections/Hero.tsx";
      expect(
        await s.run(agents([REFUSE(file), REFUSE(file), APPROVE]), { merger: merger() }),
      ).toMatchObject({ end: "waiting" });
      expect(reviewed()).toEqual(["rejected", "rejected"]);
      expect(merged).toEqual([]);
      const q = open();
      expect(q.map((x) => x.blocks)).toEqual(["porting: merge PR 1"]);
      expect(q[0]?.question).toMatch(/the reviewer refused it 2 times, so a person decides/);
      expect(q[0]?.question).toMatch(
        /The hub did not merge it: the last review verdict is changes/,
      );
    });

    it("a refusal of a file no component landed goes to a person at once", async () => {
      s.only("Hero");
      expect(await s.run(agents([REFUSE("src/other.ts")]), { merger: merger() })).toMatchObject({
        end: "waiting",
      });
      expect(reviewed()).toEqual(["rejected"]);
      expect(s.ends("review")[0]?.sent).toEqual([]);
      expect(s.seen.filter((x) => x.component === "Hero")).toHaveLength(1);
      expect(open()[0]?.question).toMatch(/refused it naming no component of the batch/);
      expect(open()[0]?.question).toMatch(/last review verdict is changes/);
      expect(merged).toEqual([]);
    });
  });

  it("with a person merging, no reviewer is dispatched: the person reviews as they merge", async () => {
    s.only("Hero");
    await s.run(good);
    expect(s.ends("review")).toEqual([]);
    expect(open().map((x) => x.blocks)).toEqual(["porting: merge PR 1"]);
  });

  it("gives a porter its files, its measured data and where to put it", async () => {
    s.put("manifest.json", {
      timestamp: "x",
      components: [
        { role: "banner", selector: ".Hero", html: "<b>hi</b>", screenshotPath: "h.png" },
      ],
    });
    s.put("source-project.json", {
      components: {
        Card: { file: "sections/Card.tsx", propsBlock: "export interface Props { title }" },
      },
    });
    await s.run(good);
    const of = (c: string) => s.seen.find((x) => x.component === c)?.prompt ?? "";
    expect(of("Shelf")).toContain("source_files: sections/Shelf.tsx, sections/Card.tsx\n");
    expect(of("Shelf")).toContain(`source_dir: ${s.source}`);
    expect(of("Shelf")).toContain("target_file: src/sections/Shelf.tsx");
    expect(of("Shelf")).toContain("no-inline-style");
    expect(of("Shelf")).toContain("skills/target-tanstack-deco/SKILL.md");
    expect(of("Card")).toContain("export interface Props { title }");
    const capture = /^capture: (.*)$/m.exec(of("Hero"))?.[1] as string;
    expect(JSON.parse(readFileSync(capture, "utf8"))).toMatchObject({ html: "<b>hi</b>" });
    expect(of("Shelf")).not.toMatch(/^capture:/m);
  });

  it("hands a porter the target's digest, made once at the commit it starts from", async () => {
    s.only("Hero");
    await s.run(good);
    const line = /^repo_digest: (\S+) \(the target repository at ([0-9a-f]{12})/m.exec(
      s.seen[0]?.prompt ?? "",
    );
    expect(line?.[1]).toMatch(new RegExp(`/briefs/repo/${line?.[2]}[0-9a-f]{28}\\.md$`));
    expect(readFileSync(line?.[1] as string, "utf8")).toContain(
      "## How content blocks are registered",
    );
  });

  it("names the live site's playbook to a porter of a live-only run", async () => {
    s.cleanup();
    s = store({
      source: {
        ...{ prodUrl: "https://shop.example.com", kind: "live-only" },
        ...{ liveKind: "vtex-io", confirmed: "live-only" },
      },
    });
    s.only("Hero");
    await s.run(good);
    expect(s.seen[0]?.prompt).toMatch(/^References: .*skills\/source-vtex-io\/SKILL\.md/m);
  });

  it("tells a porter of a live-only VTEX IO store where commerce comes from: the account's public APIs, no secret", async () => {
    s.cleanup();
    const live = {
      ...{ prodUrl: "https://shop.example.com", kind: "live-only" },
      ...{ liveKind: "vtex-io", confirmed: "live-only", vtexAccount: "acme" },
    };
    s = store({ source: live });
    s.only("Hero");
    const file = join(s.dir, "migration-plan.json");
    const plan = JSON.parse(readFileSync(file, "utf8"));
    s.put("migration-plan.json", { ...plan, target: { name: "faststore-deco-file" } });
    await s.run(good);
    const line = /^commerce: (.*)$/m.exec(s.seen[0]?.prompt ?? "")?.[1] ?? "";
    expect(line).toContain("public VTEX APIs of account acme (from state), no secret");
    expect(line).toContain("https://acme.vtexcommercestable.com.br/api/checkout/pub/orderForm");
    expect(line).toContain("Open, not to be built: login");
    expect(s.seen[0]?.prompt).toContain("target_file: src/components/sections/Hero.tsx");
  });

  it("tells a porter of a live-only run where its content goes, and that the hub writes the pages", async () => {
    s.cleanup();
    s = store({
      source: { prodUrl: "https://shop.example.com", kind: "live-only", confirmed: "live-only" },
    });
    s.only("Hero");
    const file = join(s.dir, "migration-plan.json");
    const plan = JSON.parse(readFileSync(file, "utf8"));
    plan.pages.push({ path: "/about", kind: "other", components: ["Hero"] });
    s.put("migration-plan.json", { ...plan, target: { name: "faststore-deco-file" } });
    await s.run(good);
    const line = /^content_block: (.*)$/m.exec(s.seen[0]?.prompt ?? "")?.[1] ?? "";
    expect(line).toContain(".deco/blocks/Hero.json; for a page whose content differs");
    expect(line).toContain("/ = home, /about = about");
    expect(line).toContain("Never create or edit a pages-*.json");
  });

  it("false positive: a porter with the source's repository gets no commerce line", async () => {
    s.only("Hero");
    await s.run(good);
    expect(s.seen[0]?.prompt).not.toMatch(/^commerce:/m);
  });

  it("tells a porter where production renders the component, with the rule to keep it", async () => {
    s.only("Hero");
    const file = join(s.dir, "migration-plan.json");
    const plan = JSON.parse(readFileSync(file, "utf8"));
    plan.components[0].rendering = { mode: "deferred" };
    s.put("migration-plan.json", plan);
    await s.run(good);
    expect(s.seen[0]?.prompt).toContain('- Hero: {"mode":"deferred"}');
    expect(s.seen[0]?.prompt).toContain("Keep it deferred");
  });

  it("gives every second port the typed tools once the switch is on, and says which on its event", async () => {
    const target = { repo: "acme/store", branch: "trunk", platform: "tanstack-deco" };
    for (const [agentTools, want] of [
      [undefined, [undefined, undefined]],
      // Each attempt of one component is in the other group.
      [true, ["shell", "mcp"]],
    ] as const) {
      s.cleanup();
      s = store({ target, agentTools });
      s.only("Hero");
      await s.run(() => OK);
      const ports = s.events("agent-start").filter((e) => e.component === "Hero");
      expect(ports.slice(0, 2).map((e) => e.tools)).toEqual(want);
    }
  });

  it("does not start without the owner's contract", async () => {
    s.put("migration.json", { phase: "porting" });
    expect(await s.run(good)).toMatchObject({ end: "failed", reason: /contract/ });
    expect(s.seen).toEqual([]);
  });
});

describe("facts decide, not the porter's word", () => {
  const cases: Array<[string, Porter, RegExp]> = [
    ["nothing was committed", () => OK, /nothing was committed/],
    [
      "the file is not there",
      ({ cwd }) => commit(cwd, { "notes.md": `${Math.random()}` }),
      /src\/sections\/Hero\.tsx is not in the commits/,
    ],
    [
      "the file is empty",
      ({ cwd, file }) => {
        if (!existsSync(join(cwd, file))) commit(cwd, { [file]: "" });
        return OK;
      },
      /is empty/,
    ],
    [
      "the gate fails",
      ({ cwd, file }) => commit(cwd, { [file]: `${Math.random()}`, broken: "" }),
      /gates failed: `test ! -e broken` exited 1 and passed before this port/,
    ],
  ];
  it.each(cases)("%s: two attempts, a question, and the others go on", async (_, bad, why) => {
    s.only("Hero", "Card");
    const out = await s.run((o) => (o.component === "Hero" ? bad(o) : good(o)));
    expect(out).toMatchObject({ end: "waiting" });
    expect(s.status()).toEqual({ Card: "done", Hero: "pending" });
    expect(s.seen.filter((x) => x.component === "Hero")).toHaveLength(2);
    // The second attempt was told why the first one did not count.
    expect(s.seen.filter((x) => x.component === "Hero")[1]?.prompt).toMatch(why);
    expect(open()).toMatchObject([
      { blocks: "porting: component Hero", question: expect.stringMatching(why) },
    ]);
    expect(s.at(s.batch(), "src/sections/Hero.tsx")).toBeNull();
    expect(s.at(s.batch(), "broken")).toBeNull();
    // Not all of it is in, so there is no PR to merge yet.
    expect(s.prs).toEqual([]);

    // Asked again with nothing answered: nothing is dispatched.
    const before = s.seen.length;
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    expect(s.seen).toHaveLength(before);
  });

  it("lands on the owner's retry, and leaves out what the owner skips", async () => {
    s.only("Hero", "Shelf", "Card");
    const bad: Porter = (o) =>
      /Hero|Shelf/.test(o.component) ? 'PARITY_RESULT: {"ok": false, "notes": "no idea"}' : good(o);
    await s.run(bad);
    const id = (c: string) => open().find((q) => q.blocks?.endsWith(c))?.id as string;
    expect(open()).toHaveLength(2);
    expect(open()[0]?.question).toContain("no idea");
    answer(id("Hero"), "retry");
    answer(id("Shelf"), "skip");
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    expect(s.status()).toEqual({ Hero: "done", Card: "done", Shelf: "skipped" });
    expect(s.prs[0]?.body).toMatch(/Left out by the owner:\n\n- Shelf/);
  });

  it("no porter for a component whose app the owner left out, until that is taken back (#1067)", async () => {
    s.only("Hero", "Shelf");
    const app = (name: string) => ({ vendor: "acme", name, major: 1 });
    s.put("inventory.json", {
      sections: [
        { id: "hero#main", component: "Hero", app: app("hero") },
        { id: "shelf#main", component: "Shelf", app: app("shelf") },
      ],
      apps: [
        { ...app("hero"), origin: "own", sections: ["hero#main"], pages: ["/"], evidence: [] },
        { ...app("shelf"), origin: "own", sections: ["shelf#main"], pages: ["/"], evidence: [] },
      ],
      appsRead: { state: "read" },
      templates: [],
    });
    const decide = (decision: string) =>
      decideApp(s.dir, "acme.shelf@1.x", decision, { why: "retired", delegated: false, by: "hub" });
    decide("leave-out");
    await s.run(good);
    // The other app's component, only suggested, is ported as always.
    expect(s.seen.map((x) => x.component)).toEqual(["Hero"]);
    expect(s.status()).toEqual({ Hero: "done", Shelf: "skipped" });
    decide("port");
    await s.run(good);
    expect(s.seen.map((x) => x.component)).toEqual(["Hero", "Shelf"]);
    expect(s.status().Shelf).toBe("done");
  });

  it("a row the DOM named goes with its left-out app by its markup, and a shelf that only holds it does not", async () => {
    s.only("Hero", "Shelf");
    const chat = { vendor: "thirdco", name: "chat", major: 2 };
    s.put("inventory.json", {
      sections: [{ id: "chat-row#home", component: "ChatRow", app: chat }],
      apps: [
        { ...chat, origin: "third-party", sections: ["chat-row#home"], pages: ["/"], evidence: [] },
      ],
      appsRead: { state: "read" },
      templates: [],
    });
    const widget = '<div class="thirdco-chat-2-x-container">Chat</div>';
    const seen = (role: string, html: string) => ({ role, selector: `.${role}`, html });
    s.put("manifest.json", {
      timestamp: "2026-01-01T00:00:00.000Z",
      components: [
        seen("Hero", widget),
        seen("Shelf", `<div class="vtex-flex-layout-0-x-flexRow">${widget}</div>`),
      ],
    });
    decideApp(s.dir, "thirdco.chat@2.x", "leave-out", {
      ...{ why: "retired", delegated: false, by: "hub" },
    });
    await s.run(good);
    expect(s.status()).toEqual({ Hero: "skipped", Shelf: "done" });
    expect(s.seen[0]?.prompt).toContain("build the rest of the component");
  });

  it("takes a file the target's conventions put elsewhere, and a commit nobody pushed", async () => {
    s.only("Hero", "Card");
    await s.run(({ cwd, component }) => {
      commit(cwd, { [`src/ui/${component}.tsx`]: component }, component !== "Hero");
      return OK;
    });
    expect(s.status()).toEqual({ Hero: "done", Card: "done" });
    expect(s.at(s.batch(), "src/ui/Hero.tsx")).toBe("Hero");
  });

  it("never lands on a gate that could not run", async () => {
    s.cleanup();
    s = store({ conventions: { gates: ["true"] } });
    const out = await s.run(good);
    expect(out).toMatchObject({ end: "waiting" });
    expect(open()).toMatchObject([{ blocks: "porting: gate" }]);
    expect(s.ends("land").map((e) => e.outcome)).toEqual(["error", "error"]);
    // Not the porter's failure: it is not sent again.
    expect(s.seen).toHaveLength(1);
    expect(s.status().Header).toBe("pending");
  });

  it("runs the build when no gate is on record", async () => {
    s.cleanup();
    s = store({ conventions: { packageManager: "bun", gates: [] } });
    s.only("Hero");
    await s.run((o) => {
      if (s.seen.length === 1) return commit(o.cwd, { [o.file]: "x", red: "" });
      git(o.cwd, "rm", "-q", "red");
      return good(o);
    });
    expect(s.ends("land").map((e) => e.outcome)).toEqual(["rejected", "ok"]);
    expect(s.ends("land")[0]?.reason).toContain("Cannot resolve ./gone");
  });
});

describe("two ports on the same lines", () => {
  it("sends the second one back to merge, and it lands", async () => {
    s.only("Hero", "Card");
    const both: Porter = ({ cwd, file, component, prompt }) => {
      if (prompt.includes("it conflicts with")) {
        const batch = /^batch_branch: (.*)$/m.exec(prompt)?.[1] as string;
        git(cwd, "fetch", "-q", "origin", batch);
        expect(() => git(cwd, "merge", "-q", `origin/${batch}`)).toThrow();
        commit(cwd, { "src/registry.ts": "Hero, Card" });
      } else
        commit(cwd, {
          [file]: component,
          ...(/Hero|Card/.test(component) ? { "src/registry.ts": component } : {}),
        });
      return OK;
    };
    expect(await s.run(both)).toMatchObject({ end: "waiting" });
    expect(s.ends("land").filter((e) => e.outcome === "conflict")).toHaveLength(1);
    expect(s.status()).toEqual({ Hero: "done", Card: "done" });
    expect(s.at(s.batch(), "src/registry.ts")).toBe("Hero, Card");
  });
});

describe("limits", () => {
  it("stops at the ceiling of all components together, and a retry allows as much again", async () => {
    s.cleanup();
    s = store({ budget: { maxParallel: 1, porting: { dispatches: 1 } } });
    s.only("Hero", "Card");
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    expect(s.seen).toHaveLength(1);
    expect(open()).toMatchObject([{ blocks: "porting: budget" }]);
    answer(open()[0]?.id as string, "retry");
    await s.run(good);
    expect(s.seen).toHaveLength(2);
    expect(s.status()).toEqual({ Hero: "done", Card: "done" });
  });

  it("pauses on the account's usage limit, and that is no attempt", async () => {
    s.only("Hero");
    const out = await s.run(() =>
      failure("error_during_execution", { terminal_reason: "blocking_limit" }),
    );
    expect(out).toMatchObject({ end: "paused", why: "usage-limit" });
    expect(s.ends("port").map((e) => e.outcome)).toEqual(["usage"]);
    // The next start sends it again, as its first attempt.
    await s.run(good);
    expect(s.seen[1]?.prompt).toContain("Attempt 1.");
    expect(s.status()).toEqual({ Hero: "done" });
  });

  it("goes on, one agent at a time, while the machine has no room for a second", async () => {
    await s.run(good, { admits: () => false });
    const status = Object.values(s.status());
    expect(status.length).toBeGreaterThan(1);
    expect(new Set(status)).toEqual(new Set(["done"]));
  });
});

describe("killed", () => {
  it("goes on from the record: nothing is ported twice, and no lease stays", async () => {
    const child = spawn("bun", [join(import.meta.dirname, "porting.child.ts"), s.dir, s.work], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, PARITY_HUB_URL: "" },
    });
    let said = "";
    child.stdout.on("data", (b) => {
      said += b;
    });
    await waitFor(() => said.includes("working on Hero"));
    child.kill("SIGKILL");
    await new Promise((ok) => child.once("exit", ok));
    expect(s.status()).toMatchObject({ Header: "done", Hero: "pending" });

    const seen: string[] = [];
    const out = await s.run(({ cwd, component, file }) => {
      seen.push(component);
      // What the killed one had written and not committed is still in its checkout.
      if (component === "Hero") expect(readFileSync(join(cwd, "half.txt"), "utf8")).toBe("half");
      commit(cwd, { [file]: component });
      return OK;
    });
    expect(out).toMatchObject({ end: "waiting" });
    expect(s.status()).toEqual(DONE);
    expect(seen).not.toContain("Header");
    expect(s.ends("port").filter((e) => e.outcome === "lost")).not.toHaveLength(0);
    expect(existsSync(join(s.dir, "porting.lock"))).toBe(false);
  });

  it("finds a landing that was pushed and not written down", async () => {
    s.only("Header");
    await s.run(good);
    // As if it had died after the push: neither the plan nor the event says it landed.
    const plan = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
    for (const c of plan.components) if (c.name === "Header") c.status = "pending";
    s.put("migration-plan.json", plan);
    const log = join(s.dir, "events.jsonl");
    const kept = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => !(l.includes('"port-end"') && l.includes('"land"')));
    writeFileSync(log, kept.join("\n"));
    const before = s.seen.length;
    const head = s.at(s.batch(), "src/sections/Header.tsx");
    await s.run(good);
    expect(s.seen).toHaveLength(before);
    expect(s.status().Header).toBe("done");
    expect(s.at(s.batch(), "src/sections/Header.tsx")).toBe(head);
  });

  it("lets one loop at a time in", async () => {
    s.only("Hero");
    let second: unknown;
    await s.run(async (o) => {
      second ??= await s.run(good);
      return (await good(o)) as string;
    });
    expect(second).toMatchObject({ end: "paused", reason: /another porting loop/ });
  });
});

describe("a PR closed without a merge", () => {
  it("is asked about, and never read as merged", async () => {
    s.only("Hero");
    await s.run(good);
    (s.prs[0] as { state: string }).state = "closed";
    git(s.remote, "branch", "-D", s.batch());
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    const q = open().find((x) => x.blocks === "porting: closed PR 1");
    answer(String(q?.id), "retry");
    await s.run(good);
    expect(s.prs).toHaveLength(2);
    // The branch was deleted with it, and the work is back.
    expect(s.at(s.batch(), "src/sections/Hero.tsx")).toContain("Hero");
  });
});

describe("a PR merged while a port runs", () => {
  /** Card is in PR 1, Hero is pending, and a person merges PR 1 while Hero is ported. */
  const merging = async (seen: "before its landing" | "after its landing") => {
    s.only("Card");
    await s.run(good);
    const pr1 = s.prs[0] as (typeof s.prs)[number];
    const first = s.batch();
    const page = [{ path: "/", kind: "home", status: "pending", components: ["Card", "Hero"] }];
    s.plan({ pages: page }, [s.row("Card", "page", { status: "done" }), s.row("Hero")]);
    const heroLanded = () =>
      s.ends("land").some((e) => e.component === "Hero" && e.outcome === "ok");
    await s.run((o) => {
      if (o.component === "Hero") {
        // As GitHub does it: what the branch holds now goes into trunk.
        pr1.head = s.tipOf(first);
        git(s.work, "fetch", "-q", "origin", first);
        git(s.work, "merge", "-q", "--no-edit", "FETCH_HEAD");
        git(s.work, "push", "-q", "origin", "trunk");
        if (seen === "before its landing") pr1.state = "merged";
        // GitHub is read only after Hero is on the merged branch.
        else
          Object.defineProperty(pr1, "state", {
            get: () => (heroLanded() ? "merged" : "open"),
          });
      }
      return good(o) as string;
    });
    return first;
  };

  it.each(["before its landing", "after its landing"] as const)(
    "seen %s: the component is in a new PR, never `done` on the merged batch",
    async (seen) => {
      const first = await merging(seen);
      if (seen === "after its landing") {
        expect(s.at(first, "src/sections/Hero.tsx")).toContain("Hero");
        expect(await s.run(good)).toMatchObject({ end: "waiting" });
        expect(
          s
            .ends("land")
            .filter((e) => e.component === "Hero")
            .map((e) => e.outcome),
        ).toEqual(["ok", "ok"]);
      }
      expect(s.seen.filter((x) => x.component === "Hero")).toHaveLength(1);
      expect(s.status()).toEqual({ Card: "done", Hero: "done" });
      expect(s.batch()).not.toBe(first);
      expect(s.prs.map((p) => p.branch)).toEqual([first, s.batch()]);
      expect(s.at(s.batch(), "src/sections/Hero.tsx")).toContain("Hero");
      expect(open().map((q) => q.blocks)).toEqual(["porting: merge PR 2"]);

      // PR 2 merged: now the target has both, and only then is porting over.
      git(s.work, "fetch", "-q", "origin", s.batch());
      git(s.work, "merge", "-q", "--no-edit", "FETCH_HEAD");
      git(s.work, "push", "-q", "origin", "trunk");
      (s.prs[1] as { state: string }).state = "merged";
      expect(await s.run(good)).toMatchObject({ end: "stop", why: "ported" });
      expect(s.at("trunk", "src/sections/Hero.tsx")).toContain("Hero");
      expect(s.at("trunk", "src/sections/Card.tsx")).toContain("Card");
    },
  );
});

describe("a PR closed and reopened", () => {
  it("is open again: the loop asks for the merge, and a second closing is asked about anew", async () => {
    s.only("Hero");
    await s.run(good);
    const pr1 = s.prs[0] as { state: string };
    pr1.state = "closed";
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    const q = open().find((x) => x.blocks === "porting: closed PR 1");
    pr1.state = "open";
    answer(String(q?.id), "retry");
    const out = await s.run(good);
    expect(out).toMatchObject({ end: "waiting" });
    expect(out.decisions.length).toBeLessThan(5);
    expect(s.prs).toHaveLength(1);
    expect(open().map((x) => x.blocks)).toEqual(["porting: merge PR 1"]);

    // Closed again: the "retry" was about the first time, so no PR is opened on it.
    pr1.state = "closed";
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    expect(s.prs).toHaveLength(1);
    expect(open().map((x) => x.blocks)).toContain("porting: closed PR 1");
  });

  it("reopened with the question unanswered: GitHub's word answers it", async () => {
    s.only("Hero");
    await s.run(good);
    const pr1 = s.prs[0] as { state: string };
    pr1.state = "closed";
    await s.run(good);
    pr1.state = "open";
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    expect(open().map((x) => x.blocks)).toEqual(["porting: merge PR 1"]);
  });
});

describe("the bench route", () => {
  const ROUTE = "src/routes/[__parity].bench.tsx";
  const isBench = (o: { prompt: string }) => o.prompt.startsWith("target: the bench route");

  it("is added once, on the batch's branch, before any port: each porter starts from it and is told it is there", async () => {
    s.cleanup();
    s = store({}, { bench: false });
    s.only("Hero", "Card");
    await s.run((o) => {
      if (!isBench(o)) return good(o);
      commit(o.cwd, { [ROUTE]: "export {};\n" });
      return OK;
    });
    const steps = s.events("port-start").map((e) => e.step);
    expect(steps.length).toBeGreaterThan(2);
    expect(steps[0]).toBe("bench");
    expect(steps.filter((x) => x === "bench")).toHaveLength(1);
    expect(s.ends("bench")).toMatchObject([{ outcome: "ok", sha: expect.any(String) }]);
    const ports = s.seen.filter((x) => !isBench(x));
    expect(ports).toHaveLength(2);
    for (const p of ports) expect(p.prompt).toContain(`bench_route: ${ROUTE}`);
    expect(s.at(s.batch(), ROUTE)).toBe("export {};");
    expect(s.status()).toMatchObject({ Hero: "done", Card: "done" });
  });

  it("false positive: a target that has it is left alone, and no agent is paid for it", async () => {
    s.only("Hero");
    await s.run(good);
    expect(s.events("port-start").filter((e) => e.step === "bench")).toEqual([]);
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]?.prompt).toContain(`bench_route: ${ROUTE}`);
  });

  it("one that was not added leaves the ports as they were, and says so", async () => {
    s.cleanup();
    s = store({}, { bench: false });
    s.only("Hero");
    await s.run((o) => (isBench(o) ? OK : good(o)));
    expect(s.ends("bench")).toMatchObject([
      { outcome: "failed", reason: "the bench route was not committed" },
    ]);
    expect(s.status()).toMatchObject({ Hero: "done" });
    expect(s.seen.filter((x) => !isBench(x))[0]?.prompt).not.toContain("bench_route:");
  });
});

describe("the build", () => {
  /** Lands with the gates green and the build red. */
  const breaks: Porter = ({ cwd, file }) => commit(cwd, { [file]: "x", red: "" });
  const isBuilder = (o: { component: string }) => o.component === "undefined";

  it("goes to the builder with its log, and the PR waits for green", async () => {
    s.only("Hero");
    let prsThen = -1;
    await s.run((o) => {
      if (!isBuilder(o)) return breaks(o);
      prsThen = s.prs.length;
      // The first try changes something that does not help.
      if (s.seen.length === 2) return commit(o.cwd, { "a.ts": "x" });
      git(o.cwd, "rm", "-q", "red");
      return commit(o.cwd, { "b.ts": "x" });
    });
    expect(prsThen).toBe(0);
    expect(s.seen[1]?.prompt).toContain("Cannot resolve ./gone");
    expect(s.ends("build").map((e) => e.outcome)).toEqual(["rejected", "rejected", "ok"]);
    expect(s.prs).toHaveLength(1);
    expect(s.at(s.batch(), "b.ts")).toBe("x");
    // The same commit is not built again.
    await s.run(good);
    expect(s.ends("build")).toHaveLength(3);
  });

  it("asks a person after three tries, whatever the builder says", async () => {
    s.only("Hero");
    const out = await s.run((o) => (isBuilder(o) ? OK : breaks(o)));
    expect(out).toMatchObject({ end: "waiting" });
    expect(s.seen).toHaveLength(4);
    expect(open()).toMatchObject([
      { blocks: "porting: build", question: expect.stringContaining("Cannot resolve ./gone") },
    ]);
    expect(s.prs).toEqual([]);
  });

  it("does not take a fix that removes what was ported", async () => {
    s.only("Hero");
    await s.run((o) => {
      if (!isBuilder(o)) return breaks(o);
      if (s.seen.length > 2) return OK;
      git(o.cwd, "rm", "-q", "red", "src/sections/Hero.tsx");
      return commit(o.cwd, {});
    });
    expect(s.ends("build")[1]).toMatchObject({ outcome: "rejected" });
    expect(s.ends("build")[1]?.reason).toContain("Hero.tsx was ported and is gone");
    expect(s.prs).toEqual([]);
  });

  it("is never green when it built nothing", async () => {
    const page = [{ path: "/", kind: "home", status: "pending", components: ["Hero"] }];
    s.plan({ pages: page }, [s.row("Hero", "page", { status: "done" })]);
    commit(s.work, { "package.json": '{"scripts": {"build": "echo skipped"}}' });
    expect(await s.run(good)).toMatchObject({ end: "waiting" });
    expect(s.ends("build").map((e) => e.outcome)).toEqual(["error", "error"]);
    expect(open()).toMatchObject([
      { blocks: "porting: build", question: expect.stringContaining("built nothing") },
    ]);
    expect(s.seen).toEqual([]);
  });

  it("builds a fix that a builder pushed before it was killed, with no builder again", async () => {
    const page = [{ path: "/", kind: "home", status: "pending", components: ["Hero"] }];
    s.plan({ pages: page }, [s.row("Hero", "page", { status: "done" })]);
    commit(s.work, { red: "" });
    await s.run((o) => {
      git(o.cwd, "rm", "-q", "red");
      return commit(o.cwd, { "b.ts": "x" });
    });
    // As if killed after its push: nothing after the builder's start is on record, and no PR was opened.
    const log = join(s.dir, "events.jsonl");
    const lines = readFileSync(log, "utf8").split("\n");
    const cut = lines.findIndex((l) => l.includes('"port-end"') && l.includes('"builder"'));
    expect(cut).toBeGreaterThan(0);
    writeFileSync(log, `${lines.slice(0, cut).join("\n")}\n`);
    s.prs.length = 0;
    const fixed = s.tipOf(s.batch());
    expect(s.at(s.batch(), "red")).toBeNull();

    await s.run(() => OK);
    expect(s.seen).toHaveLength(1);
    expect(s.ends("builder").at(-1)).toMatchObject({ outcome: "lost", sha: fixed });
    expect(s.ends("build").at(-1)).toMatchObject({ sha: fixed, outcome: "ok" });
    expect(s.prs).toMatchObject([{ branch: s.batch(), title: "fix: make the build pass" }]);
  });

  it("fixes a target that a merge broke, in a PR of its own", async () => {
    const page = [{ path: "/", kind: "home", status: "pending", components: ["Hero"] }];
    s.plan({ pages: page }, [s.row("Hero", "page", { status: "done" })]);
    commit(s.work, { red: "" });
    await s.run((o) => {
      git(o.cwd, "rm", "-q", "red");
      return commit(o.cwd, { "b.ts": "x" });
    });
    expect(s.prs).toMatchObject([{ branch: s.batch(), title: "fix: make the build pass" }]);
    expect(s.at("trunk", "red")).toBe("");
    git(s.work, "fetch", "-q");
    git(s.work, "merge", "-q", `origin/${s.batch()}`);
    git(s.work, "push", "-q", "origin", "trunk");
    (s.prs[0] as { state: string }).state = "merged";
    expect(await s.run(good)).toMatchObject({ end: "stop", why: "ported" });
  });
});

describe("a tree that does not pass its gates before the first port", () => {
  const RED = "test ! -e broken";
  const isBuilder = (o: { component: string }) => o.component === "undefined";
  /** The trunk as a transpiler leaves it: a gate fails before anything is ported. */
  const redTrunk = () => commit(s.work, { broken: "" });
  const treeOf = (ref: string) => git(s.remote, "rev-parse", `${ref}^{tree}`);
  const gateRuns = () => s.events("port-gates");

  it("lands each port, says which gates could not judge it, and the PR waits for every gate", async () => {
    redTrunk();
    s.only("Hero", "Card");
    const base = treeOf("trunk");
    await s.run((o) => {
      if (!isBuilder(o)) return good(o);
      git(o.cwd, "rm", "-q", "broken");
      return commit(o.cwd, {});
    });
    expect(s.ends("land").map((e) => e.outcome)).toEqual(["ok", "ok"]);
    expect(s.ends("land").map((e) => e.redBefore)).toEqual([[RED], [RED]]);
    expect(s.status()).toEqual({ Hero: "done", Card: "done" });
    // Two porters and one builder: nobody was sent again for a gate that was red before them.
    expect(s.seen.map((x) => x.component).sort()).toEqual(["Card", "Hero", "undefined"]);
    // The base is asked once; the second port's base is the tree the first landing was judged on.
    expect(gateRuns().length).toBeGreaterThan(0);
    expect(gateRuns().filter((e) => e.tree === base)).toHaveLength(1);
    // The build passed and the gate did not: that is red, and the builder got the gate's name.
    expect(s.ends("build").map((e) => e.outcome)).toEqual(["rejected", "ok"]);
    expect(s.seen.find(isBuilder)?.prompt).toContain(
      `The build passed; the gate \`${RED}\` exited 1`,
    );
    expect(s.seen.find(isBuilder)?.prompt).toContain(`gates: ${JSON.stringify([RED])}`);
    expect(s.prs).toHaveLength(1);
    expect(s.prs[0]?.body).toContain("passes its gates");
    expect(s.prs[0]?.body).toMatch(/could not judge it:\n\n- Hero \(`test ! -e broken`\)\n- Card/);
  });

  it("still rejects a port that turns a gate red that was green", async () => {
    s.cleanup();
    s = store({ conventions: { packageManager: "bun", gates: [RED, "test ! -e worse"] } });
    redTrunk();
    s.only("Hero");
    await s.run((o) => {
      if (isBuilder(o)) {
        git(o.cwd, "rm", "-q", "broken");
        return commit(o.cwd, {});
      }
      if (s.seen.length === 1) return commit(o.cwd, { [o.file]: "x", worse: "" });
      git(o.cwd, "rm", "-q", "worse");
      return good(o);
    });
    const lands = s.ends("land");
    expect(lands.map((e) => e.outcome)).toEqual(["rejected", "ok"]);
    expect(lands[0]?.reason).toContain("`test ! -e worse` exited 1 and passed before this port");
    expect(lands[0]?.reason).not.toContain(RED);
    expect(lands[1]?.redBefore).toEqual([RED]);
    expect(s.at(s.batch(), "worse")).toBeNull();
  });

  it("killed after the gates judged it, it lands once and does not run them again", async () => {
    redTrunk();
    s.only("Hero");
    // No builder fixes anything: the run ends on the build's question, after the landing.
    await s.run((o) => (isBuilder(o) ? OK : good(o)));
    const landed = s.ends("land")[0];
    expect(landed).toMatchObject({ outcome: "ok", redBefore: [RED] });
    const judged = gateRuns().filter((e) => e.id === landed?.id);
    expect(judged).toHaveLength(2);
    // As if it died before its push: the batch's branch is where it was, and neither the plan nor an end says
    // it landed. What the gates said is on record.
    const log = join(s.dir, "events.jsonl");
    const lines = readFileSync(log, "utf8").split("\n");
    const cut = lines.findIndex((l) => l.includes('"port-end"') && l.includes('"land"'));
    writeFileSync(
      log,
      `${lines.filter((l, i) => i < cut || l.includes('"port-gates"')).join("\n")}\n`,
    );
    git(s.remote, "update-ref", `refs/heads/${s.batch()}`, git(s.remote, "rev-parse", "trunk"));
    const plan = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
    for (const c of plan.components) c.status = "pending";
    s.put("migration-plan.json", plan);

    await s.run((o) => (isBuilder(o) ? OK : good(o)));
    expect(s.seen.filter((x) => !isBuilder(x)).length).toBe(1);
    const lands = s.ends("land");
    expect(lands.map((e) => e.outcome)).toEqual(["lost", "ok"]);
    expect(gateRuns().filter((e) => e.id === lands[1]?.id)).toHaveLength(0);
    expect(git(s.remote, "log", "--merges", "--format=%s", s.batch()).split("\n")).toEqual([
      "port: Hero",
    ]);
  });
});

describe("gates that read what an earlier one writes", () => {
  const GEN = "echo x > gen.txt";
  const READ = "test -e gen.txt && test ! -e worse";
  const treeOf = (ref: string) => git(s.remote, "rev-parse", `${ref}^{tree}`);

  it("judges a port on the base with every gate in order, not the red one alone", async () => {
    s.cleanup();
    s = store({ conventions: { packageManager: "bun", gates: [GEN, READ] } });
    // What the rule before recorded for this base: the second gate alone, red because the first had not run.
    // Read back, it would excuse the port; it is not reused.
    const old = { type: "port-gates", tree: treeOf("trunk"), gates: [{ gate: READ, exit: 1 }] };
    writeFileSync(
      join(s.dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", ...old })}\n`,
      { flag: "a" },
    );
    s.only("Hero");
    await s.run((o) => {
      if (s.seen.length === 1) return commit(o.cwd, { [o.file]: "x", worse: "" });
      git(o.cwd, "rm", "-q", "worse");
      return good(o);
    });
    const lands = s.ends("land");
    expect(lands.map((e) => e.outcome)).toEqual(["rejected", "ok"]);
    expect(lands[0]?.reason).toContain(`\`${READ}\` exited 1 and passed before this port`);
    expect(lands.map((e) => e.redBefore)).toEqual([undefined, undefined]);
    expect(s.at(s.batch(), "worse")).toBeNull();
    // Each run of the gates ran both, in order, and says so.
    const runs = s.events("port-gates").filter((e) => e.full === true);
    expect(runs.length).toBeGreaterThan(0);
    for (const e of runs)
      expect((e.gates as { gate: string }[]).map((x) => x.gate)).toEqual([GEN, READ]);
  });
});

describe("the gates' exits", () => {
  const run = (gates: string[], nonce = "n0nce") =>
    readGates(
      (() => {
        try {
          return execFileSync("sh", ["-c", gateScript(gates, nonce)], { encoding: "utf8" });
        } catch (e) {
          return String((e as { stdout?: string }).stdout ?? "");
        }
      })(),
      gates,
      nonce,
    );

  it("reads each gate's exit and output, whatever the gate prints", () => {
    const gates = ["echo one", "printf two >&2; exit 3", "printf 'no newline'; false"];
    const got = run(gates);
    expect(got.size).toBe(3);
    expect(got.get("echo one")).toEqual({ exit: 0, log: "one" });
    expect(got.get("printf two >&2; exit 3")?.exit).toBe(3);
    expect(got.get("printf two >&2; exit 3")?.log).toContain("two");
    // Output with no newline at its end does not swallow the line that says the exit.
    expect(got.get("printf 'no newline'; false")?.exit).toBe(1);
  });

  it("keeps every exit when the start of the output was cut, as a container's is", () => {
    const gates = ["echo first; exit 4", "yes long | head -n 2000", "true"];
    const out = execFileSync("sh", ["-c", gateScript(gates, "n0nce")], { encoding: "utf8" });
    // Only the tail, as a container gives back: the first gate's own line is gone.
    const tail = out.slice(-2_000);
    expect(tail).not.toContain("first");
    const got = readGates(tail, gates, "n0nce");
    expect(got.size).toBe(3);
    expect(gates.map((g) => got.get(g)?.exit)).toEqual([4, 0, 0]);
    expect(got.get("true")).toEqual({ exit: 0, log: "" });
  });

  it("has no exit for a gate the shell could not run", () => {
    const got = run(["echo fine", "echo ("]);
    expect(got.has("echo (")).toBe(false);
  });
});

describe("the real GitHub", () => {
  it("reads the newest PR of a branch, opens one, and never reads a failure as none", async () => {
    const calls: string[][] = [];
    let said = '[{"number": 7, "state": "MERGED"}]';
    setGhRunner(async (args) => {
      calls.push(args);
      return said;
    });
    const gh = portingGitHub(s.work, "acme/store");
    expect(await gh.find("parity/port-1")).toEqual({ pr: 7, state: "merged" });
    expect(calls[0]).toEqual(expect.arrayContaining(["--state", "all", "--repo", "acme/store"]));
    said = "[]";
    expect(await gh.find("parity/port-1")).toBeNull();
    said = "https://github.com/acme/store/pull/8\n";
    const pr = { branch: "parity/port-1", base: "trunk", title: "t", body: "b" };
    expect(await gh.open(pr)).toBe(8);
    said = "";
    await expect(gh.open(pr)).rejects.toThrow(/did not say/);
    await expect(gh.find("parity/port-1")).rejects.toThrow();
    setGhRunner();
  });
});

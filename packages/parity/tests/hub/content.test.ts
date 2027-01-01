import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { runContent } from "../../src/hub/content.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";
import { answerQuestion, parkQuestion, readQuestions } from "../../src/questions.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
let source: string;

function put(path: string, body: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
}
function setState(over: Record<string, unknown> = {}, autonomy: Record<string, unknown> = {}) {
  put(join(r.dir, "migration.json"), {
    phase: "content",
    autonomy: {
      ...{ mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z", decisions: "owner" },
      authorized: ["cms-write"],
      ...autonomy,
    },
    source: { repo: source, kind: "deco-fresh" },
    target: { platform: "faststore-v4", repo: "acme/store", dir: r.work, branch: "trunk" },
    ...over,
  });
}
const PAGES = [
  { path: "/", kind: "home", status: "pending" },
  { path: "/about", kind: "other", status: "pending" },
  // A product page: the source has no decofile page for it.
  { path: "/shoe/p", kind: "pdp", status: "pending" },
  { path: "/old", kind: "other", status: "skipped" },
];

beforeEach(() => {
  r = rig("trunk", "trunk");
  source = join(r.path, "source");
  for (const name of ["home", "about"])
    put(join(source, ".deco/blocks", `pages-${name}.json`), { path: `/${name}`, sections: [] });
  put(join(r.dir, "source-project.json"), {
    components: {},
    tokenFiles: [],
    notes: [],
    totals: { components: 0, pages: 2 },
    pages: [
      ...[{ path: "/", file: ".deco/blocks/pages-home.json" }],
      { path: "/about", file: ".deco/blocks/pages-about.json" },
    ].map((p) => ({
      ...p,
      name: p.path,
      sections: [{ type: "site/sections/Hero.tsx", propKeys: ["title", "subtitle"] }],
      sectionsTruncated: false,
    })),
  });
  put(join(r.dir, "migration-plan.json"), {
    url: "https://shop.example.com",
    source: { kind: "deco-fresh", label: "deco", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: PAGES,
    components: [],
  });
  setState();
});
afterEach(() => r.cleanup());

const ENTRY: Record<string, string> = { "/": "e-home", "/about": "e-about" };
/** `push` on a branch answers `rendered.ok: null`: only `main` is on the data plane it checks. */
const result = (over: Record<string, unknown> = {}) =>
  `PARITY_RESULT: ${JSON.stringify({ refsUsed: [], ok: true, entry: null, contentType: "landingPage", commit: "c-1", rendered: null, login: false, mapping: [], signal: "2 sections written", blocked: null, ...over })}`;
const pageOf = (prompt: string) => /the page (\S+), as one entry/.exec(prompt)?.[1] ?? "?";

/** An entry in the authoring shape: leaves behind a locale switch, sections as a keyed collection. */
const entry = (slug: unknown, ...keys: string[]) => ({
  slug: { $fnType: "switch", varyByKeys: ["locale"], cases: null, defaultCase: slug },
  sections: {
    $fnType: "array",
    values: Object.fromEntries(keys.map((k, i) => [i, { $componentKey: k, $position: i }])),
  },
});

/** A scripted `parity cms`, and an agent that writes the entry of the page it is sent to. */
function cms(
  o: {
    whoami?: number;
    listed?: string[];
    /** The pulled entry's `data`, by id: over the default, the page's own slug and the source's one section. */
    data?: Record<string, unknown>;
    answer?: (page: string, input: DispatchInput) => string | Partial<DispatchResult>;
  } = {},
) {
  const calls: string[] = [];
  const order: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    order.push(args.slice(0, 2).join(" "));
    const ok = (v: unknown) => ({ exit: 0, out: JSON.stringify(v), err: "" });
    if (args[0] === "whoami")
      return o.whoami
        ? { exit: o.whoami, out: "", err: "logged out: run vtex-cms login acme" }
        : ok({});
    if (args[0] === "export")
      return ok({ dir: "vtex-cms-output/export/main-1", exported: 9, failed: [] });
    if (args[0] === "branch" && args[1] === "ls") return ok([{ id: "main", name: "main" }]);
    if (args[0] === "branch" && args[1] === "create") return ok({ id: "b-1", name: args[2] });
    if (args[0] === "status")
      return ok({
        entries: (o.listed ?? Object.values(ENTRY)).map((id) => ({
          ...{ id, tag: "changed", contentTypeId: "landingPage" },
        })),
      });
    if (args[0] === "pull") {
      const at = (flag: string) => args[args.indexOf(flag) + 1] as string;
      const id = at("--entry");
      const slug = Object.keys(ENTRY).find((p) => ENTRY[p] === id);
      put(at("--out"), { entryId: id, data: o.data?.[id] ?? entry(slug, "Hero") });
      return ok({ out: at("--out"), sections: 1 });
    }
    return { exit: 1, out: "", err: `unscripted: ${args.join(" ")}` };
  };
  const seen: DispatchInput[] = [];
  const dispatch = vi.fn(async (input: DispatchInput) => {
    seen.push(input);
    const page = pageOf(input.prompt);
    order.push(`dispatch ${page}`);
    const a = o.answer?.(page, input) ?? result({ entry: ENTRY[page] });
    return {
      ...{ status: "done", dispatchId: `d-${seen.length}`, sessionId: null },
      ...{ costUsd: 0, stepsLost: 0 },
      ...(typeof a === "string" ? { text: a } : a),
    } as DispatchResult;
  });
  return { calls, order, seen, dispatch, deps: { env: process.env, dispatch, cms: run } };
}
const run = (c: ReturnType<typeof cms>) => runContent({ dir: r.dir }, c.deps);
const json = (f: string) => JSON.parse(readFileSync(join(r.dir, f), "utf8"));
const statuses = () => json("migration-plan.json").pages.map((p: { status: string }) => p.status);
const pageEvents = () => readEvents(r.dir).filter((e) => e.type === "content-page");

describe("the content phase", () => {
  it("snapshots, opens one branch, writes one entry per dispatch, reads each back", async () => {
    const c = cms();
    const out = await run(c);
    expect(out).toMatchObject({
      status: "written",
      written: ["/", "/about"],
      failed: [],
      unsourced: ["/shoe/p"],
    });
    // The snapshot before the branch, the branch before the first write, and a read back after each.
    expect(c.order).toEqual([
      ...["whoami --json", "export --branch", "branch ls", "branch create"],
      ...["dispatch /", "status --branch", "pull --content-type"],
      ...["dispatch /about", "status --branch", "pull --content-type"],
    ]);
    expect(c.calls).toContain("export --branch main --json");
    expect(c.calls.filter((x) => x.startsWith("status")).every((x) => x.includes("b-1"))).toBe(
      true,
    );
    expect(json("migration.json").cms).toEqual({
      snapshot: join(dirname(r.dir), "vtex-cms-output/export/main-1"),
      branchId: "b-1",
    });
    expect(c.seen).toHaveLength(2);
    const prompt = c.seen[0]?.prompt ?? "";
    expect(c.seen[0]?.agent).toBe("cms-writer");
    expect(prompt).toContain("`b-1`");
    expect(prompt).toContain(join(source, ".deco/blocks/pages-home.json"));
    expect(prompt).toContain("site/sections/Hero.tsx (title, subtitle)");
    expect(prompt).toContain("It is `owner`");
    // Written pages keep their status for the page loop to measure; the one with no source is left code.
    expect(statuses()).toEqual(["pending", "pending", "code", "skipped"]);
    expect(readEvents(r.dir).at(-1)).toMatchObject({ type: "content-end", status: "written" });
    expect(git(r.work, "worktree", "list").split("\n")).toHaveLength(1);

    // Resumed: nothing is taken, created or written again.
    const again = cms();
    expect(await run(again)).toMatchObject({ status: "written", written: ["/", "/about"] });
    expect(again.dispatch).not.toHaveBeenCalled();
    expect(again.calls).toEqual(["whoami --json"]);
  });

  it("leaves a page of a later slice alone: its sections are not in the target yet (#1078)", async () => {
    const plan = json("migration-plan.json");
    plan.pages.find((p: { path: string }) => p.path === "/about").components = ["Text"];
    plan.components = [{ name: "Text", role: "Text", scope: "page", status: "pending" }];
    put(join(r.dir, "migration-plan.json"), plan);
    emitEvent(r.dir, "phase-change", { phase: "porting", slice: ["/"] });
    expect(await run(cms())).toMatchObject({ status: "written", written: ["/"] });
    // Its slice is open: written in this one, and `/` is not written again.
    emitEvent(r.dir, "phase-change", { phase: "porting", slice: ["/about"] });
    const next = cms();
    await run(next);
    expect(next.seen.map((i) => pageOf(i.prompt))).toEqual(["/about"]);
  });

  it("is skipped, with why, when the target keeps its content in the repository", async () => {
    setState({
      target: { platform: "tanstack-deco", repo: "acme/store", dir: r.work, branch: "trunk" },
    });
    const c = cms();
    const out = await run(c);
    expect(out).toMatchObject({ status: "skipped" });
    expect(out.status === "skipped" && out.reason).toContain(
      "tanstack-deco keeps its content in the repository",
    );
    expect(c.calls).toEqual([]);
    expect(c.dispatch).not.toHaveBeenCalled();
  });

  it("is skipped when the intake opted out of the content", async () => {
    setState({ siteProfile: "commerce" });
    put(join(r.dir, "intake.json"), { scope: { cmsContent: false } });
    const c = cms();
    const out = await run(c);
    expect(out).toMatchObject({ status: "skipped" });
    expect(out.status === "skipped" && out.reason).toContain("scope.cmsContent is false");
    expect(c.calls).toEqual([]);
  });

  it("with no source to read, says so, leaves the pages code and is never written", async () => {
    setState({ source: { kind: "live-only", confirmed: "live-only" } });
    const c = cms();
    const out = await run(c);
    expect(out.status).toBe("unsourced");
    expect(out.status === "unsourced" && out.reason).toContain("the pages stay code");
    expect(statuses()).toEqual(["code", "code", "code", "skipped"]);
    expect(c.calls).toEqual([]);
    expect(c.dispatch).not.toHaveBeenCalled();
  });

  it("asks once before writing what the contract does not authorise, and writes after a yes", async () => {
    setState({}, { authorized: [] });
    const c = cms();
    const out = await run(c);
    expect(out).toMatchObject({ status: "waiting" });
    expect(c.calls).toEqual([]);
    expect(await run(c)).toMatchObject({ status: "waiting" });
    const asked = readQuestions(r.dir).filter((q) => q.blocks === "content: cms-write");
    expect(asked).toHaveLength(1);
    answerQuestion(r.dir, asked[0]?.id as string, "write", { by: "owner" });
    expect(await run(c)).toMatchObject({ status: "written", written: ["/", "/about"] });
  });

  it("parks one question for a login, whether the CMS says it first or an agent does", async () => {
    const c = cms({ whoami: 1 });
    expect(await run(c)).toMatchObject({ status: "waiting" });
    expect(c.calls).toEqual(["whoami --json"]);
    expect(c.dispatch).not.toHaveBeenCalled();
    let asked = readQuestions(r.dir).filter((q) => q.blocks === "content: cms login");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.question).toContain("vtex-cms login acme");
    answerQuestion(r.dir, asked[0]?.id as string, "retry", { by: "owner" });

    const mid = cms({
      answer: () =>
        result({ ok: false, entry: null, commit: null, login: true, blocked: "session expired" }),
    });
    expect(await run(mid)).toMatchObject({ status: "waiting" });
    // The first page's agent said it: the second is not sent into the same wall.
    expect(mid.seen).toHaveLength(1);
    asked = readQuestions(r.dir).filter((q) => q.blocks === "content: cms login");
    expect(asked.filter((q) => q.status === "open")).toHaveLength(1);
  });

  it("parks the mapping of one page for the owner, and the other pages go on", async () => {
    const mapping = [{ from: "Hero.subtitle", to: "Hero.caption", why: "renamed in the port" }];
    const c = cms({
      answer: (page) =>
        page === "/"
          ? result({
              ok: false,
              entry: null,
              commit: null,
              mapping,
              blocked: "the field mapping needs the owner",
            })
          : result({ entry: ENTRY[page] }),
    });
    const out = await run(c);
    expect(out).toMatchObject({ status: "waiting" });
    expect(pageEvents().map((e) => [e.page, e.status])).toEqual([
      ["/", "held"],
      ["/about", "written"],
    ]);
    expect(statuses()).toEqual(["code", "pending", "code", "skipped"]);
    const [q] = readQuestions(r.dir).filter((x) => x.blocks === "content: mapping /");
    expect(q?.question).toContain("Hero.subtitle → Hero.caption");

    // Still open: nobody is sent again.
    const idle = cms();
    expect(await run(idle)).toMatchObject({ status: "waiting", questionId: q?.id });
    expect(idle.dispatch).not.toHaveBeenCalled();

    answerQuestion(r.dir, q?.id as string, "write", { by: "owner" });
    const after = cms();
    expect(await run(after)).toMatchObject({ status: "written", written: ["/", "/about"] });
    expect(after.seen.map((s) => pageOf(s.prompt))).toEqual(["/"]);
    expect(after.seen[0]?.prompt).toContain(`The owner approved the mapping asked in ${q?.id}`);
  });

  it("parks an owner's mapping that the agent wrote anyway: the page is held, never written", async () => {
    const mapping = [{ from: "Hero.subtitle", to: "Hero.caption", why: "renamed in the port" }];
    const c = cms({
      answer: (page) => result({ entry: ENTRY[page], mapping: page === "/" ? mapping : [] }),
    });
    expect(await run(c)).toMatchObject({ status: "waiting" });
    expect(pageEvents().map((e) => [e.page, e.status, e.entry])).toEqual([
      ["/", "held", "e-home"],
      ["/about", "written", "e-about"],
    ]);
    const [q] = readQuestions(r.dir).filter((x) => x.blocks === "content: mapping /");
    // The owner is told that it is on the branch already: a "leave" does not take it back.
    expect(q?.question).toContain("already on the branch b-1 (entry e-home, commit c-1)");
    expect(readEvents(r.dir).filter((e) => e.type === "decision")).toEqual([]);
  });

  it("asks about a long mapping whole: a question that cannot be parked would fail every retry", async () => {
    const mapping = Array.from({ length: 60 }, (_, i) => ({
      ...{ from: `Hero.field${i}`, to: `Hero.renamed${i}` },
      why: "the port renamed this field to the name the target's schema uses",
    }));
    const c = cms({
      answer: (page) =>
        page === "/"
          ? result({ ok: false, entry: null, commit: null, mapping })
          : result({ entry: ENTRY[page] }),
    });
    expect((await run(c)).status).not.toBe("failed");
    const [q] = readQuestions(r.dir).filter((x) => x.blocks === "content: mapping /");
    expect(q?.question?.length).toBeGreaterThan(2000);
    expect(q?.question).toContain("Hero.field59");
  });

  it("leaves the page code when the owner declines its mapping", async () => {
    const mapping = [{ from: "Hero.subtitle", to: null, why: "dropped as as-is" }];
    const c = cms({
      answer: (page) =>
        page === "/"
          ? result({ ok: false, entry: null, commit: null, mapping })
          : result({ entry: ENTRY[page] }),
    });
    await run(c);
    const [q] = readQuestions(r.dir).filter((x) => x.blocks === "content: mapping /");
    answerQuestion(r.dir, q?.id as string, "leave", { by: "owner" });
    const after = cms();
    expect(await run(after)).toMatchObject({
      status: "written",
      written: ["/about"],
      declined: ["/"],
    });
    expect(after.dispatch).not.toHaveBeenCalled();
  });

  it("with delegated decisions, writes the conservative mapping and logs each as delegated", async () => {
    setState({}, { decisions: "delegated" });
    const mapping = [{ from: "Hero.subtitle", to: "Hero.caption", why: "the nearest field" }];
    const c = cms({
      answer: (page) => result({ entry: ENTRY[page], mapping: page === "/" ? mapping : [] }),
    });
    expect(await run(c)).toMatchObject({ status: "written", written: ["/", "/about"] });
    expect(c.seen[0]?.prompt).toContain("It is `delegated`");
    expect(readEvents(r.dir).filter((e) => e.type === "decision")).toEqual([
      expect.objectContaining({
        ...{ surface: "content", page: "/", delegated: true },
        decision: "Hero.subtitle → Hero.caption",
      }),
    ]);
    expect(readQuestions(r.dir)).toEqual([]);
  });

  it("leaves a page code with the reason when its entry is not verified, and fails when none is", async () => {
    // "/" renders nothing; "/about" says written and is not on the branch.
    const c = cms({
      listed: [],
      answer: (page) => result({ entry: ENTRY[page], rendered: page === "/" ? false : null }),
    });
    const out = await run(c);
    expect(out.status).toBe("failed");
    expect(pageEvents().map((e) => [e.page, e.status, e.reason])).toEqual([
      ["/", "failed", expect.stringContaining("renders nothing")],
      ["/about", "failed", expect.stringContaining("does not list it as new or changed")],
    ]);
    expect(statuses()).toEqual(["code", "code", "code", "skipped"]);
    await run(cms({ listed: [] }));
    // Two failures of a page and it is not sent again.
    const third = cms();
    expect(await run(third)).toMatchObject({ status: "failed" });
    expect(third.dispatch).not.toHaveBeenCalled();
    // Until the person the router asks says to try again: then it is, with its two tries back.
    const q = parkQuestion(r.dir, {
      code: "agent",
      ...{
        kind: "hard-stop",
        phase: "run",
        question: "content failed twice",
        blocks: "run: content",
      },
      ...{ options: ["retry", "stop"], applied: "blocked" },
    });
    answerQuestion(r.dir, (q.ok && q.value.id) || "", "retry", { by: "owner" });
    expect(await run(cms())).toMatchObject({ status: "written", written: ["/", "/about"] });
  });

  describe("a page with no entry in the CMS", () => {
    const none = () => result({ ok: false, entry: null, commit: null, blocked: "no entry" });
    const asked = () =>
      readQuestions(r.dir).filter((q) => q.blocks === "content: create the missing entries");

    it("asks once for all of them, and creates only after the owner's yes", async () => {
      const c = cms({ answer: none });
      const out = await run(c);
      expect(out).toMatchObject({ status: "waiting" });
      expect(c.seen.map((s) => s.cmsCreate)).toEqual([undefined, undefined]);
      expect(asked()).toHaveLength(1);
      expect(asked()[0]).toMatchObject({ routes: ["/", "/about"], options: ["create", "leave"] });
      expect(asked()[0]?.question).toContain("/, /about");
      expect(asked()[0]?.question).toContain("on main");
      expect(pageEvents().map((e) => [e.page, e.status])).toEqual([
        ["/", "held"],
        ["/about", "held"],
      ]);
      expect(statuses()).toEqual(["code", "code", "code", "skipped"]);

      // Still open: nobody is sent, and it is not asked twice.
      const idle = cms();
      expect(await run(idle)).toMatchObject({ status: "waiting", questionId: asked()[0]?.id });
      expect(idle.dispatch).not.toHaveBeenCalled();
      expect(asked()).toHaveLength(1);

      answerQuestion(r.dir, asked()[0]?.id as string, "create", { by: "owner" });
      const after = cms();
      expect(await run(after)).toMatchObject({ status: "written", written: ["/", "/about"] });
      expect(after.seen.map((s) => s.cmsCreate)).toEqual(["/", "/about"]);
      expect(after.seen[1]?.prompt).toContain(
        `The owner approved creating this page's entry in ${asked()[0]?.id}`,
      );
      expect(after.seen[1]?.prompt).toContain("--slug '/about'");
    });

    it("leaves them code when the owner says so", async () => {
      await run(cms({ answer: none }));
      answerQuestion(r.dir, asked()[0]?.id as string, "leave", { by: "owner" });
      const after = cms();
      expect(await run(after)).toMatchObject({ status: "skipped" });
      expect(after.dispatch).not.toHaveBeenCalled();
      expect(pageEvents().at(-1)).toMatchObject({ page: "/about", status: "declined" });
    });

    it("does not ask again for a page it was told to create", async () => {
      await run(cms({ answer: none }));
      answerQuestion(r.dir, asked()[0]?.id as string, "create", { by: "owner" });
      expect(await run(cms({ answer: none }))).toMatchObject({ status: "failed" });
      expect(asked()).toHaveLength(1);
    });

    it("after an approved create, the mapping question names the entry left on main, and leave keeps it", async () => {
      await run(cms({ answer: none }));
      answerQuestion(r.dir, asked()[0]?.id as string, "create", { by: "owner" });
      const mapping = Array.from({ length: 5 }, (_, i) => ({
        from: `Hero.subtitle${i}`,
        to: `Hero.caption${i}`,
        why: "renamed in the port, with a reason long enough to fill a chat line",
      }));
      const mapped = (page: string) =>
        result({
          ok: false,
          entry: `new-${page.length}`,
          commit: null,
          mapping,
          blocked: "the field mapping needs the owner",
        });
      expect(await run(cms({ answer: mapped }))).toMatchObject({ status: "waiting" });
      const [q] = readQuestions(r.dir).filter((x) => x.blocks === "content: mapping /");
      expect(q?.question).toContain(
        `The entry new-1 was created for this page as approved in ${asked()[0]?.id}`,
      );
      expect(q?.question).toContain("exists on main now, empty and with no route");
      expect(q?.question).toContain("parity cms rm --entry new-1 --yes");
      // The chat shows 400 characters of a question and the notification 280: the consequence comes before the list.
      expect(q?.question?.slice(0, 280)).toContain("exists on main now");
      expect(q?.question?.startsWith("5 field mapping(s) of / ")).toBe(true);

      answerQuestion(r.dir, q?.id as string, "leave", { by: "owner" });
      await run(cms({ answer: mapped }));
      expect(
        pageEvents()
          .filter((e) => e.page === "/")
          .at(-1),
      ).toMatchObject({
        ...{ status: "declined", entry: "new-1" },
        reason: expect.stringContaining("the entry new-1 is left as it is"),
      });
    });

    it("asks about a page whose run ended before the question was parked", async () => {
      emitEvent(r.dir, "content-page", { page: "/", status: "held", noEntry: true, reason: "x" });
      const c = cms();
      expect(await run(c)).toMatchObject({ status: "waiting" });
      expect(c.seen.map((s) => pageOf(s.prompt))).toEqual(["/about"]);
      expect(asked()[0]).toMatchObject({ routes: ["/"] });
    });
  });

  describe("the entry pulled back from the branch", () => {
    const about = () => pageEvents().find((e) => e.page === "/about");
    /** The sections the target's code declares for a landing page. */
    const declare = (...keys: string[]) => {
      put(
        join(r.work, "cms/faststore/pages/cms_content_type__landingPage.jsonc"),
        `{ "$extends": ["#/components/base-page-template"], "properties": { "sections": { "items": { "anyOf": [
          ${keys.map((k) => `{ "$ref": "#/components/${k}" },`).join("\n")} ] } } } }`,
      );
      git(r.work, "add", ".");
      git(r.work, "commit", "-qm", "schema");
      git(r.work, "push", "-q", "origin", "HEAD:trunk");
    };
    const source = (...types: string[]) => {
      const p = json("source-project.json");
      p.pages[1].sections = types.map((type) => ({ type, propKeys: [] }));
      put(join(r.dir, "source-project.json"), p);
    };

    it("fails the page when the entry answers another slug, has no section, or lacks one", async () => {
      declare("Hero", "FaqList");
      source("site/sections/Hero.tsx", "site/sections/Content/FaqList.tsx");
      for (const [data, why] of [
        [entry("/contact", "Hero", "FaqList"), "answers /contact, not /about"],
        [entry("", "Hero", "FaqList"), "has no slug"],
        [entry("/about"), "has no section"],
        [entry("/about", "Hero"), "lacks FaqList"],
      ] as const) {
        emitEvent(r.dir, "content-page", { page: "/", status: "written", entry: "e-home" });
        const from = pageEvents().length;
        await run(cms({ data: { "e-about": data } }));
        expect(pageEvents()[from], why).toMatchObject({
          ...{ page: "/about", status: "failed", entry: "e-about" },
          reason: expect.stringContaining(why),
        });
        put(join(r.dir, "events.jsonl"), "");
      }
    });

    it("fails the page when the entry cannot be pulled", async () => {
      const c = cms();
      const all = c.deps.cms;
      c.deps.cms = async (args) =>
        args[0] === "pull" ? { exit: 1, out: "", err: "socket hang up" } : all(args);
      expect(await run(c)).toMatchObject({ status: "failed" });
      expect(about()?.reason).toContain("socket hang up");
    });

    it("takes a slug with another case, slash or locale, and sections in the flat shape", async () => {
      declare("Hero");
      for (const slug of [
        "/About/",
        "about",
        { $fnType: "switch", defaultCase: "/sobre", cases: [{ value: "/about" }] },
      ]) {
        const data = { slug, sections: [{ $componentKey: "hero" }] };
        await run(cms({ data: { "e-about": data } }));
        expect(about(), JSON.stringify(slug)).toMatchObject({ status: "written" });
        put(join(r.dir, "events.jsonl"), "");
      }
    });

    it("does not miss a section a mapping moved, or one the target does not declare, and says so", async () => {
      setState({}, { decisions: "delegated" });
      declare("Hero", "BannerFull", "Shelf", "Carousel");
      source(
        "site/sections/Hero.tsx",
        "site/sections/Shelf.tsx",
        "site/sections/BannerFull.tsx",
        // The global header: no entry of this content type can hold it.
        "site/sections/Header/Header.tsx",
        "website/sections/Rendering/Lazy.tsx",
      );
      const mapping = [
        { from: "Shelf", to: "Carousel", why: "ported under another name" },
        { from: "BannerFull.href", to: "Hero.link", why: "merged into the hero" },
      ];
      const c = cms({
        data: { "e-about": entry("/about", "Hero", "Carousel") },
        answer: (page) => result({ entry: ENTRY[page], mapping: page === "/about" ? mapping : [] }),
      });
      expect(await run(c)).toMatchObject({ status: "written", written: ["/", "/about"] });
      expect(about()?.unchecked).toEqual([
        ...["section Shelf", "section BannerFull", "section Header", "section Lazy"],
        "rendering",
      ]);
    });

    it("counts a section the source has several times: one of four shelves is not written", async () => {
      declare("Hero", "Shelf");
      source("site/sections/Hero.tsx", ...Array(4).fill("site/sections/Shelf.tsx"));
      await run(cms({ data: { "e-about": entry("/about", "Hero", "Shelf") } }));
      expect(about()).toMatchObject({ status: "failed" });
      expect(about()?.reason).toContain("has 1 of 4 Shelf");
      // All four there: written.
      put(join(r.dir, "events.jsonl"), "");
      const four = entry("/about", "Hero", "Shelf", "Shelf", "Shelf", "Shelf");
      await run(cms({ data: { "e-about": four } }));
      expect(about()).toMatchObject({ status: "written" });
    });

    it("does not fail fewer repeats of a section the target does not declare, or one a mapping moved", async () => {
      setState({}, { decisions: "delegated" });
      declare("Hero", "Carousel");
      source(
        "site/sections/Hero.tsx",
        ...Array(3).fill("site/sections/Shelf.tsx"),
        ...Array(2).fill("site/sections/Banner.tsx"),
      );
      const mapping = [{ from: "Shelf", to: "Carousel", why: "ported under another name" }];
      // Three shelves: two under the new name and one kept under the old one hold all three.
      const c = cms({
        data: { "e-about": entry("/about", "Hero", "Carousel", "Carousel", "Shelf", "Banner") },
        answer: (page) => result({ entry: ENTRY[page], mapping: page === "/about" ? mapping : [] }),
      });
      expect(await run(c)).toMatchObject({ status: "written", written: ["/", "/about"] });
      expect(about()?.unchecked).toEqual([
        ...["section Shelf (1 of 3)", "section Banner (1 of 2)"],
        "rendering",
      ]);
    });

    it("writes a page whose sections all live outside it, and fails it when the declaration is unreadable", async () => {
      declare("Hero");
      source("site/sections/Header/Header.tsx");
      await run(cms({ data: { "e-about": entry("/about") } }));
      expect(about()).toMatchObject({ status: "written" });
      expect(about()?.unchecked).toContain("section Header");

      // Nothing tells a header kept elsewhere from a lost section: the empty entry fails.
      put(join(r.dir, "events.jsonl"), "");
      git(r.work, "rm", "-rq", "cms");
      git(r.work, "commit", "-qm", "no schema");
      git(r.work, "push", "-q", "origin", "HEAD:trunk");
      await run(cms({ data: { "e-about": entry("/about") } }));
      expect(about()).toMatchObject({ status: "failed" });
      expect(about()?.reason).toContain("has no section");
    });

    it("misses the section a mapping moved a whole section into, when the entry lacks it", async () => {
      setState({}, { decisions: "delegated" });
      declare("Hero", "Carousel");
      source("site/sections/Hero.tsx", "site/sections/Shelf.tsx");
      const mapping = [{ from: "Shelf", to: "Carousel", why: "ported under another name" }];
      const c = cms({
        data: { "e-about": entry("/about", "Hero") },
        answer: (page) => result({ entry: ENTRY[page], mapping: page === "/about" ? mapping : [] }),
      });
      await run(c);
      expect(about()).toMatchObject({ status: "failed" });
      expect(about()?.reason).toContain("lacks Carousel (Shelf moved there)");
    });

    it("counts the new name of a section a mapping moved: one Carousel for four Shelf fails", async () => {
      setState({}, { decisions: "delegated" });
      declare("Hero", "Carousel");
      source("site/sections/Hero.tsx", ...Array(4).fill("site/sections/Shelf.tsx"));
      const mapping = [{ from: "Shelf", to: "Carousel", why: "ported under another name" }];
      const answer = (page: string) =>
        result({ entry: ENTRY[page], mapping: page === "/about" ? mapping : [] });
      await run(cms({ data: { "e-about": entry("/about", "Hero", "Carousel") }, answer }));
      expect(about()).toMatchObject({ status: "failed" });
      expect(about()?.reason).toContain("has 1 of 4 Carousel (Shelf moved there)");

      // More of the new name than the source had of the old one (a target that splits a shelf): written.
      put(join(r.dir, "events.jsonl"), "");
      const five = entry("/about", "Hero", ...Array(5).fill("Carousel"));
      await run(cms({ data: { "e-about": five }, answer }));
      expect(about()).toMatchObject({ status: "written" });
      expect(about()?.unchecked).toEqual(["section Shelf", "rendering"]);
    });

    it("does not fail two source sections joined in one: it says the numbers instead", async () => {
      setState({}, { decisions: "delegated" });
      declare("Hero", "Carousel");
      source("site/sections/Hero.tsx", "site/sections/Shelf.tsx", "site/sections/ProductList.tsx");
      const mapping = [
        { from: "Shelf", to: "Carousel", why: "joined into one carousel" },
        { from: "ProductList", to: "Carousel", why: "joined into one carousel" },
      ];
      const c = cms({
        data: { "e-about": entry("/about", "Hero", "Carousel") },
        answer: (page) => result({ entry: ENTRY[page], mapping: page === "/about" ? mapping : [] }),
      });
      expect(await run(c)).toMatchObject({ status: "written", written: ["/", "/about"] });
      expect(about()?.unchecked).toEqual([
        ...[
          "section Shelf",
          "section ProductList",
          "section Shelf + ProductList → Carousel (1 of 2)",
        ],
        "rendering",
      ]);
    });

    it("writes two equal sections joined in one when the owner, told how many there are, approved it", async () => {
      declare("Hero", "Banner");
      source(...Array(2).fill("site/sections/Banner.tsx"));
      const mapping = [{ from: "Banner", to: "Hero", why: "one hero with two slides" }];
      const c = cms({
        data: { "e-about": entry("/about", "Hero") },
        answer: (page) => result({ entry: ENTRY[page], mapping: page === "/about" ? mapping : [] }),
      });
      await run(c);
      const q = readQuestions(r.dir).find((x) => x.question?.includes("Banner → Hero"));
      expect(q?.question).toContain("(one hero with two slides, 2 in the source)");
      answerQuestion(r.dir, q?.id as string, "write", { by: "owner" });
      await run(c);
      const last = pageEvents()
        .filter((e) => e.page === "/about")
        .at(-1);
      expect(last).toMatchObject({ status: "written" });
      expect(last?.unchecked).toContain("section Banner → Hero (1 of 2)");
    });

    it("says the sections past a cut source composition were not compared", async () => {
      declare("Hero");
      const p = json("source-project.json");
      p.pages[1].sectionsTruncated = true;
      put(join(r.dir, "source-project.json"), p);
      await run(cms());
      expect(about()).toMatchObject({ status: "written" });
      expect(about()?.unchecked).toContain("sections after the first 1");
    });

    it("still misses a section of which a mapping moved only a field inside it", async () => {
      setState({}, { decisions: "delegated" });
      declare("Hero", "Shelf");
      source("site/sections/Hero.tsx", "site/sections/Shelf.tsx");
      const mapping = [{ from: "Shelf.title", to: "Shelf.heading", why: "renamed" }];
      const c = cms({ answer: (page) => result({ entry: ENTRY[page], mapping }) });
      await run(c);
      expect(about()).toMatchObject({ status: "failed" });
      expect(about()?.reason).toContain("lacks Shelf");
    });
  });

  it("does not take one entry for two pages", async () => {
    const out = await run(cms({ answer: () => result({ entry: "e-home" }) }));
    expect(out).toMatchObject({ status: "written", written: ["/"] });
    expect(pageEvents().at(-1)).toMatchObject({
      ...{ page: "/about", status: "failed" },
      reason: expect.stringContaining("already holds /"),
    });
  });

  it("writes nothing over a snapshot that missed entries", async () => {
    const c = cms();
    const all = c.deps.cms;
    c.deps.cms = async (args) =>
      args[0] === "export"
        ? { exit: 0, out: JSON.stringify({ dir: "x", exported: 8, failed: ["e-9"] }), err: "" }
        : all(args);
    expect(await run(c)).toMatchObject({ status: "failed" });
    expect(c.dispatch).not.toHaveBeenCalled();
    expect(json("migration.json").cms?.snapshot).toBeUndefined();
  });

  it("is not written when the owner declined every page", async () => {
    const mapping = [{ from: "Hero.subtitle", to: null, why: "no field" }];
    await run(cms({ answer: () => result({ ok: false, entry: null, commit: null, mapping }) }));
    const qs = readQuestions(r.dir).filter((x) => x.blocks?.startsWith("content: mapping"));
    expect(qs).toHaveLength(2);
    for (const q of qs) answerQuestion(r.dir, q.id, "leave", { by: "owner" });
    expect(await run(cms())).toMatchObject({ status: "skipped" });
  });

  it("tells every try after an earlier dispatch what that one left, and no first try", async () => {
    // Killed with no record.
    emitEvent(r.dir, "content-dispatch", { page: "/", branch: "b-1" });
    // The first page's try fails after its push; the second page's is its first.
    const c = cms({
      answer: (page) => result({ entry: ENTRY[page], rendered: page === "/" ? false : null }),
    });
    await run(c);
    expect(c.seen[0]?.prompt).toContain("An earlier dispatch for this page");
    expect(c.seen[0]?.prompt).toContain("entry none recorded, commit none recorded");
    expect(c.seen[1]?.prompt).not.toContain("An earlier dispatch");
    // It has a record now, so it was not killed, and it had pushed all the same.
    const again = cms();
    await run(again);
    expect(again.seen.map((s) => pageOf(s.prompt))).toEqual(["/"]);
    expect(again.seen[0]?.prompt).toContain("entry e-home, commit c-1");
    expect(again.seen[0]?.prompt).toContain("renders nothing");
  });

  it("ends limited on the usage limit, with when it resets", async () => {
    const c = cms({
      answer: () => ({
        status: "limited",
        limit: "usage",
        reason: "out",
        resetAt: "2027-01-01T05:00:00.000Z",
      }),
    });
    expect(await run(c)).toMatchObject({ status: "limited", resetAt: "2027-01-01T05:00:00.000Z" });
    expect(c.seen).toHaveLength(1);
    expect(pageEvents()).toEqual([]);
  });
});

describe("a live-only VTEX IO store into decofiles (faststore-deco-file)", () => {
  const run2 = (c: ReturnType<typeof cms>) => runContent({ dir: r.dir }, c.deps);
  const IMG = "https://acme.vtexassets.com/arquivos/ids/1/banner.jpg";
  function live(liveKind = "vtex-io") {
    // The migration branch on the remote, with the template's block map.
    git(r.work, "checkout", "-q", "-B", "trunk");
    put(
      join(r.work, ".deco/index.ts"),
      `export default {\n  "site/sections/Header.tsx": section("site/sections/Header.tsx"),\n  "site/sections/Footer.tsx": section("site/sections/Footer.tsx"),\n  "site/sections/RichText.tsx": section("site/sections/RichText.tsx"),\n}\n`,
    );
    git(r.work, "add", "-A");
    git(r.work, "commit", "-qm", "template");
    git(r.work, "push", "-q", "origin", "trunk");
    setState({
      source: {
        kind: "live-only",
        confirmed: "live-only",
        liveKind,
        prodUrl: "https://shop.example.com",
      },
      target: {
        ...{ platform: "faststore-deco-file", repo: "acme/store", dir: r.work },
        ...{ branch: "trunk", defaultBranch: "main" },
      },
    });
    const at = join(r.dir, "migrate", "shop.example.com");
    const b = (treePath: string, props: Record<string, unknown> | null = null) => ({
      treePath,
      blockName: treePath.split("/").at(-1)?.split("#")[0],
      component: null,
      parent: treePath.includes("/") ? treePath.slice(0, treePath.lastIndexOf("/")) : null,
      props,
    });
    put(join(at, "blocks.json"), [
      b("store.home/header.full"),
      b("store.home/header.full/menu-item#a", { itemProps: { text: "Women", href: "/women" } }),
      b("store.home/slider-layout#hero"),
      b("store.home/slider-layout#hero/image#1", { src: IMG, alt: "Summer" }),
      b("store.home/rich-text#promo", { text: "Free shipping" }),
      b("store.home/list-context.product-list#deals", { collection: "137" }),
    ]);
    put(join(at, "capture.json"), {
      pages: [
        {
          url: "https://shop.example.com/",
          path: "/",
          kind: "home",
          components: [],
          vtexRoots: ["store.home"],
          head: { title: "Acme" },
        },
      ],
      components: [],
      vtexBlocks: null,
      contentMap: { [IMG]: "assets/content/banner.jpg" },
    });
    put(join(at, "assets/content/banner.jpg"), "jpeg-bytes");
  }
  const remoteFile = (f: string) => git(r.remote, "show", `trunk:${f}`);

  it("writes the pages the capture saw on the migration branch, takes the images in, and lists what it cannot know", async () => {
    live();
    const c = cms();
    const out = await run2(c);
    expect(out).toMatchObject({
      status: "written",
      written: ["/"],
      unsourced: ["/about", "/shoe/p"],
    });
    const home = JSON.parse(remoteFile(".deco/blocks/pages-home.json"));
    expect(home).toMatchObject({ __resolveType: "page", name: "Acme", path: "/" });
    expect(home.sections.map((s: { __resolveType: string }) => s.__resolveType)).toEqual([
      "site/sections/BannerCarousel.tsx",
      "site/sections/RichText.tsx",
      "site/sections/ProductShelf.tsx",
    ]);
    expect(home.sections[0].slides[0].image).toBe("/content/banner.jpg");
    expect(remoteFile("public/content/banner.jpg")).toBe("jpeg-bytes");
    expect(JSON.parse(remoteFile(".deco/blocks/Header.json")).links).toEqual([
      { label: "Women", href: "/women" },
    ]);
    const open = json("content-open.json").items.map((i: { what: string }) => i.what);
    expect(open.length).toBeGreaterThanOrEqual(3);
    expect(open.some((w: string) => /collection 137/.test(w))).toBe(true);
    expect(open.filter((w: string) => /is not registered/.test(w))).toEqual([
      "section site/sections/BannerCarousel.tsx is not registered in .deco/index.ts: port it under that key, or the page renders without it",
      "section site/sections/ProductShelf.tsx is not registered in .deco/index.ts: port it under that key, or the page renders without it",
    ]);
    // The pages with no block tree stay code; the written one keeps its status; the CMS was never called.
    expect(statuses()).toEqual(["pending", "code", "code", "skipped"]);
    expect(c.calls).toEqual([]);
    expect(c.dispatch).not.toHaveBeenCalled();

    // Same capture, same bytes: nothing to commit, nothing published.
    const head = git(r.remote, "rev-parse", "trunk");
    expect(await run2(cms())).toMatchObject({ status: "written", commit: null });
    expect(git(r.remote, "rev-parse", "trunk")).toBe(head);
  });

  it("keeps what an earlier slice's run recorded about its pages, and says this run's again (#908)", async () => {
    live();
    const said = (page: string | null, what: string) => ({ page, at: "x", what });
    put(join(r.dir, "content-open.json"), {
      items: [
        said(
          "/women",
          "nothing written for reviews-carousel (thirdco.reviews@2.x): none of its props maps",
        ),
        // Read against an older index: porting may have registered it since.
        said(
          "/women",
          "section site/sections/ProductGallery.tsx is not registered in .deco/index.ts: port it",
        ),
        // This run's page and the layout are said again, from this capture.
        said("/", "stale"),
        said(null, "stale layout"),
      ],
    });
    expect(await run2(cms())).toMatchObject({ status: "written", written: ["/"] });
    const items = json("content-open.json").items as Array<{ page: string | null; what: string }>;
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items[0]).toEqual(
      said(
        "/women",
        "nothing written for reviews-carousel (thirdco.reviews@2.x): none of its props maps",
      ),
    );
    expect(items.filter((i) => i.page === "/women")).toHaveLength(1);
    expect(items.some((i) => /^stale/.test(i.what))).toBe(false);
  });

  it("false positive: a live site that is not VTEX IO is unsourced, and nothing is pushed", async () => {
    live("shopify");
    const head = git(r.remote, "rev-parse", "trunk");
    const out = await run2(cms());
    expect(out).toMatchObject({ status: "unsourced" });
    expect(out.status === "unsourced" && out.reason).toContain("the live site is shopify");
    expect(git(r.remote, "rev-parse", "trunk")).toBe(head);
    expect(statuses()).toEqual(["code", "code", "code", "skipped"]);
  });

  describe("components ported under their own names: the hub composes the pages", () => {
    const row = (name: string, over: Record<string, unknown> = {}) => ({
      ...{ name, role: name, scope: "page", status: "done", file: null, selector: null },
      ...over,
    });
    const page = (path: string, kind: string, components: string[], status = "pending") => ({
      ...{ path, kind, components, status },
    });
    const SAMPLE = { __resolveType: "page", name: "Sample", path: "/", sections: [{ title: "x" }] };
    /** The migration branch: the template's sample home, then what the porters left. */
    function ported(files: Record<string, unknown> = {}, liveKind?: string) {
      live(liveKind);
      put(join(r.work, ".deco/blocks/pages-home.json"), SAMPLE);
      git(r.work, "add", "-A");
      git(r.work, "commit", "-qm", "the template's sample");
      emitEvent(r.dir, "template-end", {
        status: "bootstrapped",
        commit: git(r.work, "rev-parse", "HEAD").trim(),
      });
      const keys = ["Hero", "FaqList", "Promo"].map((n) => `"site/sections/${n}.tsx"`);
      put(
        join(r.work, ".deco/index.ts"),
        `export default {\n${keys.map((k) => `  ${k}: section(${k}),\n`).join("")}}\n`,
      );
      put(join(r.work, ".deco/blocks/Hero.json"), { __resolveType: "site/sections/Hero.tsx" });
      for (const [f, v] of Object.entries(files)) put(join(r.work, ".deco/blocks", f), v);
      git(r.work, "add", "-A");
      git(r.work, "commit", "-qm", "ports");
      git(r.work, "push", "-q", "origin", "trunk");
    }
    const plan = (pages: unknown[], components: unknown[]) =>
      put(join(r.dir, "migration-plan.json"), {
        ...json("migration-plan.json"),
        pages,
        components,
      });
    const types = (f: string) =>
      JSON.parse(remoteFile(`.deco/blocks/${f}.json`)).sections.map(
        (s: { __resolveType: string }) => s.__resolveType,
      );
    const items = () =>
      json("content-open.json").items as Array<{ page: string; at: string; what: string }>;

    it("writes each page in the plan's order, over the template's sample, and a second run commits nothing", async () => {
      ported({ "Hero-about.json": { __resolveType: "site/sections/Hero.tsx" } });
      emitEvent(r.dir, "port-end", {
        ...{ id: "l1", step: "land", outcome: "ok", component: "questions" },
        file: "src/components/sections/FaqList.tsx",
      });
      plan(
        [
          page("/", "home", ["header", "hero", "cart", "questions", "promo", "later"]),
          page("/about", "other", ["hero"]),
          page("/shoe/p", "pdp", ["promo"]),
          page("/hat/p", "pdp", ["promo", "hero"]),
          page("/empty", "other", ["later"]),
        ],
        [
          row("header", { scope: "global" }),
          row("cart", { opens: [{ id: "c", as: "row" }] }),
          ...["hero", "questions", "promo"].map((n) => row(n)),
          row("later", { status: "pending" }),
        ],
      );
      expect(await run2(cms())).toMatchObject({
        status: "written",
        written: ["/", "/about", "/shoe/p", "/hat/p"],
        unsourced: ["/empty"],
      });
      expect(JSON.parse(remoteFile(".deco/blocks/pages-home.json"))).toMatchObject({
        ...{ __resolveType: "page", name: "Acme", path: "/" },
        seo: { __resolveType: "site/sections/Seo.ts", title: "Acme" },
      });
      // The saved block, the landed file's name, the section alone.
      expect(types("pages-home")).toEqual([
        ...["Hero", "site/sections/FaqList.tsx", "site/sections/Promo.tsx"],
      ]);
      expect(types("pages-about")).toEqual(["Hero-about"]);
      expect(JSON.parse(remoteFile(".deco/blocks/pages-slug-p.json")).path).toBe("/:slug/p");
      expect(types("pages-slug-p")).toEqual(["site/sections/Promo.tsx"]);
      const alone = (i: { what: string }) => i.what.startsWith("the page names it with no content");
      // No saved content: said, or the section shows its defaults and nobody knows why.
      const bare = [
        ["/", "component questions"],
        ["/", "component promo"],
        ["/shoe/p", "component promo"],
      ];
      const said = () => items().filter((i) => alone(i) && i.page !== "/hat/p");
      expect(said().map((i) => [i.page, i.at])).toEqual(bare);
      expect(
        items()
          .filter((i) => i.page && !alone(i))
          .map((i) => [i.page, i.at]),
      ).toEqual([
        ["/", "component later"],
        ["/hat/p", "component hero"],
        ["/empty", "component later"],
      ]);
      const head = git(r.remote, "rev-parse", "trunk");
      expect(await run2(cms())).toMatchObject({ status: "written", commit: null });
      expect(git(r.remote, "rev-parse", "trunk")).toBe(head);
      expect(said().map((i) => [i.page, i.at])).toEqual(bare);
    });

    it("only inserts into a page that exists: what it has stays as it is, in its order", async () => {
      const inline = { __resolveType: "site/sections/Promo.tsx", text: "kept" };
      const other = { __resolveType: "site/sections/Other.tsx" };
      const mine = {
        ...{ __resolveType: "page", name: "Ours", path: "/about", extra: 1 },
        sections: [{ __resolveType: "Hero" }, other, inline],
      };
      ported({ "pages-Who-we-are.json": mine });
      plan(
        [page("/about", "other", ["hero", "faq-list", "promo"])],
        [...["hero", "faq-list", "promo"].map((n) => row(n))],
      );
      expect(await run2(cms())).toMatchObject({ status: "written", written: ["/about"] });
      expect(JSON.parse(remoteFile(".deco/blocks/pages-Who-we-are.json"))).toEqual({
        ...mine,
        sections: [
          ...[{ __resolveType: "Hero" }, { __resolveType: "site/sections/FaqList.tsx" }],
          ...[other, inline],
        ],
      });
      expect(git(r.remote, "ls-tree", "--name-only", "trunk", ".deco/blocks/")).not.toContain(
        "pages-about",
      );
    });

    it("completes a closed page a later slice ported a section of, and leaves a complete one alone", async () => {
      const about = (path: string) => ({
        ...{ __resolveType: "page", name: path, path },
        sections: [{ __resolveType: "Hero" }],
      });
      ported({ "pages-a.json": about("/a"), "pages-b.json": about("/b") });
      put(join(r.dir, "content-open.json"), {
        items: [{ page: "/a", at: "component promo", what: "it is pending" }],
      });
      plan(
        [
          page("/a", "other", ["hero", "promo"], "done"),
          page("/b", "other", ["hero", "promo"], "done"),
        ],
        [row("hero"), row("promo")],
      );
      expect(await run2(cms())).toMatchObject({ status: "written" });
      expect(types("pages-a")).toEqual(["Hero", "site/sections/Promo.tsx"]);
      // Somebody took it out after the page was closed.
      expect(types("pages-b")).toEqual(["Hero"]);
    });

    it("no component ported is unsourced with why, never an empty page", async () => {
      ported();
      plan([page("/", "home", ["hero"])], [row("hero", { status: "pending" })]);
      const head = git(r.remote, "rev-parse", "trunk");
      expect(await run2(cms())).toMatchObject({
        status: "unsourced",
        reason: expect.stringContaining("no page could be composed"),
      });
      expect(git(r.remote, "rev-parse", "trunk")).toBe(head);
      expect(JSON.parse(remoteFile(".deco/blocks/pages-home.json"))).toEqual(SAMPLE);
      expect(items().filter((i) => i.page === "/")).toHaveLength(1);
    });

    it("false positive: with section keys decided before porting, the capture still writes the pages", async () => {
      ported();
      plan(
        [page("/", "home", ["hero"])],
        [row("hero", { sectionKeys: ["site/sections/BannerCarousel.tsx"] })],
      );
      expect(await run2(cms())).toMatchObject({ status: "written", written: ["/"] });
      expect(types("pages-home")).toEqual([
        "site/sections/BannerCarousel.tsx",
        "site/sections/RichText.tsx",
        "site/sections/ProductShelf.tsx",
      ]);
    });
  });

  it("with a source repository, the decofile target is still skipped: its decofiles move with the code", async () => {
    live();
    setState({
      source: { repo: source, kind: "deco-fresh", confirmed: "repo" },
      target: { platform: "faststore-deco-file", repo: "acme/store", dir: r.work, branch: "trunk" },
    });
    expect(await run2(cms())).toMatchObject({ status: "skipped" });
  });
});

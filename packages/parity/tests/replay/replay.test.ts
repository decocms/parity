import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { replayCommand } from "../../src/commands/replay.ts";
import { replayRecording } from "../../src/replay/replay.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import {
  CAND_HTML_DIFFERENT,
  FOUR,
  ICON_HTML,
  META,
  PROD_HTML,
  pairCtx,
  record,
} from "./helpers.ts";

const cleanups: Array<() => void> = [];
function tmp(): string {
  const t = makeTmpDir("replay-");
  cleanups.push(t.cleanup);
  return t.path;
}
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.restoreAllMocks();
});

const statuses = (rs: { name: string; status: string }[]) =>
  Object.fromEntries(
    [...rs].sort((a, b) => a.name.localeCompare(b.name)).map((r) => [r.name, r.status]),
  );

/** Runs the command with console captured; returns the exit code and what it printed. */
async function cli(dir: string, opts: Parameters<typeof replayCommand>[1] = {}) {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
  const code = await replayCommand(dir, opts);
  vi.restoreAllMocks();
  return { code, text: out.join("\n") };
}

async function recordDifferent(): Promise<string> {
  const base = tmp();
  const dir = join(base, "rec");
  await record(dir, pairCtx(join(base, "src"), PROD_HTML, CAND_HTML_DIFFERENT), FOUR);
  return dir;
}

describe("replayRecording", () => {
  it("yields the statuses and issue ids runAllChecks gives on the original context", async () => {
    const base = tmp();
    const ctx = pairCtx(join(base, "src"), PROD_HTML, CAND_HTML_DIFFERENT);
    const direct = await runAllChecks(ctx, undefined, new Set(FOUR));
    const dir = join(base, "rec");
    await record(dir, ctx, FOUR);

    const r = await replayRecording(dir);
    expect(r.outcome.checks).toEqual(statuses(direct));
    expect(r.outcome.issues).toEqual(
      [...new Set(direct.flatMap((c) => c.issues.map((i) => i.id)))].sort(),
    );
    // equal-and-empty is not what passed
    expect(direct.some((c) => c.issues.length > 0)).toBe(true);
    expect(r.pagePairs).toBe(1);
  });

  it("two replays of one recording have the same outcome", async () => {
    const dir = await recordDifferent();
    const a = (await replayRecording(dir)).outcome;
    const b = (await replayRecording(dir)).outcome;
    expect({ ...a, generatedAt: "" }).toEqual({ ...b, generatedAt: "" });
  });

  it("false-positive fixture: whitespace and attribute order alone add no issue", async () => {
    const base = tmp();
    const baseline = join(base, "same");
    await record(baseline, pairCtx(join(base, "s1"), PROD_HTML, PROD_HTML), FOUR);
    const reformatted =
      '<html>\n<head>\n  <title>Shop</title>\n  <meta content="d" name="description">\n</head>\n<body>\n  <h1>Shop</h1>\n  <img src="a.jpg">\n</body>\n</html>';
    const dir = join(base, "fmt");
    await record(dir, pairCtx(join(base, "s2"), PROD_HTML, reformatted), FOUR);

    const same = await replayRecording(baseline);
    const fmt = await replayRecording(dir);
    expect(fmt.outcome.issues.filter((i) => !same.outcome.issues.includes(i))).toEqual([]);
    expect(fmt.outcome.checks).toEqual(same.outcome.checks);
  });

  // favicon-parity catches its own failed fetch and still passes, so only the replay's log can see it.
  async function recordIncomplete(): Promise<string> {
    const base = tmp();
    const dir = join(base, "rec");
    await record(
      dir,
      pairCtx(join(base, "src"), ICON_HTML, ICON_HTML),
      ["favicon-parity"],
      () => new Response("ICON"),
    );
    // Pinned while complete, so the --expect case below has an expected.json to compare with.
    expect((await cli(dir, { updateExpected: true })).code).toBe(0);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    return dir;
  }

  it("names an unrecorded request the check swallowed, and restores fetch", async () => {
    const dir = await recordIncomplete();
    const orig = globalThis.fetch;
    const r = await replayRecording(dir);
    expect(globalThis.fetch).toBe(orig);
    expect(r.incomplete).toBe(true);
    expect(r.unrecordedFetches[0]).toMatch(/^GET https:\/\/\S+\/f\.ico was not made/);
    // the check swallowed the error and passed: nothing but the replay's log flagged this
    expect(r.checks[0]?.name).toBe("favicon-parity");
    expect(r.checks[0]?.status).toBe("pass");
  });

  it("incomplete replay exits 2 and lists the requests; --json says incomplete", async () => {
    const dir = await recordIncomplete();
    const { code, text } = await cli(dir);
    expect(code).toBe(2);
    expect(text).toContain("INCOMPLETE");
    expect(text).toContain("re-record");
    expect(text).toContain("https://");
    const j = await cli(dir, { json: true });
    expect(j.code).toBe(2);
    expect(JSON.parse(j.text.slice(0, j.text.indexOf("\nreplay:")))).toMatchObject({
      incomplete: true,
    });
  });

  it("incomplete replay refuses --update-expected and writes nothing", async () => {
    const dir = await recordIncomplete();
    const file = join(dir, "expected.json");
    const before = readFileSync(file, "utf8");
    expect((await cli(dir, { updateExpected: true })).code).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("incomplete replay under --expect is 2, not 1", async () => {
    const dir = await recordIncomplete();
    expect((await cli(dir, { expect: true })).code).toBe(2);
  });

  it("2 when every check was skipped", async () => {
    const base = tmp();
    const dir = join(base, "rec");
    const { prod, cand } = makePairedPages({
      url: "https://example.com/p/x",
      prodHtml: PROD_HTML,
      candHtml: PROD_HTML,
    });
    await record(dir, makeContext({ prodPages: [prod], candPages: [cand] }), ["ssr-no-js"]);
    const { code, text } = await cli(dir);
    expect(code).toBe(2);
    expect(text).toContain("every check was skipped");
  });

  it("replays only the recorded check selection", async () => {
    const base = tmp();
    const dir = join(base, "rec");
    await record(dir, pairCtx(join(base, "src"), PROD_HTML, CAND_HTML_DIFFERENT), [
      "meta-seo-parity",
    ]);
    const r = await replayRecording(dir);
    expect(r.checks.map((c) => c.name)).toEqual(["meta-seo-parity"]);
  });
});

describe("parity replay exit codes", () => {
  it("--update-expected then --expect is 0; a changed status or issue id is 1 and named", async () => {
    const dir = await recordDifferent();
    expect((await cli(dir, { updateExpected: true })).code).toBe(0);
    expect((await cli(dir, { expect: true })).code).toBe(0);

    const file = join(dir, "expected.json");
    const exp = JSON.parse(readFileSync(file, "utf8"));
    const name = Object.keys(exp.checks)[0] as string;
    const was = exp.checks[name];
    exp.checks[name] = was === "pass" ? "fail" : "pass";
    exp.issues.push("a-removed-issue");
    writeFileSync(file, JSON.stringify(exp));

    const { code, text } = await cli(dir, { expect: true });
    expect(code).toBe(1);
    expect(text).toContain(`check ${name}: ${exp.checks[name]} -> ${was}`);
    expect(text).toContain("issue removed: a-removed-issue");

    // and an issue the replay finds that expected.json lacks
    const dropped = exp.issues.shift() as string;
    exp.checks[name] = was;
    exp.issues = exp.issues.filter((i: string) => i !== "a-removed-issue" && i !== dropped);
    writeFileSync(file, JSON.stringify(exp));
    const again = await cli(dir, { expect: true });
    expect(again.code).toBe(1);
    expect(again.text).toContain(`issue added: ${dropped}`);
  });

  it("keeps notes through --update-expected", async () => {
    const dir = await recordDifferent();
    await cli(dir, { updateExpected: true });
    const file = join(dir, "expected.json");
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), notes: "reviewed by hand" }),
    );
    await cli(dir, { updateExpected: true });
    expect(JSON.parse(readFileSync(file, "utf8")).notes).toBe("reviewed by hand");
  });

  it("does not overwrite an unreadable expected.json (its notes would be lost)", async () => {
    const dir = await recordDifferent();
    writeFileSync(join(dir, "expected.json"), "{not json");
    expect((await cli(dir, { updateExpected: true })).code).toBe(2);
    expect(readFileSync(join(dir, "expected.json"), "utf8")).toBe("{not json");
  });

  it("--expect without expected.json is 2", async () => {
    const dir = await recordDifferent();
    expect((await cli(dir, { expect: true })).code).toBe(2);
  });

  it("2 for an empty or missing directory", async () => {
    expect((await cli(tmp())).code).toBe(2);
    expect((await cli(join(tmp(), "nope"))).code).toBe(2);
  });

  it("2 for a recording without fetch.json", async () => {
    const base = tmp();
    const dir = join(base, "rec");
    saveCheckContext(dir, pairCtx(join(base, "src"), PROD_HTML, PROD_HTML), META);
    const { code, text } = await cli(dir);
    expect(code).toBe(2);
    expect(text).toContain("fetch.json");
  });

  it("2 for an unsupported formatVersion", async () => {
    const dir = await recordDifferent();
    const f = join(dir, "context.json");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), formatVersion: 99 }));
    const { code, text } = await cli(dir);
    expect(code).toBe(2);
    expect(text).toContain("formatVersion");
  });

  it("2, and never a pass, for a recording with no pairs and no flows", async () => {
    const dir = join(tmp(), "rec");
    saveCheckContext(dir, makeContext(), META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { code, text } = await cli(dir);
    expect(code).toBe(2);
    expect(text).toContain("nothing was compared");
    expect(text).not.toMatch(/PASS/);
  });
});

describe("replay path", () => {
  it("launches no browser", async () => {
    // Playwright is still imported statically (visual-regression -> commands/heatmap -> engine/browser),
    // so the guarantee asserted is the one that matters: nothing launches.
    const { chromium } = await import("playwright");
    const launch = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("browser launched"));
    await replayRecording(await recordDifferent());
    expect(launch).not.toHaveBeenCalled();
  });
});

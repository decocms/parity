import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderTools } from "../../src/commands/tools.ts";
import { type RegistryEntry, resolveCommand } from "../../src/timeline/registry.ts";
import { PILOT_FLOOR, type ToolUsageReport, toolUsage } from "../../src/timeline/tool-usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const T0 = Date.parse("2026-01-01T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const REGISTRY: RegistryEntry[] = [
  "probe",
  "gate",
  "exec",
  "heatmap",
  "section",
  "html",
  "inventory",
  "sweep",
  "route",
  "route check",
].map((path) => ({ path, hidden: false, group: path === "route" }));
REGISTRY.push({ path: "worker-task", hidden: true, group: false });

/** One migration's `.parity/`: dispatches with their steps ledger, written the way `steps/ledger.ts` does. */
function migration(dir: string) {
  mkdirSync(join(dir, "steps"), { recursive: true });
  let clock = 0;
  const ev = (e: Record<string, unknown>) =>
    appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: iso(clock++), ...e })}\n`);
  const dispatch = (
    id: string,
    agent: string,
    o: {
      card?: string;
      phase?: string;
      expects?: { agent: string[][]; brief: string[][] } | null;
      skipped?: unknown;
      tools?: "mcp" | "shell";
      ledger?: "none" | "broken";
    } = {},
  ) => {
    ev({
      type: "agent-start",
      agent: `parity:${agent}`,
      id,
      source: "dispatch",
      card: o.card,
      phase: o.phase ?? "fix",
      tools: o.tools,
      ...(o.expects === null ? {} : { expects: o.expects ?? { agent: [], brief: [] } }),
    });
    let seq = 0;
    const lines: string[] = [];
    const step = (s: Record<string, unknown>) =>
      lines.push(
        JSON.stringify({
          dispatchId: id,
          seq: ++seq,
          ts: iso(clock++),
          toolUseId: null,
          parentAgent: null,
          ...s,
        }),
      );
    let n = 0;
    const api = {
      /** A Bash call and its result. */
      bash(
        command: string,
        r: { out?: string; error?: boolean; ms?: number; truncated?: number } = {},
      ) {
        const tu = `${id}-t${++n}`;
        step({ type: "tool-start", toolUseId: tu, toolName: "Bash", input: { command } });
        step({
          type: "tool-end",
          toolUseId: tu,
          toolName: "Bash",
          isError: r.error === true,
          output: r.out ?? "ok",
          durationMs: r.ms ?? 1000,
          ...(r.truncated ? { truncated: { output: r.truncated } } : {}),
        });
        return api;
      },
      refused(command: string, reason: string) {
        const tu = `${id}-t${++n}`;
        step({ type: "tool-start", toolUseId: tu, toolName: "Bash", input: { command } });
        step({ type: "permission-denied", toolUseId: tu, toolName: "Bash", reason });
        step({ type: "tool-end", toolUseId: tu, isError: true, output: reason });
        return api;
      },
      read(file: string, out = "x".repeat(500)) {
        const tu = `${id}-t${++n}`;
        step({ type: "tool-start", toolUseId: tu, toolName: "Read", input: { file_path: file } });
        step({ type: "tool-end", toolUseId: tu, isError: false, output: out, durationMs: 5 });
        return api;
      },
      /** A typed tool's call and its answer. */
      typed(name: string, out: string, error = false) {
        const tu = `${id}-t${++n}`;
        step({ type: "tool-start", toolUseId: tu, toolName: name, input: { page: "/" } });
        step({ type: "tool-end", toolUseId: tu, toolName: name, isError: error, output: out });
        return api;
      },
      lost(count: number) {
        step({ type: "steps-lost", count });
        return api;
      },
      done(stop: Record<string, unknown> = {}) {
        if (o.ledger === "broken") writeFileSync(join(dir, "steps", `${id}.jsonl`), "");
        else if (o.ledger !== "none")
          writeFileSync(join(dir, "steps", `${id}.jsonl`), `${lines.join("\n")}\n`);
        ev({
          type: "agent-stop",
          agent: `parity:${agent}`,
          id,
          source: "dispatch",
          ...(o.skipped ? { toolsSkipped: o.skipped } : {}),
          ...stop,
        });
      },
    };
    return api;
  };
  return { ev, dispatch };
}

/** agents/ and the phase files, as the kit holds them. */
function kit(root: string) {
  mkdirSync(join(root, "agents"), { recursive: true });
  mkdirSync(join(root, "skills/migration-orchestrator/phases"), { recursive: true });
  writeFileSync(
    join(root, "agents/fixer.md"),
    "Measure with `parity probe` (run `parity probe --help` first), verify with `parity gate`; a section alone with `parity section`.",
  );
  writeFileSync(
    join(root, "agents/qa.md"),
    "Compare with `parity heatmap --json`, then `parity section`.",
  );
  writeFileSync(
    join(root, "skills/migration-orchestrator/phases/go-live.md"),
    "Before the switch: `parity sweep run`.",
  );
}

describe("parity tools", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let root: string;
  beforeEach(() => {
    tmp = makeTmpDir();
    dir = join(tmp.path, "a", ".parity");
    root = join(tmp.path, "kit");
    kit(root);
  });
  afterEach(() => tmp.cleanup());
  const report = (dirs = [dir], registry: RegistryEntry[] | null = REGISTRY) => {
    const r = toolUsage(
      dirs.map((d) => ({ dir: d })),
      { registry, kit: root },
    );
    if (r.noData) throw new Error(r.reason);
    return r;
  };
  const row = (r: ToolUsageReport, c: string) => r.commands.find((x) => x.command === c);

  /** The shapes of the first real sample, in small: a fixer that greps and curls, qa that runs heatmap. */
  function sample() {
    const m = migration(dir);
    m.ev({ type: "phase-change", phase: "fix" });
    const fixer = m.dispatch("d-fix-1", "fixer", {
      card: "c-1",
      expects: { agent: [["probe"], ["gate"], ["section"]], brief: [["inventory"]] },
      skipped: [{ tool: "parity inventory", why: "not-needed", instead: "nothing" }],
    });
    for (let i = 0; i < 5; i++)
      fixer
        .bash(`parity probe --cand https://cand.example.com/ --selector .hero-${i} --json`, {
          out: "p".repeat(2000),
          ms: 3000,
        })
        .bash(`parity gate --cand https://cand.example.com/ --selector .hero-${i} --json`, {
          out: "g".repeat(300),
        });
    for (let i = 0; i < 6; i++)
      fixer.bash(`grep -rn "hero" src/sections/Hero${i}.tsx`, { out: "h".repeat(100) });
    fixer.bash("curl -s https://www.example.com/", { out: "<html>".repeat(1000) });
    fixer.bash("python3 - <<'PY'\nimport json\nprint(json.load(open('x.json')))\nPY");
    fixer.bash("parity probe --help", { out: "usage" });
    // The same environment fault behind several commands.
    for (let i = 0; i < 5; i++)
      fixer.bash(`cat <<'EOF' > $TMPDIR/n${i}\nx\nEOF`, {
        error: true,
        out: `sandbox: cannot create temp file for here-document ${i}`,
      });
    fixer.refused(
      "$CMD --json",
      "unreadable: the program it runs is only known to the shell. Write it out.",
    );
    fixer.refused("parity section --selector .x", "unreadable: cannot be read");
    fixer.read("src/sections/Hero.tsx");
    fixer.done({ ok: true });

    const qa = m.dispatch("d-qa-1", "qa", {
      card: "c-1",
      expects: { agent: [["heatmap"], ["section"]], brief: [] },
    });
    qa.bash(
      "parity heatmap --prod https://www.example.com/ --cand https://cand.example.com/ --json",
      {
        out: "h".repeat(40_000),
        truncated: 70_000,
      },
    );
    qa.read("src/sections/Hero.tsx");
    qa.done();
    m.ev({ type: "review-verdict", by: "qa", verdict: "changes", card: "c-1", id: "d-qa-1" });
    m.ev({
      type: "step-start",
      id: "s-1",
      step: "deterministic",
      command: "parity",
      commands: ["heatmap"],
    });
    m.ev({ type: "step-stop", id: "s-1", step: "deterministic", outcome: "ok" });
    // An older log: no `commands`, the step's own name stands for it where it is one.
    m.ev({ type: "step-start", id: "s-2", step: "gate", command: "parity" });
    m.ev({ type: "step-stop", id: "s-2", step: "gate", outcome: "failed" });
    // A dispatch whose ledger is gone, one that lost steps, and one the plugin started (no ledger expected).
    m.dispatch("d-lost", "fixer", { card: "c-2", ledger: "none" }).done();
    m.dispatch("d-gap", "fixer", { card: "c-3" }).bash("parity probe --json").lost(4).done();
    m.ev({ type: "agent-start", agent: "parity:porter", id: "plugin-1", source: "hook" });
    return m;
  }

  it("counts calls per command and per role, with the parity command inside exec as itself", () => {
    sample();
    const r = report();
    expect(r.commands.length).toBeGreaterThanOrEqual(REGISTRY.length - 1);
    expect(row(r, "probe")).toMatchObject({
      calls: 6,
      help: 1,
      dispatches: 2,
      byRole: { fixer: 6 },
    });
    expect(row(r, "gate")).toMatchObject({
      calls: 5,
      byRole: { fixer: 5 },
      hub: { steps: 1, failed: 1 },
    });
    expect(row(r, "heatmap")).toMatchObject({
      calls: 1,
      byRole: { qa: 1 },
      hub: { steps: 1, failed: 0 },
    });
    expect(row(r, "section")).toMatchObject({ calls: 1, refused: { unreadable: 1 } });
    // Time and size are over the calls where it was the only parity command.
    expect(row(r, "probe")?.ms).toMatchObject({ median: 3000 });
    expect(row(r, "heatmap")?.outputChars).toMatchObject({ max: 70_000 });
    expect(r.output.truncated).toBe(1);
    const fixer = r.roles.find((x) => x.role === "fixer");
    expect(fixer?.hand).toMatchObject({ grep: 6, fetch: 1, "own-parser": 1 });
    expect(r.hand.find((h) => h.kind === "fetch")).toMatchObject({ calls: 1, answeredBy: "html" });
    expect(r.refusals).toMatchObject({ total: 2, byReason: { unreadable: 2 } });
    expect(r.failures.common).toHaveLength(1);
    expect(r.failures.common[0]).toMatchObject({ calls: 5, dispatches: ["d-fix-1"] });
  });

  it("an unread or truncated ledger is said, never counted as zero", () => {
    sample();
    const r = report();
    expect(r.dispatches).toMatchObject({ total: 4, read: 3 });
    expect(r.dispatches.notRead).toEqual([{ migration: "this", id: "d-lost", status: "missing" }]);
    expect(r.dispatches.withGaps).toEqual([{ migration: "this", id: "d-gap", lost: 4 }]);
    expect(r.notes.join("\n")).toMatch(/1 of 4 dispatch ledger\(s\) not read/);
    expect(r.notes.join("\n")).toMatch(/lost 4 step/);

    const only = migration(join(tmp.path, "b", ".parity"));
    only.dispatch("x-1", "fixer", { ledger: "none" }).done();
    const none = toolUsage([{ dir: join(tmp.path, "b", ".parity") }], {
      registry: REGISTRY,
      kit: root,
    });
    expect(none).toMatchObject({ noData: true });
    expect((none as { reason: string }).reason).toMatch(/unknown, not zero/);
    expect(
      toolUsage([{ dir: join(tmp.path, "empty") }], { registry: REGISTRY, kit: root }),
    ).toMatchObject({
      noData: true,
    });
  });

  it("splits the text agents read by purpose, and finds the same file read by several agents of a card", () => {
    sample();
    const r = report();
    const sources = r.output.bySource.map((s) => s.source);
    expect(sources.length).toBeGreaterThan(3);
    expect(sources).toEqual(
      expect.arrayContaining(["shell:parity", "shell:read-code", "shell:fetch-store", "tool:Read"]),
    );
    expect(r.output.bySource.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1);
    expect(r.output.sameCard).toEqual([
      { card: "c-1", targets: 1, files: 1, pages: 0, reads: 2, dispatches: ["d-fix-1", "d-qa-1"] },
    ]);
    expect(r.output.largest[0]).toMatchObject({ program: "parity heatmap", chars: 70_000 });
  });

  it("counts a page fetched by several agents of a card apart from a file they read", () => {
    const m = migration(dir);
    m.dispatch("d-1", "fixer", { card: "c-9" })
      .bash("curl -s https://www.example.com/p")
      .read("src/A.tsx")
      .done();
    m.dispatch("d-2", "qa", { card: "c-9" })
      .bash("curl -s https://www.example.com/p")
      .bash("curl -s https://www.example.com/q")
      .done();
    // Another card's agent fetching the same page shares nothing with this one.
    m.dispatch("d-3", "qa", { card: "c-8" }).bash("curl -s https://www.example.com/q").done();
    const same = report().output.sameCard;
    expect(same).toHaveLength(1);
    expect(same[0]).toEqual({
      ...{ card: "c-9", targets: 1, files: 0, pages: 1, reads: 2 },
      dispatches: ["d-1", "d-2"],
    });
  });

  it("no command text, URL, path or output leaves the ledger", () => {
    sample();
    const text = JSON.stringify(report());
    for (const leak of [
      "example.com",
      "Hero.tsx",
      "hero-1",
      "sandbox: cannot",
      "<html>",
      "json.load",
      "TMPDIR",
    ])
      expect(text).not.toContain(leak);
  });

  it("for the hub, each line opens on the calls behind it: agent, component, time, first lines, the call's id", () => {
    const m = migration(dir);
    m.dispatch("d-port-1", "porter", { phase: "porting" })
      .bash(
        "python3 - <<'PY'\nimport requests\nr = requests.get('https://www.example.com/a.css')\nprint(len(r.text))\nprint(1)\nPY",
      )
      .bash("cat > src/sections/Footer.tsx <<'EOF'\nexport default () => null\nEOF")
      .bash("parity probe --help")
      .bash(
        "parity probe --cand http://127.0.0.1:4100/ --json GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      )
      .done();
    // The component the task was about is on its start (`task.component` spread into the event).
    const events = readFileSync(join(dir, "events.jsonl"), "utf8").replace(
      '"phase":"porting"',
      '"phase":"porting","component":"Footer"',
    );
    writeFileSync(join(dir, "events.jsonl"), events);
    const r = toolUsage([{ dir }], { registry: REGISTRY, kit: root, samples: true });
    if (r.noData) throw new Error(r.reason);
    expect(r.work.map((w) => w.purpose)).toEqual(["read-production"]);
    const [s] = r.work[0]?.samples ?? [];
    expect(s).toMatchObject({
      task: "d-port-1",
      agent: "porter",
      subject: "Footer",
      call: "d-port-1-t1",
    });
    expect(s?.text).toBe(
      "python3 - <<'PY'\nimport requests\nr = requests.get('https://www.example.com/a.css')\n…",
    );
    expect(Date.parse(s?.at ?? "")).toBeGreaterThan(T0);
    // Writing the target's file is not hand work; a `--help` read is not a sample of the command it reads.
    expect(r.output.bySource.find((b) => b.source === "shell:write-code")?.calls).toBe(1);
    const probe = row(r, "probe");
    expect(probe?.samples).toHaveLength(1);
    expect(probe?.samples?.[0]?.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    // Six calls of one task do not hide another task that did the same.
    const m2 = migration(join(tmp.path, "b", ".parity"));
    for (const id of ["d-a", "d-b"]) {
      const d = m2.dispatch(id, "porter", { phase: "porting" });
      for (let k = 0; k < (id === "d-a" ? 1 : 8); k++) d.bash(`parity probe --json --page /p${k}`);
      d.done();
    }
    const both = toolUsage([{ dir: join(tmp.path, "b", ".parity") }], {
      registry: REGISTRY,
      kit: root,
      samples: true,
    });
    if (both.noData) throw new Error(both.reason);
    expect(new Set(row(both, "probe")?.samples?.map((x) => x.task))).toEqual(
      new Set(["d-a", "d-b"]),
    );
    // Off (the CLI's report), no sample at all.
    const cli = report();
    expect(cli.work[0]?.samples).toBeUndefined();
    expect(row(cli, "probe")?.samples).toBeUndefined();
  });

  it("gives the reason a told command was left: the code's, else the agent's, else not said", () => {
    sample();
    const r = report();
    const of = (c: string) => r.skipped.find((s) => s.command === c);
    expect(r.skipped.length).toBeGreaterThan(0);
    expect(of("probe")).toMatchObject({ expected: 1, used: 1 });
    expect(of("section")).toMatchObject({
      expected: 2,
      used: 0,
      notUsed: { refused: 1, "not-said": 1 },
    });
    expect(of("inventory")).toMatchObject({ expected: 1, used: 0, notUsed: { "not-needed": 1 } });
  });

  it("an old dispatch with no recorded expectation reads today's agent file, and says so", () => {
    const m = migration(dir);
    m.dispatch("old-1", "fixer", { expects: null }).bash("parity probe --json").done();
    const r = report();
    expect(r.skipped.find((s) => s.command === "gate")).toMatchObject({
      expected: 1,
      used: 0,
      fromAgentFileNow: 1,
      notUsed: { "not-said": 1 },
    });
    expect(r.notes.join("\n")).toMatch(/today's agent file/);
  });

  it("a command failed in an earlier dispatch and not tried again is `failed-before`", () => {
    const m = migration(dir);
    m.dispatch("a-1", "fixer", { expects: { agent: [["gate"]], brief: [] } })
      .bash("parity gate --json", { error: true, out: "boom" })
      .done();
    m.dispatch("a-2", "fixer", { expects: { agent: [["gate"]], brief: [] } })
      .bash("ls")
      .done();
    const r = report();
    expect(r.skipped.find((s) => s.command === "gate")?.notUsed).toEqual({
      failed: 1,
      "failed-before": 1,
    });
  });

  it("a difference found and a page that could not be judged are answers, and a crash is still a failure", () => {
    const m = migration(dir);
    const d = m.dispatch("x-1", "fixer", { expects: { agent: [["heatmap"]], brief: [] } });
    const exit = (command: string, code: number, out = "verdict") =>
      d.bash(command, { error: true, out: `Exit code ${code}\n${out}` });
    exit("cd src && parity heatmap --json", 1);
    exit("parity exec -- parity heatmap --json", 1, "[exec] exit 1 · 9.1s · 3 lines\ndiffers");
    exit("parity heatmap --json", 2);
    // Not its answer: bad arguments, a crash, another code, and a code that belongs to what ran after it.
    exit("parity heatmap --nope", 1, "error: unknown option '--nope'");
    exit("parity heatmap --json", 1, "TypeError: x is undefined\n    at y");
    exit("parity heatmap --json", 137);
    exit("parity heatmap --json | grep hero", 1);
    // 1 from a command that answers with no code is a failure, and so is any other program's.
    exit("parity inventory --json", 1);
    exit("bun run build", 1);
    d.done();
    const r = report();
    expect(row(r, "heatmap")).toMatchObject({ calls: 7, differs: 2, inconclusive: 1, failed: 4 });
    expect(row(r, "inventory")).toMatchObject({ differs: 0, failed: 1 });
    expect(r.tools).toEqual([
      { tool: "Bash", calls: 9, failed: 6, differs: 2, inconclusive: 1, refused: 0 },
    ]);
    expect(r.failures.total).toBe(6);
    // It ran and answered: used, not "failed".
    expect(r.skipped.find((s) => s.command === "heatmap")).toMatchObject({ used: 1, notUsed: {} });
    expect(renderTools(r)).toContain(
      "Failed: 6 (not counted: 2 found a difference, 1 could not judge)",
    );
  });

  it("does not group failures that share only the exit code, and still groups one error", () => {
    const m = migration(dir);
    const d = m.dispatch("x-1", "fixer");
    for (let i = 0; i < 6; i++) {
      d.bash(`false ${i}`, { error: true, out: "Exit code 1" });
      d.bash(`bun run x${i}`, { error: true, out: `Exit code 1\nENOSPC: no space left, ${i}` });
    }
    d.done();
    const f = report().failures;
    expect(f.total).toBe(12);
    expect(f.common.map((c) => c.calls)).toEqual([6]);
  });

  it("never seen says over how much, and under the floor says it cannot tell", () => {
    sample();
    const r = report();
    expect(r.neverSeen.length).toBeGreaterThan(0);
    const of = (c: string) => r.neverSeen.find((x) => x.command === c);
    expect(of("html")).toMatchObject({
      agents: 0,
      hub: 0,
      people: "not recorded",
      verdict: "not-enough-runs",
      over: { dispatches: 3, migrations: 1 },
    });
    // Told only in a phase none of these migrations reached: not evidence.
    expect(of("sweep")).toMatchObject({
      verdict: "phases-never-ran",
      told: { phases: ["go-live"] },
    });
    // A group is used through its subcommands; a hidden command is no one's to call.
    expect(of("route")).toBeDefined();
    expect(of("worker-task")).toBeUndefined();
    expect(of("probe")).toBeUndefined();
  });

  it("over enough dispatches and migrations, a command nobody ran is never seen", () => {
    const dirs = [join(tmp.path, "m1", ".parity"), join(tmp.path, "m2", ".parity")];
    for (const d of dirs) {
      const m = migration(d);
      for (let i = 0; i < 26; i++) m.dispatch(`d-${i}`, "fixer").bash("parity probe --json").done();
    }
    const r = report(dirs);
    expect(r.dispatches.read).toBe(52);
    expect(r.neverSeen.find((x) => x.command === "html")).toMatchObject({
      verdict: "never-seen",
      over: { dispatches: 52, migrations: 2 },
    });
  });

  it("without the CLI registry nothing is called never seen", () => {
    sample();
    const r = report([dir], null);
    expect(r.registry.loaded).toBe(false);
    expect(r.neverSeen).toEqual([]);
    expect(r.notes.join("\n")).toMatch(/registry was not loaded/);
  });

  it("lists candidates with counts and dispatch ids", () => {
    sample();
    const r = report();
    expect(r.candidates.joins).toEqual([
      { first: "probe", next: "gate", times: 5, of: 6, dispatches: ["d-fix-1"] },
    ]);
    const m = migration(join(tmp.path, "c", ".parity"));
    const d = m.dispatch("f-1", "fixer");
    for (let i = 0; i < 5; i++)
      d.bash(`parity inventory --page /p/item-${i} --json`, { error: i < 3, out: "e" }).bash(
        `node -e "const { chromium } = require('playwright'); go('/p/item-${i}')"`,
      );
    for (let i = 0; i < 5; i++)
      d.bash("parity html --json | head -20", { out: "x".repeat(20_000) });
    d.done();
    const c = report([join(tmp.path, "c", ".parity")]).candidates;
    expect(c.failing).toEqual([
      { command: "inventory", calls: 5, failed: 3, refused: 0, dispatches: ["f-1"] },
    ]);
    expect(c.scriptAfter).toEqual([{ command: "inventory", times: 5, of: 5, dispatches: ["f-1"] }]);
    expect(c.largeOutput).toEqual([
      { command: "html", calls: 5, medianChars: 20_000, filtered: 5, dispatches: ["f-1"] },
    ]);
  });

  it("says what QA found with a command the card's producer never ran, and who ran each first", () => {
    sample();
    const r = report();
    expect(r.late.foundLate).toEqual([
      { command: "heatmap", cards: 1, toldToProducer: 0, dispatches: ["d-qa-1", "d-fix-1"] },
    ]);
    expect(r.late.firstBy.find((f) => f.command === "heatmap")?.first).toEqual([
      { role: "qa", phase: "fix", cards: 1 },
    ]);
  });

  it("adds several migrations up", () => {
    sample();
    const other = join(tmp.path, "b", ".parity");
    migration(other).dispatch("d-fix-1", "fixer").bash("parity probe --json").done();
    const r = report([dir, other]);
    expect(r.sources.map((s) => s.migration)).toEqual(["m1", "m2"]);
    expect(row(r, "probe")).toMatchObject({ calls: 7, dispatches: 3, migrations: 2 });
  });

  describe("the pilot of the typed tools", () => {
    const PROBE = "mcp__base__PROBE";
    const costs = (...ids: string[]) =>
      appendFileSync(
        join(dir, "llm-usage.jsonl"),
        ids.map((dispatchId) => `${JSON.stringify({ ...LINE, dispatchId })}\n`).join(""),
      );
    const LINE = {
      ...{ ts: iso(0), kind: "agent", feature: "agent", provider: "claude-agent-sdk" },
      ...{ model: "claude-sonnet-5", ms: 1, outcome: "ok", costUsd: 0.5 },
      ...{ inputTokens: 1000, outputTokens: 1000 },
    };

    it("is not there when no dispatch was in it", () => {
      migration(dir).dispatch("d-1", "fixer").bash("ls").done();
      const r = report();
      expect(r).not.toHaveProperty("pilot");
      expect(renderTools(r)).not.toContain("pilot");
    });

    it("reads an empty group as not enough data, never as zero or as a win", () => {
      const m = migration(dir);
      for (let i = 0; i < PILOT_FLOOR; i++)
        m.dispatch(`d-${i}`, "fixer", { tools: "mcp" })
          .typed(PROBE, "same: x")
          .done({ durationMs: 60_000 });
      const r = report();
      const [mcp, shell] = r.pilot ?? [];
      expect(mcp).toMatchObject({ tools: "mcp", dispatches: PILOT_FLOOR, calls: 1, enough: false });
      expect(shell).toEqual({
        ...{ role: "fixer", tools: "shell", dispatches: 0, enough: false },
        ...{ calls: null, refused: null, minutes: null, costUsd: null },
        over: { calls: 0, minutes: 0, cost: 0 },
      });
      expect(renderTools(r)).toContain("fixer: not enough data to compare");
    });

    it("gives both groups' figures per dispatch, over those that could be read", () => {
      const m = migration(dir);
      const ids: string[] = [];
      for (let i = 0; i < PILOT_FLOOR; i++) {
        m.dispatch(`m-${i}`, "porter", { tools: "mcp" })
          .typed(PROBE, "refused: /x is not a page of this task", true)
          .typed(PROBE, "different: 2 finding(s)")
          .done({ durationMs: 120_000 });
        m.dispatch(`s-${i}`, "porter", { tools: "shell" })
          .bash("parity probe --json")
          .bash("ls")
          .bash("ls -a")
          .done({ durationMs: 240_000 });
        ids.push(`m-${i}`, `s-${i}`);
      }
      // One of a joined computer: its ledger stays there. It counts, and its calls are not zero.
      m.dispatch("m-far", "porter", { tools: "mcp", ledger: "none" }).done({ durationMs: 120_000 });
      // And one still at work.
      m.ev({
        type: "agent-start",
        agent: "parity:porter",
        id: "m-now",
        source: "dispatch",
        tools: "mcp",
      });
      costs(...ids);
      const r = report();
      expect(r.pilot).toMatchObject([
        ...[{ tools: "mcp", dispatches: PILOT_FLOOR + 2, calls: 2, refused: 1, minutes: 2 }],
        ...[{ tools: "shell", dispatches: PILOT_FLOOR, calls: 3, refused: 0, minutes: 4 }],
      ]);
      expect(r.pilot?.[0]?.over).toEqual({
        ...{ calls: PILOT_FLOOR, minutes: PILOT_FLOOR + 1, cost: PILOT_FLOOR },
      });
      expect(r.pilot?.every((p) => p.enough && p.costUsd !== null)).toBe(true);
      expect(renderTools(r)).not.toContain("not enough data to compare");
      // The same command by both doors.
      expect(row(r, "probe")).toMatchObject({ calls: PILOT_FLOOR * 3 });
      expect(r.refusals.byReason).toEqual({ tool: PILOT_FLOOR });
    });
  });
});

describe("the CLI registry", () => {
  it("resolves a call to the longest command it names", () => {
    const paths = new Set(["route", "route check", "probe"]);
    expect(resolveCommand(["route", "check", "x"], paths)).toBe("route check");
    expect(resolveCommand(["route", "x"], paths)).toBe("route");
    expect(resolveCommand(["nope"], paths)).toBeNull();
    expect(resolveCommand(["nope"], null)).toBe("nope");
  });

  it("is read off the real commander tree", async () => {
    const { registry } = await import("../../src/timeline/registry.ts");
    await import("../../src/cli.ts");
    const all = registry() ?? [];
    expect(all.length).toBeGreaterThan(80);
    const paths = all.map((e) => e.path);
    for (const c of ["tools", "probe", "gate", "exec", "heatmap", "section", "route check"])
      expect(paths).toContain(c);
    expect(all.find((e) => e.path === "worker-task")?.hidden).toBe(true);
  }, 30_000);
});

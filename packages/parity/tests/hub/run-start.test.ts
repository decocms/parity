import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import {
  answerResumesRun,
  pluginSession,
  runStartRefusal,
  runView,
} from "../../src/hub/run-start.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { answerQuestion, parkQuestion } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const CONFIRMED = { autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z" } };
const state = (s: object) =>
  writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix", ...s }));
const lease = (pid: number) =>
  writeFileSync(
    join(dir, "run-loop.lock"),
    JSON.stringify({ pid, start: 0, pst: "", token: "t", by: "host/run-1" }),
  );
const GONE = 2 ** 22 + 12345;
const none = () => false;
beforeEach(() => {
  tmp = makeTmpDir("run-start-");
  dir = join(tmp.path, ".parity");
  mkdirSync(dir);
  state(CONFIRMED);
});
afterEach(() => tmp.cleanup());

describe("may the hub start the run loop", () => {
  it("only with a confirmed autonomous contract, no live loop and no plugin session in its pane", () => {
    state({});
    expect(runStartRefusal(dir, none)).toContain("not confirmed");
    state({ autonomy: { confirmedAt: "2026-01-01T00:00:00Z", mode: "supervised" } });
    expect(runStartRefusal(dir, none)).toContain("supervised");
    state(CONFIRMED);
    expect(runStartRefusal(dir, none)).toBeNull();
    lease(process.pid);
    expect(runStartRefusal(dir, none)).toContain("host/run-1");
    // A lease its process left behind is no conductor (false-positive guard).
    lease(GONE);
    expect(runStartRefusal(dir, none)).toBeNull();
    writeFileSync(join(dir, "pane.json"), JSON.stringify({ pane: "%3", socket: "/tmp/s" }));
    const seen: string[] = [];
    const live = (p: string, s?: string) => {
      seen.push(`${p} ${s}`);
      return true;
    };
    expect(runStartRefusal(dir, live)).toContain("tmux pane %3");
    expect(seen).toEqual(["%3 /tmp/s"]);
    // A pane that is gone conducts nothing.
    expect(pluginSession(dir, none)).toBeNull();
  });
});

describe("a pane.json its session left behind", () => {
  afterEach(() => vi.unstubAllEnvs());
  const pane = (prints: string, ts = "2026-01-01T00:00:00Z") => {
    const tmux = join(tmp.path, "tmux");
    writeFileSync(tmux, `#!/bin/sh\necho "${prints}"\n`, { mode: 0o755 });
    vi.stubEnv("PARITY_TMUX_BIN", tmux);
    writeFileSync(join(dir, "pane.json"), JSON.stringify({ pane: "%3", socket: "/tmp/s", ts }));
  };

  it("is no conductor once the pane is back at its shell, and is one while a script runs the session", () => {
    vi.stubEnv("TMUX_PANE", "%9");
    pane("%3 1 claude");
    expect(pluginSession(dir)).toContain("tmux pane %3");
    const idle = spawn("sleep", ["30"]);
    try {
      pane(`%3 ${idle.pid} zsh`);
      expect(pluginSession(dir)).toBeNull();
      // This process has a child (`idle`), as a script that started the session does.
      pane(`%3 ${process.pid} bash`);
      expect(pluginSession(dir)).toContain("tmux pane %3");
    } finally {
      idle.kill();
    }
  });

  it("is no conductor when the hub itself was started in that terminal, but is inside a Claude session", () => {
    pane("%3 1 bun");
    vi.stubEnv("TMUX_PANE", "%3");
    vi.stubEnv("TMUX", "/tmp/s,1,0");
    vi.stubEnv("CLAUDECODE", "");
    expect(pluginSession(dir)).toBeNull();
    vi.stubEnv("CLAUDECODE", "1");
    expect(pluginSession(dir)).toContain("tmux pane %3");
    // The hub went to the background and a session opened in its terminal: its mark is newer than this process.
    vi.stubEnv("CLAUDECODE", "");
    const now = new Date().toISOString();
    pane("%3 1 claude", now);
    expect(pluginSession(dir)).toContain("tmux pane %3");
    // That session ended: what is left under the shell, or in the foreground, is this process and its parents.
    const bin = join(tmp.path, "bin");
    mkdirSync(bin, { recursive: true });
    const under = (...pids: number[]) =>
      writeFileSync(join(bin, "pgrep"), `#!/bin/sh\nprintf '${pids.join("\\n")}\\n'\n`, {
        mode: 0o755,
      });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    for (const foreground of ["zsh", "bun"]) {
      pane(`%3 77 ${foreground}`, now);
      under(process.ppid);
      expect(pluginSession(dir)).toBeNull();
      under(process.ppid, 1);
      expect(pluginSession(dir)).toContain("tmux pane %3");
    }
    pane("%3 1 bun");
    expect(pluginSession(dir)).toBeNull();
    // The same pane id on another tmux server is another pane.
    vi.stubEnv("CLAUDECODE", "");
    vi.stubEnv("TMUX", "/tmp/other,1,0");
    expect(pluginSession(dir)).toContain("tmux pane %3");
  });
});

describe("what the screens say", () => {
  const start = (id: string) => emitEvent(dir, "run-loop-start", { id, by: `host/${id}` });
  const end = (id: string, e: object) => emitEvent(dir, "run-loop-end", { id, ...e });

  it("never started, running, and on the usage limit until when", () => {
    expect(runView(dir, { paneAlive: none })).toMatchObject({ state: "idle", questions: [] });
    start("run-1");
    lease(process.pid);
    expect(runView(dir, { paneAlive: none })).toMatchObject({ state: "running", by: "host/run-1" });
    const until = new Date(Date.now() + 3_600_000).toISOString();
    emitEvent(dir, "run-loop-wait", { id: "run-1", for: "limit", until, reason: "the limit" });
    expect(runView(dir, { paneAlive: none })).toMatchObject({ state: "limit", until });
    // Past it, it is running again: the loop tries.
    expect(runView(dir, { paneAlive: none, now: Date.now() + 7_200_000 }).state).toBe("running");
  });

  it("a loop whose process died, or the hub restarted, is paused, and goes on from its record", () => {
    start("run-1");
    lease(GONE);
    const v = runView(dir, { paneAlive: none });
    expect(v).toMatchObject({ state: "paused", refusal: null });
    expect(v.reason).toContain("start it again");
  });

  it("waiting for a person with the question, paused, done and failed, from the loop's end", () => {
    const q = parkQuestion(dir, {
      code: "agent",
      kind: "hard-stop",
      question: "Which source?",
      untrusted_client_note: "use the new one",
      applied: "blocked",
      blocks: "x",
      phase: "run",
    });
    expect(q.ok).toBe(true);
    const cases: Array<[object, string]> = [
      [{ end: "waiting", why: "answer", reason: "a person" }, "waiting"],
      [{ end: "paused", why: "stopped", reason: "paused in the hub by ana" }, "paused"],
      [{ end: "stop", why: "owner", reason: "q-1 was answered stop" }, "paused"],
      [{ end: "stop", why: "done", reason: "the migration is done" }, "done"],
      [{ end: "stuck", reason: "no progress" }, "failed"],
      [{ end: "failed", reason: "cannot read" }, "failed"],
    ];
    expect(cases.length).toBe(6);
    cases.forEach(([e, want], i) => {
      start(`run-${i}`);
      end(`run-${i}`, e);
      const v = runView(dir, { paneAlive: none });
      expect(v.state, JSON.stringify(e)).toBe(want);
      expect(v.reason).toBe((e as { reason: string }).reason);
    });
    start("run-w");
    end("run-w", { end: "waiting", why: "answer", reason: "a person" });
    expect(runView(dir, { paneAlive: none }).questions).toEqual([
      {
        ...{ id: expect.any(String), question: "Which source?" },
        untrusted_client_note: "use the new one",
      },
    ]);
  });
});

// "Tentar de novo" promises "O passo roda outra vez": a run that ended on that question reads the answer only at
// its next start, and the person had to find "Retomar" too. The answer says whether a screen should start it.
describe("an answer that tells the run to go on", () => {
  const ask = (id: string, code = "run-step-failed") =>
    parkQuestion(dir, {
      id,
      code: code as never,
      kind: "hard-stop",
      question: "golden failed twice. Fix what stops it, then answer retry, or stop.",
      options: ["retry", "stop"],
      applied: "blocked",
      blocks: `run: ${id}`,
      phase: "run",
    });
  let n = 0;
  const ended = (e: object) => {
    const id = `run-${++n}`;
    emitEvent(dir, "run-loop-start", { id });
    emitEvent(dir, "run-loop-end", { id, ...e });
  };
  const answer = (id: string, a: string) => {
    expect(answerQuestion(dir, id, a).ok).toBe(true);
    return answerResumesRun(dir, id, a);
  };

  it("starts a run that ended waiting on it, for retry and the answers that mean the same", () => {
    const goes = ["retry", "Retry", "done", "merged", "seen", "advance", "spa", "reload"];
    expect(goes.length).toBe(8);
    goes.forEach((a, i) => {
      expect(ask(`q-${i}`).ok).toBe(true);
      ended({ end: "waiting", why: "answer", reason: "a person" });
      expect(answer(`q-${i}`, a), a).toBe(true);
    });
  });

  it("is what ANSWER_QUESTION tells the screen, which then starts the run as Retomar does", async () => {
    const call = async (id: string, a: string) => {
      const t = hubTools({ planDir: dir, output: dir }, "web").find(
        (x) => x.name === "ANSWER_QUESTION",
      );
      const r = await t?.handler({ id, answer: a });
      const c = r?.content[0];
      return JSON.parse(c?.type === "text" ? c.text : "{}");
    };
    ask("q-1");
    ask("q-2");
    ended({ end: "waiting", why: "answer", reason: "a person" });
    const stop = await call("q-1", "stop");
    expect(stop).toMatchObject({ ok: true });
    expect(stop.goOn).toBeUndefined();
    expect(await call("q-2", "retry")).toMatchObject({ ok: true, goOn: true });
  });

  it("never for a stop, a refusal or a typed value, nor while another question still holds the run", () => {
    ask("q-a");
    ask("q-b");
    ended({ end: "waiting", why: "answer", reason: "a person" });
    expect(answer("q-a", "stop")).toBe(false);
    expect(answer("q-b", "200")).toBe(false);
    ask("q-c");
    ask("q-d");
    // q-d is still open and blocks: answering q-c alone would start a run that stops on q-d at once.
    expect(answer("q-c", "retry")).toBe(false);
    // A question whose default was applied holds nothing: the run went on past it.
    parkQuestion(dir, {
      id: "q-e",
      code: "agent",
      kind: "judgement",
      question: "Which font?",
      applied: "as-is",
      blocks: "font",
      phase: "run",
    });
    expect(answer("q-d", "retry")).toBe(true);
  });

  it("not over a person's pause or stop, nor a run that runs or never ran", () => {
    ask("q-1");
    // Never started: "Começar" is the contract's, not an answer's.
    expect(answer("q-1", "retry")).toBe(false);
    ask("q-2");
    ended({ end: "paused", why: "stopped", reason: "paused in the hub by ana" });
    expect(answer("q-2", "retry")).toBe(false);
    ask("q-3");
    ended({ end: "stop", why: "owner", reason: "q-0 was answered stop" });
    expect(answer("q-3", "retry")).toBe(false);
    // ...except the one question that asks to undo that stop.
    ask("q-4", "run-loop-restarted");
    expect(answer("q-4", "retry")).toBe(true);
    ask("q-5");
    ended({ end: "waiting", why: "answer", reason: "a person" });
    emitEvent(dir, "run-loop-start", { id: "run-live" });
    lease(process.pid);
    expect(answer("q-5", "retry")).toBe(false);
  });
});

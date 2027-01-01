import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refusedText } from "../../../cockpit/src/lib/session-words.ts";
import type { MigrationEvent } from "../../src/events.ts";
import { refusalOf, sessionChat } from "../../src/hub/chat.ts";
import { sessionsView } from "../../src/hub/sessions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The three "errors" of a discovery session that ended well, as the hub's dispatch recorded them.
const NOT_GRANTED =
  "PreToolUse:Bash hook error: parity policy (not-granted): Bash is not one of scout's tools.";
const NOT_FOUND = "File does not exist. Note: your current working directory is /work/acme/target.";
const DELEGATION =
  "PreToolUse:Agent hook error: parity policy (delegation): `scout` may dispatch only `parity:runner` (for a command it may not run itself).";
// What stops work: a build that fails.
const FAILED = "Exit code 2\nsrc/Header.tsx(3,1): error TS2304: Cannot find name 'Foo'.";

describe("an error result: a no, a not-there, or what went wrong", () => {
  it("tells the policy's refusals and a missing file from a real failure", () => {
    expect(refusalOf(NOT_GRANTED)).toEqual({ why: "not-granted", tool: "Bash" });
    expect(refusalOf(NOT_FOUND)).toEqual({ why: "not-found" });
    expect(refusalOf(DELEGATION)).toEqual({ why: "delegation", tool: "Agent" });
    expect(refusalOf('Not approved: the owner answered "no" (q-1)')).toEqual({ why: "denied" });
    expect(
      refusalOf("PreToolUse:Write hook error: parity policy (outside): not in the worktree"),
    ).toEqual({ why: "policy", tool: "Write" });
    // A false-positive guard: a failure that mentions a missing module or a policy in prose is still a failure.
    expect(refusalOf(FAILED)).toBeUndefined();
    expect(refusalOf("npm ERR! the security policy blocked this package")).toBeUndefined();
  });

  it("says each in a plain sentence, and that it went on only when it did", () => {
    expect(refusedText({ why: "not-granted", tool: "Bash" }, "Bash · cat .parity/x", true)).toBe(
      "Tentou usar Bash, que este agente não tem; seguiu sem ele.",
    );
    expect(refusedText({ why: "not-found" }, "Read · /work/acme/.parity/routes.json", true)).toBe(
      "Procurou o arquivo routes.json, que não existe; seguiu sem ele.",
    );
    expect(
      refusedText({ why: "delegation", tool: "Agent" }, "→ web-fetch: fingerprint the home", true),
    ).toBe("Tentou chamar o ajudante web-fetch, que ele não pode chamar; seguiu sozinho.");
    expect(refusedText({ why: "not-granted", tool: "Bash" }, undefined, false)).toBe(
      "Tentou usar Bash, que este agente não tem.",
    );
  });
});

describe("a session's conversation and state, both ways", () => {
  let t: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    t = makeTmpDir();
    dir = join(t.path, ".parity");
    mkdirSync(join(dir, "steps"), { recursive: true });
  });
  afterEach(() => t.cleanup());

  const ledger = (id: string, results: Array<{ tool: string; input: object; error?: string }>) => {
    let seq = 0;
    const step = (o: object) =>
      JSON.stringify({
        dispatchId: id,
        seq: ++seq,
        ts: `2027-01-01T01:51:${String(20 + seq).padStart(2, "0")}.000Z`,
        toolUseId: null,
        parentAgent: null,
        ...o,
      });
    const lines = results.flatMap((r, k) => [
      step({ type: "tool-start", toolUseId: `tu-${k}`, toolName: r.tool, input: r.input }),
      step({ type: "tool-end", toolUseId: `tu-${k}`, isError: !!r.error, output: r.error ?? "ok" }),
    ]);
    writeFileSync(
      join(dir, "steps", `${id}.jsonl`),
      `${[...lines, step({ type: "text", text: "done" })].join("\n")}\n`,
    );
  };
  const start = (id: string): MigrationEvent => ({
    ts: "2027-01-01T01:51:20.000Z",
    type: "agent-start",
    agent: "parity:scout",
    id,
    task: "t",
    source: "dispatch",
  });

  it("a session that ended well: its three no's are tagged, none reads as a failure, and it is not failed", () => {
    ledger("d-ok", [
      { tool: "Bash", input: { command: "cat x" }, error: NOT_GRANTED },
      { tool: "Read", input: { file_path: "/w/routes.json" }, error: NOT_FOUND },
      { tool: "Agent", input: { subagent_type: "web-fetch", description: "x" }, error: DELEGATION },
      { tool: "Read", input: { file_path: "/w/intake.json" } },
    ]);
    const events = [
      start("d-ok"),
      {
        ts: "2027-01-01T01:51:43.000Z",
        type: "agent-stop",
        agent: "parity:scout",
        id: "d-ok",
        ok: true,
        status: "done",
      },
    ];
    const errors = sessionChat(events, "d-ok", [], undefined, dir).items.filter(
      (i) => i.kind === "error",
    );
    expect(errors).toHaveLength(3);
    expect(errors.every((i) => i.refusal)).toBe(true);
    const e = sessionsView(events, Date.parse("2027-01-01T02:00:00.000Z"))
      .groups.flatMap((g) => g.entries)
      .find((x) => x.key === "d-ok");
    expect(e).toMatchObject({ state: "finished", ok: true });
    expect(e?.reason).toBeUndefined();
  });

  it("a session that failed: its failure is an error, never a refusal, and the reason it stopped is there", () => {
    ledger("d-bad", [
      { tool: "Bash", input: { command: "cat x" }, error: NOT_GRANTED },
      { tool: "Bash", input: { command: "bun run build" }, error: FAILED },
    ]);
    const events = [
      start("d-bad"),
      {
        ts: "2027-01-01T01:52:00.000Z",
        type: "agent-stop",
        agent: "parity:scout",
        id: "d-bad",
        ok: false,
        status: "failed",
        reason: "the build did not pass",
      },
    ];
    const errors = sessionChat(events, "d-bad", [], undefined, dir).items.filter(
      (i) => i.kind === "error",
    );
    expect(errors).toHaveLength(2);
    expect(errors.map((i) => !!i.refusal)).toEqual([true, false]);
    const e = sessionsView(events, Date.parse("2027-01-01T02:00:00.000Z"))
      .groups.flatMap((g) => g.entries)
      .find((x) => x.key === "d-bad");
    expect(e).toMatchObject({ state: "finished", ok: false, reason: "the build did not pass" });
  });
});

/**
 * One fake agent for both workers of container-worker.test.ts: in this process for the local worker, inside the
 * fake container (container-entry.fixture.ts) for the other. It records what it was given in `<state>/agent.json`,
 * leaves an event, and commits and pushes `fix.txt` on its branch; `slow` waits for its stop instead, `brief`
 * checks the paths of its brief and writes its output there, `loud` writes more log than a container may give back, `relay` makes a model call on the credential it got,
 * `report` keeps its prompt and replies `say-<id>` once every task that has such a file runs.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { emitEvent } from "../../src/events.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

export const fakeAgent =
  (state: string, mode?: string) =>
  async (i: DispatchInput): Promise<DispatchResult> => {
    const end = (status: DispatchResult["status"]): DispatchResult => ({
      ...{ status, dispatchId: String(i.id), sessionId: null },
      ...{ costUsd: null, stepsLost: 0 },
    });
    writeFileSync(
      join(state, "agent.json"),
      JSON.stringify({
        credential: i.credential?.() ?? null,
        tools: i.tools?.(i.agent) ?? null,
        env: i.env ?? null,
        approvals: i.approvals?.closed ?? null,
        modelRelay: i.modelRelay ?? null,
        procEnv: process.env,
      }),
    );
    // As the real dispatch names it (dispatch.ts): the container worker has to take it back by that name.
    emitEvent(i.dir, "agent-start", { id: i.id, agent: `parity:${i.agent}` });
    if (mode === "brief") {
      // What it was told and which of the paths in it are not there: the walk in container-worker.test.ts.
      const named = (text: string): string[] =>
        text.match(/(?<![\w.:~/-])\/[\w.@+~-]+(?:\/[\w.@+~-]+)+/g) ?? [];
      const paths = named(i.prompt);
      // And the ones its findings name in turn: a file that came with paths of nowhere is as blind as none.
      const findings = paths.find((p) => p.endsWith("findings.json"));
      if (findings) paths.push(...named(readFileSync(findings, "utf8")));
      // What it is to write need not be there yet, only its folder.
      const outs = [...i.prompt.matchAll(/^(?:issues_path|review_path): (.+)$/gm)].map((m) => m[1]);
      const out = outs.at(-1);
      if (out) writeFileSync(out, JSON.stringify({ issues: [], by: i.agent, saw: paths }));
      const missing = paths.filter((p) => !existsSync(outs.includes(p) ? dirname(p) : p));
      writeFileSync(
        join(state, "brief.json"),
        JSON.stringify({
          prompt: i.prompt,
          paths,
          missing,
          baseline: readdirSync(i.dir).includes("gate-baseline.json"),
        }),
      );
      return end("done");
    }
    if (mode === "relay") {
      // A model call as Claude Code makes it, on what it was handed.
      const own = i.credential?.();
      const env = own && "env" in own ? own.env : {};
      // Its own model, then one its task may not call.
      const call = (model: string) =>
        fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model, max_tokens: 100 }),
        });
      const res = await call("claude-sonnet-5-5");
      const other = await call("claude-opus-5-5");
      writeFileSync(
        join(state, "relay.json"),
        JSON.stringify({
          ...{ status: res.status, body: await res.text() },
          refused: { status: other.status, body: await other.text() },
        }),
      );
      return end("done");
    }
    if (mode === "report") {
      writeFileSync(join(state, `on-${i.id}`), i.prompt);
      const say = join(state, `say-${i.id}`);
      if (!existsSync(say)) return end("done");
      const all = readdirSync(state).filter((f) => f.startsWith("say-"));
      while (!all.every((f) => existsSync(join(state, f.replace("say-", "on-")))))
        await new Promise((next) => setTimeout(next, 20));
      return { ...end("done"), ok: true, text: readFileSync(say, "utf8") };
    }
    if (mode === "loud") {
      appendFileSync(join(i.dir, "events.jsonl"), `${"x".repeat(5 << 20)}\n`);
      return end("done");
    }
    if (mode === "slow") {
      // Already stopped on a loaded machine: that event does not come twice.
      if (!i.signal?.aborted)
        await new Promise((stop) => i.signal?.addEventListener("abort", stop, { once: true }));
      return end("aborted");
    }
    const branch = git(i.cwd, "symbolic-ref", "--short", "-q", "HEAD");
    writeFileSync(join(i.cwd, "fix.txt"), "x\n");
    git(i.cwd, "add", "-A");
    git(i.cwd, "-c", "user.name=qa", "-c", "user.email=qa@example.com", "commit", "-qm", "fix");
    git(i.cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return end("done");
  };

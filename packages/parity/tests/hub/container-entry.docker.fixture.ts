/**
 * What container-worker.docker.test.ts runs inside the real image: the real entry (`workerTaskCommand`) with a
 * fake agent in place of the dispatch, so no model is called. The test bundles it (the image installs only the
 * production dependencies, so the sources do not run there as they are).
 *
 * The agent reads the files its brief names, the source at the cut among them, writes what it read with the user
 * it runs as, and commits and pushes that on its branch. Told `mode: relay`, it looks for a model key everywhere it
 * can read (its environment, PID 1's, every file of the task's root, `/tmp` and its home), then calls the model on the
 * credential it was handed, and says both in its result.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerTaskCommand } from "../../src/hub/worker-task.ts";

const fact = (prompt: string, k: string) =>
  new RegExp(`^${k}: (.+)$`, "m").exec(prompt)?.[1] as string;
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).trim();

/** Any Anthropic key, by its shape: the test's own is not known in here, which is the point. */
const KEY = /sk-ant-[\w-]{8,}/;

function scan(roots: string[]): { scanned: number; hits: string[] } {
  const hits: string[] = [];
  let scanned = 0;
  const walk = (p: string) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const f of readdirSync(p)) walk(join(p, f));
      return;
    }
    if (!st.isFile()) return;
    scanned++;
    try {
      if (KEY.test(readFileSync(p, "latin1"))) hits.push(p);
    } catch {
      /* unreadable to this user: nothing it could read either */
    }
  };
  for (const r of roots) walk(r);
  return { scanned, hits };
}

process.exit(
  await workerTaskCommand({
    dispatch: async (i) => {
      if (/^mode: relay$/m.test(i.prompt)) {
        const own = i.credential?.();
        const env = own && "env" in own ? own.env : {};
        const files = scan(["/app", "/tmp", "/home/sandbox"]);
        const environs = ["/proc/self/environ", "/proc/1/environ"].flatMap((f) => {
          try {
            return [readFileSync(f, "latin1")];
          } catch {
            return [];
          }
        });
        const res = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
          method: "POST",
          headers: { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` },
          // The fixer's own model: the relay passes no other (#1025's review).
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 1 }),
        }).catch((e) => ({ status: String(e.cause?.code ?? e.message) }));
        const report = {
          ...files,
          environs: environs.length,
          inEnv: [JSON.stringify(process.env), JSON.stringify(env), ...environs].filter((t) =>
            KEY.test(t),
          ).length,
          handed: Object.keys(env).sort(),
          relay: res.status,
        };
        return {
          ...{ status: "done", dispatchId: String(i.id), sessionId: null, costUsd: null },
          ...{ stepsLost: 0, text: JSON.stringify(report) },
        };
      }
      const plan = readFileSync(fact(i.prompt, "plan_path"), "utf8");
      const hero = readFileSync(join(fact(i.prompt, "source_dir"), "sections/Hero.tsx"), "utf8");
      const who = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
      writeFileSync(join(i.cwd, "proof.txt"), [plan, hero.trim(), who].join("\n"));
      git(i.cwd, "add", "-A");
      git(i.cwd, "commit", "-qm", "read the brief");
      git(
        i.cwd,
        "push",
        "-q",
        "origin",
        `HEAD:refs/heads/${git(i.cwd, "symbolic-ref", "--short", "HEAD")}`,
      );
      return {
        status: "done",
        dispatchId: String(i.id),
        sessionId: null,
        costUsd: null,
        stepsLost: 0,
      };
    },
  }),
);

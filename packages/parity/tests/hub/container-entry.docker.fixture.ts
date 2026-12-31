/**
 * What container-worker.docker.test.ts runs inside the real image: the real entry (`workerTaskCommand`) with a
 * fake agent in place of the dispatch, so no model is called. The test bundles it (the image installs only the
 * production dependencies, so the sources do not run there as they are).
 *
 * The agent reads the files its brief names, the source at the cut among them, writes what it read with the user
 * it runs as, and commits and pushes that on its branch.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerTaskCommand } from "../../src/hub/worker-task.ts";

const fact = (prompt: string, k: string) =>
  new RegExp(`^${k}: (.+)$`, "m").exec(prompt)?.[1] as string;
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).trim();

process.exit(
  await workerTaskCommand({
    dispatch: async (i) => {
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

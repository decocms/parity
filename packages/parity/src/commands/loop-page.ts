/** `parity loop page <path>`: what the hub's page loop would do next, and with `--run` the loop itself (#905). */
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { readJson } from "../hub/data.ts";
import { github, nameOf, parityProcess, runPageLoop } from "../hub/page-loop.ts";
import { loadRouterInput } from "../hub/router-input.ts";
import { route } from "../hub/router.ts";
import { localWorker } from "../hub/worker.ts";

/** Exit 0: it stopped at its target (or only looked). 1: it ended before that. 2: it could not run. */
export async function loopPageCommand(
  page: string,
  opts: { dir: string; run?: boolean; json?: boolean },
): Promise<number> {
  const dir = resolve(opts.dir);
  const say = (json: object, text: string) => console.log(opts.json ? JSON.stringify(json) : text);
  try {
    if (!opts.run) {
      const { state, results } = loadRouterInput(dir, page, {
        now: Date.now(),
        worker: hostname(),
      });
      const d = route(state, results);
      say(d, `${nameOf(d)}\n  ${d.reason}\nNothing was started: --run starts the loop.`);
      return 0;
    }
    const target = dirname(dir);
    const repo = readJson<{ target?: { repo?: string } }>(`${dir}/migration.json`)?.target?.repo;
    const stop = new AbortController();
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.once(s, () => stop.abort(new Error(`stopped by ${s}`)));
    const out = await runPageLoop(
      { dir, page, signal: stop.signal },
      {
        worker: localWorker({ dir, repoDir: target }),
        parity: parityProcess(dir),
        github: github(dir, target, repo),
      },
    );
    const more = [
      ...out.questions.map((q) => `  open question: ${q}`),
      ...out.kept.map((k) => `  kept ${k.path}: ${k.why}`),
    ];
    say(out, [`${out.end}${out.why ? ` (${out.why})` : ""}: ${out.reason}`, ...more].join("\n"));
    return out.end === "failed" ? 2 : out.end === "stop" && out.why === "target" ? 0 : 1;
  } catch (e) {
    console.error(`parity loop page: ${(e as Error).message}`);
    return 2;
  }
}

/** `parity loop run`: what the hub's run loop would do next, and with `--run` the loop itself (#965). */
import { resolve } from "node:path";
import { closedApprovals } from "../hub/approval-seal.ts";
import { workerRefusal } from "../hub/container-worker.ts";
import { type RunLoopOutcome, runNameOf, runRunLoop } from "../hub/run-loop.ts";
import { loadRunInput } from "../hub/run-router-input.ts";
import { runRoute } from "../hub/run-router.ts";
import { runSteps } from "../hub/run-steps.ts";
import { OUTSIDE_HUB, orgAccess, runPageLoopIn } from "./loop-page.ts";

/** Exit 0: it stopped because the migration is done (or only looked). 1: it ended before that. 2: it could not run. */
export async function loopRunCommand(opts: {
  dir: string;
  run?: boolean;
  json?: boolean;
}): Promise<number> {
  const dir = resolve(opts.dir);
  const say = (json: object, text: string) => console.log(opts.json ? JSON.stringify(json) : text);
  try {
    if (!opts.run) {
      const d = runRoute(loadRunInput(dir, { now: Date.now() }));
      say(d, `${runNameOf(d)}\n  ${d.reason}\nNothing was started: --run starts the loop.`);
      return 0;
    }
    const access = orgAccess(dir);
    const missing = access?.missing();
    // Said once and before the run is claimed, not as a failed page loop and a question.
    if (missing) throw new Error(missing);
    const refused = await workerRefusal({ dir, credential: access?.credential });
    if (refused) throw new Error(refused);
    const stop = new AbortController();
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.once(s, () => stop.abort(new Error(`stopped by ${s}`)));
    const out: RunLoopOutcome = await runRunLoop(
      { dir, signal: stop.signal },
      {
        page: (page, signal) =>
          runPageLoopIn(dir, page, {
            credential: access?.credential,
            tools: access?.tools,
            git: access?.git,
            approvals: access ? closedApprovals(OUTSIDE_HUB) : undefined,
            signal,
          }),
        ...runSteps(dir, {
          credential: access?.credential,
          tools: access?.tools,
          git: access?.git,
          approvals: access ? closedApprovals(OUTSIDE_HUB) : undefined,
        }),
      },
    );
    const more = [
      ...out.questions.map((q) => `  open question: ${q}`),
      ...(out.feedback
        ? [`  feedback about parity recorded: ${out.feedback} (parity feedback list)`]
        : []),
    ];
    say(out, [`${out.end}${out.why ? ` (${out.why})` : ""}: ${out.reason}`, ...more].join("\n"));
    return out.end === "failed" ? 2 : out.end === "stop" && out.why === "done" ? 0 : 1;
  } catch (e) {
    console.error(`parity loop run: ${(e as Error).message}`);
    return 2;
  }
}

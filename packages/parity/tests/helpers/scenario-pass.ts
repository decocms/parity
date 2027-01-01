import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let n = 0;

/**
 * What `parity run --only scenarios` leaves in its `--output`, for a scripted `parity`: every asked scenario captured
 * and readable on both sides of every asked page (unless `over` says otherwise), with `issues`. Returns what the
 * command prints on stdout with `--json -`: the metadata line that names its run, which is how the hub finds it.
 */
export function writeScenarioPass(
  args: string[],
  issues: object[] = [],
  over: (c: Record<string, unknown>) => Record<string, unknown> = (c) => c,
  id = `sc-${++n}`,
): string {
  const at = (f: string) => args[args.indexOf(f) + 1] as string;
  const requested = at("--scenario").split(",");
  const captures = requested.flatMap((scenario) =>
    at("--pages")
      .split(",")
      .flatMap((p) =>
        (["prod", "cand"] as const).map((side) =>
          over({
            ...{ scenario, key: `${p}::mobile::${scenario}`, viewport: "mobile", side },
            ...{ status: 200, finalUrl: `https://${side}.example.com${p}` },
          }),
        ),
      ),
  );
  const runDir = join(at("--output"), "runs", id);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "report.json"),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      scenarioRun: { requested, captures },
      issues,
      checks: [],
    }),
  );
  return `${JSON.stringify({ type: "metadata", schemaVersion: "1.0", runId: id })}\n`;
}

/** Is this `parity` call the scenario pass? */
export const isScenarioPass = (args: string[]) =>
  args[0] === "run" && args[args.indexOf("--only") + 1] === "scenarios";

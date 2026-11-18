import chalk from "chalk";
import { type LaunchOptions, launchMigration, planLaunch, readIntakeFile, realExec } from "../intake/launch.ts";

export interface MigrateNewOptions extends Omit<LaunchOptions, "intake"> {
  intake: string;
  dryRun?: boolean;
}

/** `parity migrate new --intake <file>` — see docs/cli.md ("Starting a migration from an intake"). */
export async function migrateNewCommand(opts: MigrateNewOptions): Promise<number> {
  try {
    const launch: LaunchOptions = { ...opts, intake: readIntakeFile(opts.intake) };
    if (opts.dryRun) {
      const plan = planLaunch(launch, realExec);
      console.log(`${chalk.bold(plan.session)} -> ${plan.dir}`);
      for (const s of plan.steps) console.log(`  ${s.what}: ${chalk.dim(s.cmd.join(" "))}`);
      return 0;
    }
    const { plan, migrate } = await launchMigration(launch);
    console.log(`started ${plan.session} in ${plan.dir}`);
    if (migrate === "sent") console.log("sent /parity:migrate");
    else console.error(chalk.yellow(`/parity:migrate not typed (${migrate}); attach with: tmux attach -t ${plan.session}`));
    return 0;
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    return 1;
  }
}

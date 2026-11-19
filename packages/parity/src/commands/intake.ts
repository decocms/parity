import { readFileSync } from "node:fs";
import chalk from "chalk";
import { detectDecoTanstackMajor } from "../migrate/sources/index.ts";
import { detectUrl } from "../intake/detect.ts";
import { intakeGaps } from "../intake/gaps.ts";
import { intakeJsonSchema, parseIntake } from "../intake/schema.ts";
import { listTargets } from "../migrate/targets/index.ts";

/** `parity intake validate|schema|targets|detect|gaps` — see docs/cli.md ("Intake"). */
function load(file: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { errors: [`cannot read ${file}: ${(e as Error).message}`] };
  }
  return parseIntake(raw);
}

export function intakeValidateCommand(file: string, opts: { json?: boolean }): number {
  const { intake, errors } = load(file);
  if (opts.json) console.log(JSON.stringify({ ok: !!intake, errors }));
  else if (intake) console.log(chalk.green(`intake ok — ${intake.site.prodUrl ?? intake.source?.design?.file ?? intake.site.brand ?? ""}`));
  else for (const e of errors) console.error(chalk.red(e));
  return intake ? 0 : 1;
}

export function intakeSchemaCommand(): number {
  console.log(JSON.stringify(intakeJsonSchema(), null, 2));
  return 0;
}

export function intakeTargetsCommand(): number {
  console.log(JSON.stringify(listTargets(), null, 2));
  return 0;
}

export function intakeGapsCommand(file: string): number {
  const { intake, errors } = load(file);
  if (!intake) {
    console.error(errors.join("\n"));
    return 1;
  }
  console.log(JSON.stringify(intakeGaps(intake), null, 2));
  return 0;
}

export async function intakeDetectCommand(opts: { url: string; json?: boolean; dir?: string; target?: string }): Promise<number> {
  try {
    // The page cannot show the @decocms/blocks major; a local checkout can.
    const frameworkMajor = opts.dir ? detectDecoTanstackMajor(opts.dir) : undefined;
    const d = await detectUrl(opts.url, undefined, { frameworkMajor, target: opts.target });
    console.log(JSON.stringify(d, null, opts.json ? 0 : 2));
    return 0;
  } catch (e) {
    console.error(chalk.red(`detect failed: ${(e as Error).message}`));
    return 1;
  }
}

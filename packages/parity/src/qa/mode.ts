import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Intake, parseIntake } from "../intake/schema.ts";
import { type QaProfile, qaProfile } from "./profiles.ts";

/**
 * Standalone QA mode: a `.parity/` dir with an `intake.json` that carries a `qa` block and NO
 * `migration.json`. The orchestrator's state file wins whenever it exists, so a migration is never
 * re-judged by the standalone rules, whatever its intake says. No intake, or one without a `qa`
 * block, or one that does not parse, is not standalone either: it keeps today's behavior.
 */
export interface StandaloneContext {
  intake: Intake;
  qa: NonNullable<Intake["qa"]>;
  profile: QaProfile;
}

export function readIntake(dir: string): Intake | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"));
    return parseIntake(raw).intake ?? null;
  } catch {
    return null;
  }
}

export function standaloneContext(dir: string): StandaloneContext | null {
  if (existsSync(join(dir, "migration.json"))) return null;
  const intake = readIntake(dir);
  if (!intake?.qa) return null;
  const profile = qaProfile(intake.qa.profile);
  return profile ? { intake, qa: intake.qa, profile } : null;
}

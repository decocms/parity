import { existsSync } from "node:fs";
import { join } from "node:path";
import { type QaContract, readQaContract } from "./contract.ts";
import { type QaProfile, qaProfile } from "./profiles.ts";

/**
 * Standalone QA mode: a `.parity/` dir with a `qa.json` and NO `migration.json`. The orchestrator's
 * state file wins whenever it exists, so a migration is never re-judged by the standalone rules.
 * `intake.json` does not decide the mode and QA never writes it: it is the migration contract.
 * (`parity milestones` still reads its `scope.milestones`, as it does in any dir: that loader is
 * shared and predates QA.)
 *
 * A `qa.json` that does not parse is its own answer (`invalid`), not "no QA here": falling through
 * to the migration reader would judge a QA dir by rules that do not apply to it, and the owner would
 * never learn that the file they wrote is being ignored.
 */
export interface StandaloneContext {
  qa: QaContract;
  profile: QaProfile;
  /** Absolute path of the qa.json read: the evidence of an attestation. */
  path: string;
}

export type Standalone =
  | { state: "ok"; ctx: StandaloneContext }
  | { state: "invalid"; errors: string[]; path: string; profile?: string };

export function standaloneContext(dir: string): Standalone | null {
  if (existsSync(join(dir, "migration.json"))) return null;
  const read = readQaContract(dir);
  if (read.state === "absent") return null;
  if (read.state === "invalid") return read;
  // The schema already restricts `profile` to a known id, so this cannot miss; checked anyway so a
  // profile removed from the table reads as invalid rather than throwing.
  const profile = qaProfile(read.contract.profile);
  if (!profile) return { state: "invalid", path: read.path, errors: [`profile: ${read.contract.profile} is not a profile`] };
  return { state: "ok", ctx: { qa: read.contract, profile, path: read.path } };
}

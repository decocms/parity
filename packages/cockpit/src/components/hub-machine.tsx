import { loadCapacity } from "../lib/hub.ts";
import { machineLimit } from "../lib/machine.ts";
import { AccountChip } from "./auth-gate.tsx";
import { StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

/** The machine the run is on, in every header, only when it limits something. */
const POLL_MS = 15_000;

/**
 * `/api/capacity` is the machine of the screen's scope: unscoped (home, wizard, chat) it is the hub
 * host's; inside a migration it is that migration's (a remote one answers with its own). One chip, and only when the
 * machine limits the run (#1075): four green chips in every header said nothing and cut it at 1280 px.
 */
export function MachineChips() {
  // The one piece every header already has, so who is signed in, and in which organization, is on every page too.
  return <div className="flex min-w-0 items-center gap-2"><AccountChip /><Limit /></div>;
}

function Limit() {
  const c = usePoll(loadCapacity, 0, POLL_MS);
  const l = machineLimit(c);
  if (!l) return null;
  return <span data-testid="machine-chips" className="min-w-0"><StatusChip tone={l.tone} title={l.title} className="max-w-56 truncate">{l.text}</StatusChip></span>;
}

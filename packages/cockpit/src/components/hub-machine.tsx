import { loadCapacity } from "../lib/hub.ts";
import { type ChipTone, headerMachine } from "../lib/machine.ts";
import { AccountChip } from "./auth-gate.tsx";
import { usePoll } from "./hub-time.tsx";

/** The machine the run is on, in every header. */
const POLL_MS = 15_000;

/**
 * `/api/capacity` is the machine of the screen's scope: unscoped (home, wizard, chat) it is the hub
 * host's; inside a migration it is that migration's (a remote one answers with its own). One chip for
 * the three measures: four separate ones cut the header at 1280 px (#1075). Colour only where a measure alerts;
 * a narrow window keeps those and drops the rest.
 */
export function MachineChips() {
  // The one piece every header already has, so who is signed in, and in which organization, is on every page too.
  return <div className="flex min-w-0 items-center gap-2"><AccountChip /><Machine /></div>;
}

const TONE: Partial<Record<ChipTone, string>> = { warn: "text-tone-warn", bad: "text-tone-bad", unknown: "text-tone-warn" };

function Machine() {
  const c = usePoll(loadCapacity, 0, POLL_MS);
  const measures = headerMachine(c);
  if (!measures) return null;
  return (
    <span data-testid="machine-chips" className="inline-flex shrink-0 items-center gap-2.5 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
      {measures.map((m) => (
        <span key={m.id} title={m.title} className={TONE[m.tone] ? `font-medium ${TONE[m.tone]}` : "hidden xl:inline"}>{m.text}</span>
      ))}
    </span>
  );
}

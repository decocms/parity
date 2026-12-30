import { loadCapacity } from "../lib/hub.ts";
import { type ChipTone, fitChip, machineChips } from "../lib/machine.ts";
import { AccountChip } from "./auth-gate.tsx";
import { StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

/** The health of the machine the run is on, in every header: RAM, swap, CPU, disk and how many agents fit. */
const POLL_MS = 15_000;

// An unreadable measure wears the warning colour: it is not "ok", and not as loud as a real alarm.
const toneOf = (t: ChipTone) => (t === "unknown" ? "warn" : t);

/**
 * `/api/capacity` is the machine of the screen's scope: unscoped (home, wizard, chat) it is the hub
 * host's; inside a migration it is that migration's (a remote one answers with its own). Nothing is
 * drawn without a reading, or from a hub that predates the chips, rather than a row of guessed "ok"s.
 */
export function MachineChips() {
  // The one piece every header already has, so who is signed in, and in which organization, is on every page too.
  // First: when a narrow header runs out of room, the machine is what goes.
  return <div className="flex items-center gap-2"><AccountChip /><Chips /></div>;
}

function Chips() {
  const c = usePoll(loadCapacity, 0, POLL_MS);
  const chips = machineChips(c);
  if (!c || !chips) return null;
  const fit = fitChip(c);
  return (
    <div className="hidden items-center gap-1.5 md:flex" data-testid="machine-chips" aria-label="saúde da máquina">
      {chips.map((k) => (
        <StatusChip key={k.id} tone={toneOf(k.tone)} title={`${k.label}: ${k.why}${k.action ? `. O que fazer: ${k.action}` : ""}`}>
          <span className="text-muted-foreground">{k.label}</span>
          <span className="tabular-nums" data-tone={k.tone}>{k.value}</span>
        </StatusChip>
      ))}
      <StatusChip tone={toneOf(fit.tone)} title={fit.title}>{fit.text}</StatusChip>
    </div>
  );
}

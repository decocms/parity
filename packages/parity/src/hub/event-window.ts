/**
 * The newest events a client holds, and the run's step records whatever their age. A screen says "na fila" of a step
 * with no record, so a record that left the window turned a step done hours ago into one still to come. They are few:
 * some dozens in a run. Apart from `data.ts` so the web app trims what it holds by the same rule.
 */
export function eventWindow<E extends { type: string }>(events: E[], newest: number): E[] {
  const cut = events.length - newest;
  return cut > 0 ? [...events.slice(0, cut).filter((e) => STEP_RECORD.test(e.type)), ...events.slice(cut)] : events.slice();
}

/** `port-end`, `porting-end`, `run-loop-end` and `worker-task-end` are work, by the hundred, not steps. */
const STEP_RECORD =
  /^(phase-change|run-step-start|(inventory|discovery|conventions|golden|plan)-start|(?!port-|porting-|run-loop-|worker-|halt-|page-loop-).+-end)$/;

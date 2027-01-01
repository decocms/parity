/**
 * Each computer is a sandbox of its own (#1071): the hub's, with `budget.maxParallel` and its own `parity capacity`,
 * and each joined one, with its `--parallel` and its own. One more agent may start when ANY of them has room. Pure:
 * `route` and the porting loop ask the same question here. What a run may SPEND is asked elsewhere, of the whole run.
 */

/** What the joined computers of a migration are to one more agent of some role. */
export interface Elsewhere {
  /** What they run at once together: added to the hub's own ceiling. */
  ceiling: number;
  /** How many more of this role they can take now, by their own capacity. */
  free: number;
  /** Agents already given a computer: the hub's own, and the joined ones'. */
  placed: { hub: number; joined: number };
}

/**
 * Whether one more agent may start beside the `live` ones, with other computers joined. An agent that started and has
 * no computer yet (its brief is still written) is counted against the room it will take, or a burst would pass every
 * ceiling.
 */
export function roomSomewhere(o: {
  live: number;
  /** `budget.maxParallel`: the hub's own. */
  max: number;
  /** Has the hub's own machine room? Asked last: the answer costs a few processes. */
  hubAdmits: () => boolean;
  more: Elsewhere;
}): boolean {
  const { ceiling, free, placed } = o.more;
  if (o.live >= o.max + ceiling) return false;
  const unplaced = Math.max(0, o.live - placed.hub - placed.joined);
  if (free > unplaced) return true;
  return placed.hub + unplaced - free < o.max && o.hubAdmits();
}

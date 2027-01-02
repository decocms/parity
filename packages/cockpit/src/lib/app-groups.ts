import type { AppRow } from "./hub.ts";

/** The hub's suggestion by kind (`app-decisions.ts`): the group's default, said once in its line. */
export const BY_KIND = { own: "port", native: "port", "third-party": "reuse" } as const;
export const GROUPS = ["own", "native", "third-party"] as const;

/**
 * A row a person must see without opening anything: nobody decided it, a person did, or it is not its kind's default.
 * The rest (a store's 50 own and platform apps, each "refazer, sugestão do hub") pushed the overview 3,000 px down.
 */
export const apart = (a: AppRow) =>
  a.decision === null || a.by !== "suggested" || a.decision !== BY_KIND[a.kind];

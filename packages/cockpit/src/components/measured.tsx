import type { ReactNode } from "react";
import { agoText } from "../lib/accounts.ts";

/** When a reading was taken, with how long ago: `02/01/2027 10:00 (há 3 h)`. */
export const measuredWhen = (ts: string) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : `${d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })} (${agoText(ts)})`;
};

/**
 * "Medido em … · site novo no commit …": the one line that says which measurement a screen shows (Cenários, the
 * heatmap). A commit the hub did not record is said to be unknown, never borrowed from the candidate as it is now.
 */
export function Measured({ at, commit, testid, children }: { at: string; commit?: string; testid?: string; children?: ReactNode }) {
  return (
    <p className="text-xs text-muted-foreground" data-testid={testid}>
      Medido em {measuredWhen(at)}
      {children} ·{" "}
      {commit ? (
        <>
          site novo no commit <code>{commit.slice(0, 8)}</code>
        </>
      ) : (
        "commit do site novo não conhecido"
      )}
    </p>
  );
}

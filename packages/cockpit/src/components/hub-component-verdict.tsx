import type { LibComponent } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";

const TONE: Record<string, string> = { pass: "text-tone-ok", fail: "text-tone-bad" };

/** The last verdict with what it is worth: the size of the difference when it was measured, and why in its own words. */
export function ComponentVerdict({ c, at }: { c: Pick<LibComponent, "verdict" | "measured" | "diffPct" | "verdictNote">; at?: string | null }) {
  const V = S.compVerdict;
  if (!c.verdict) return <span className="text-muted-foreground">{V.none}</span>;
  const said = c.measured === false;
  return (
    <div className="max-w-md">
      <span className={said ? "text-foreground" : (TONE[c.verdict] ?? "text-muted-foreground")}>{(said ? V.said : V.measured)[c.verdict] ?? c.verdict}</span>
      {typeof c.diffPct === "number" && <span className="text-muted-foreground"> · {V.pct(c.diffPct)}</span>}
      {said && <span className="text-muted-foreground"> · {V.notMeasured}</span>}
      {at && <span className="text-muted-foreground"> · {at.slice(0, 10)}</span>}
      {c.verdictNote && c.verdictNote !== "audit" && <p className="line-clamp-2 text-muted-foreground" title={c.verdictNote}>{c.verdictNote}</p>}
    </div>
  );
}

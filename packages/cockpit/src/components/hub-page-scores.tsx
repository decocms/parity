import type { PageScores as Row } from "../../../parity/src/hub/where.ts";
import { S } from "../lib/strings.ts";

/** One page's scores, each beside its target. Green is at the target, and only there: a group not measured is never green. */
export function GroupScores({ row }: { row: Row }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs">
      {row.groups.map((g) => (
        <span key={g.name} className="text-muted-foreground">
          {g.name}{" "}
          <b className={`font-mono font-semibold ${g.score === null || g.target === null ? "text-foreground" : g.score >= g.target ? "text-tone-ok" : "text-tone-warn"}`}>{g.score ?? "—"}</b>
          {g.target !== null && <span className="font-mono">/{g.target}</span>}
        </span>
      ))}
      {row.old && <span className="text-muted-foreground">{S.where.oldScore}</span>}
    </div>
  );
}

const SHOWN = 4;
/** The home card's list: the pages in hand first, the rest counted and never dropped in silence. */
export function PageScoreList({ rows }: { rows: Row[] }) {
  return (
    <ul className="mt-2 space-y-1.5 border-t border-border pt-2" data-testid="page-scores">
      {rows.slice(0, SHOWN).map((r) => (
        <li key={r.path} className="min-w-0">
          <p className="truncate text-xs"><b className="font-medium">{r.name}</b> <span className="text-muted-foreground">{r.path}</span></p>
          <GroupScores row={r} />
        </li>
      ))}
      {rows.length > SHOWN && <li className="text-xs text-muted-foreground">{S.where.morePages(rows.length - SHOWN)}</li>}
    </ul>
  );
}

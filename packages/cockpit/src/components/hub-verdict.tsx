import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import type { HubOverview } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { LoopPanel } from "./hub-loop.tsx";
import { GroupScores, PageScoreList } from "./hub-page-scores.tsx";
import { Section } from "./hub-parts.tsx";

const W = S.where;
const muted = "text-muted-foreground";

/**
 * "Onde a migração está": the big step, the groups of pages, what is done now and what comes next, in the words the
 * server wrote (`hub/where.ts`). A bar counts ready pages and nothing else: it used to count fix rounds, which read as
 * "3 of 10 done". The loop's full drawing is one click away. During setup the full stepper is the answer and stays.
 */
export function WhereSection({ hub }: { hub: HubOverview }) {
  const [full, setFull] = useState(false);
  const { loop, state: s, where: w } = hub;
  const drawing = <LoopPanel loop={loop} phase={s?.phase} />;
  if (!loop?.setup.done) return <Section title={S.section.where}>{drawing}</Section>;
  const pages = s?.currentPages?.join(", ") || s?.currentPage;
  // The pages in hand carry theirs below. A paused run has none in hand, and the screen read as "never measured".
  const scores = w?.scores?.filter((x) => !w.now.some((p) => p.path === x.path)) ?? [];
  return (
    <Section title={S.section.where}>
      <div className="space-y-3 text-sm">
        {w?.step != null && (
          <ol className={`flex flex-wrap gap-x-2 gap-y-1 text-xs ${muted}`}>
            {w.steps.map((x, i) => (
              <li key={x} aria-current={i === w.step ? "step" : undefined} className={i === w.step ? "font-semibold text-foreground" : ""}>
                {i > 0 && <span aria-hidden className={`mr-2 font-normal ${muted}`}>→</span>}
                {x}
                {i < w.step! && <span className="text-tone-ok"> ✓</span>}
              </li>
            ))}
          </ol>
        )}
        {w?.groups.length ? (
          <ul className="space-y-2">
            {w.groups.map((g) => (
              <li key={g.name}>
                <div className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1"><b className="font-medium">{g.name}</b> <span className={muted}>{g.state}</span></span>
                  <span className={`shrink-0 text-xs tabular-nums ${muted}`}>{W.ready(g.ready, g.total, g.aside)}</span>
                </div>
                <div aria-hidden className="mt-1 flex h-1.5 overflow-hidden rounded-full bg-border">
                  <div className="bg-success" style={{ width: `${g.total ? (g.ready / g.total) * 100 : 0}%` }} />
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className={muted}>{w ? W.noPlan : W.old}</p>
        )}
        {!!w?.now.length && (
          <div className="space-y-2">
            <b className="font-medium">{W.now}</b>
            {w.now.map((p) => {
              const scored = w.scores?.find((x) => x.path === p.path);
              return (
              <div key={p.path} className="min-w-0 border-l border-border pl-3">
                <p className="break-words"><b className="font-medium">{p.name}</b> <span className={muted}>{p.path}</span></p>
                <p className="break-words">{p.doing}</p>
                {scored && <GroupScores row={scored} />}
                <p className={`text-xs ${muted}`}>{(scored && p.rest) ?? p.facts}</p>
              </div>
              );
            })}
          </div>
        )}
        {scores.length > 0 && <PageScoreList rows={scores} />}
        {w?.idle && <p>{w.idle}</p>}
        {!w && pages && <p><b className="font-medium">{W.now}</b>{pages}</p>}
        {w?.next && <p><b className="font-medium">{W.next}</b>{w.next}</p>}
      </div>
      <Button variant="ghost" size="sm" data-tap className="mt-2 -ml-2" aria-expanded={full} onClick={() => setFull((f) => !f)}>{full ? W.hideDetails : W.details}</Button>
      {full && <div className="mt-2 border-t border-border pt-3">{drawing}</div>}
    </Section>
  );
}

import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import type { HubOverview } from "../lib/hub.ts";
import { S, phaseWord } from "../lib/strings.ts";
import { LoopPanel } from "./hub-loop.tsx";
import { Section } from "./hub-parts.tsx";

/**
 * "Onde o run está". Once setup is over the 400px loop drawing says little more than "round 10,
 * triage", so it shrinks to the setup tick and one bar of rounds; the full drawing is one click
 * away. During setup the full stepper is the answer and stays.
 */
export function WhereSection({ hub }: { hub: HubOverview }) {
  const [full, setFull] = useState(false);
  const { loop, state: s } = hub;
  const compact = Boolean(loop?.setup.done && loop.rounds.length);
  const cur = hub.round?.steps.find((x) => x.state === "current");
  const step = cur ? phaseWord(cur.id) : undefined;
  const total = loop ? Math.max(loop.budget ?? 0, loop.rounds.length) : 0;
  return (
    <Section title={S.section.where} right={s?.phase ? S.phase(s.phase) : undefined}>
      {!compact || !loop ? (
        <LoopPanel loop={hub.loop} phase={s?.phase} />
      ) : (
        <>
          <div className="flex gap-1" role="img" aria-label={`${S.where.setupDone}; ${S.where.round(s?.round ?? "—", step)}`}>
            {Array.from({ length: total }, (_, i) => {
              const r = loop.rounds[i];
              const cls = r?.state === "done" ? "bg-success" : r?.state === "current" ? "bg-brand" : "bg-border";
              return <span key={i} className={`h-2 flex-1 rounded-full ${cls}`} title={`Rodada ${i + 1}`} />;
            })}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{S.where.setupDone} <span aria-hidden className="text-tone-ok">✓</span></span>
            <span><b className="text-foreground">{S.where.round(s?.round ?? "—", step)}</b></span>
            <span>{S.where.goLive}</span>
          </div>
          <Button variant="ghost" size="sm" data-tap className="mt-2 -ml-2" aria-expanded={full} onClick={() => setFull((f) => !f)}>{full ? S.where.hideDetails : S.where.details}</Button>
          {full && <div className="mt-2 border-t border-border pt-3"><LoopPanel loop={hub.loop} phase={s?.phase} /></div>}
        </>
      )}
    </Section>
  );
}

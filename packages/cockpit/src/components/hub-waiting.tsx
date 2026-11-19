import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type Question, tool } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { Empty, Section } from "./hub-parts.tsx";

/** One open question with its own Responder button: the options open in place, nothing navigates away. */
export function QuestionCard({ q, onAnswered }: { q: Question; onAnswered: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="py-2.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className={`text-sm font-medium ${open ? "" : "line-clamp-2"}`}>{q.question}</div>
          <div className="text-xs text-muted-foreground">{S.waiting.question(q.id)}</div>
        </div>
        <Button variant="outline" size="sm" data-tap className="shrink-0" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? S.waiting.close : S.waiting.reply}</Button>
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {q.applied && <p className="text-xs text-muted-foreground">{S.waiting.ranWith} {q.applied}</p>}
          <div className="flex flex-wrap gap-1.5">
            {(q.options ?? []).map((o) => (
              <Button key={o} variant="outline" size="sm" data-tap className="h-auto min-h-8 whitespace-normal py-1.5 text-left" onClick={async () => { await tool("ANSWER_QUESTION", { id: q.id, answer: o }); onAnswered(); }}>{o}</Button>
            ))}
          </div>
        </div>
      )}
    </li>
  );
}

/** "Esperando você": every open question, answerable where it is listed. */
export function WaitingList({ questions, onAnswered }: { questions: Question[]; onAnswered: () => void }) {
  const open = questions.filter((q) => q.status === "open");
  return (
    <Section id="waiting-on-you" title={S.waiting.title} right={open.length ? S.waiting.count(open.length) : undefined}>
      {open.length ? <ul className="max-h-96 divide-y divide-border overflow-auto">{open.map((q) => <QuestionCard key={q.id} q={q} onAnswered={onAnswered} />)}</ul> : <Empty>{S.empty.nobodyWaiting}</Empty>}
    </Section>
  );
}

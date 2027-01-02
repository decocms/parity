import { type ReactNode, createContext, useContext, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type Question, tool } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { readOnly } from "../lib/session.ts";
import { Empty, ReadOnlyNote, Section } from "./hub-parts.tsx";

/** The client's words under a question about them: quoted and named as theirs, on every screen that shows one. */
export function ClientNote({ q }: { q: { untrusted_client_note?: string } }) {
  if (!q.untrusted_client_note) return null;
  return (
    <figure className="mt-1.5 border-l-2 border-border pl-2 text-sm">
      <figcaption className="text-xs text-muted-foreground">{S.waiting.clientNote}</figcaption>
      <blockquote className="max-h-60 overflow-auto whitespace-pre-wrap break-words">{q.untrusted_client_note}</blockquote>
    </figure>
  );
}

/**
 * The web app's card for a question, by id (`hub-question.tsx`): the words and what each answer does. The MCP App
 * bundle has no room for it, so it is handed in, and without it the card below is drawn. `big`: the overview's.
 */
export const AskedCard = createContext<((id: string, done: () => void, big?: boolean) => ReactNode) | null>(null);

export function QuestionCard(p: { q: Question; onAnswered: () => void }) {
  const card = useContext(AskedCard);
  return card ? card(p.q.id, p.onAnswered) : <Card {...p} />;
}

/** One open question with its own Responder button: the options open in place, nothing navigates away. */
function Card({ q, onAnswered }: { q: Question; onAnswered: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  // The options are the run's guesses; a real answer is often none of them ("port these 3, skip
  // the rest"), so free text goes through the same ANSWER_QUESTION line `/parity:decide` writes.
  const answer = async (a: string) => {
    const r = await tool<object>("ANSWER_QUESTION", { id: q.id, answer: a, revision: q.revision });
    if (r && typeof r === "object" && "error" in r) return setErr(String(r.error));
    setText("");
    onAnswered();
  };
  return (
    <li className="py-2.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className={`text-sm font-medium ${open ? "" : "line-clamp-2"}`}>{q.words?.body ? q.question : (q.words?.title ?? q.question)}</div>
          <ClientNote q={q} />
          <div className="text-xs text-muted-foreground">{S.waiting.question(q.id)}</div>
        </div>
        <Button variant="outline" size="sm" data-tap className="shrink-0" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? S.waiting.close : S.waiting.reply}</Button>
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {q.applied && <p className="text-xs text-muted-foreground">{S.waiting.ranWith} {q.applied}</p>}
          <div className="flex flex-wrap gap-1.5">
            {(q.options ?? []).map((o) => (
              <Button key={o} variant="outline" size="sm" data-tap className="h-auto min-h-8 whitespace-normal py-1.5 text-left" disabled={readOnly()} onClick={() => void answer(o)}>{q.words?.answers.find((a) => a.value === o)?.label ?? o}</Button>
            ))}
          </div>
          {readOnly() ? <ReadOnlyNote /> : <div className="flex items-end gap-2">
            <textarea
              value={text}
              onChange={(x) => setText(x.target.value)}
              onKeyDown={(x) => {
                if (x.key === "Enter" && !x.shiftKey && text.trim()) {
                  x.preventDefault();
                  void answer(text.trim());
                }
              }}
              rows={2}
              aria-label={S.waiting.ownAnswer}
              placeholder={S.waiting.ownAnswer}
              className="min-w-0 flex-1 resize-none rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus:border-foreground/30"
            />
            <Button size="sm" data-tap disabled={!text.trim()} onClick={() => void answer(text.trim())}>{S.waiting.send}</Button>
          </div>}
          {err && <p className="text-xs text-tone-bad">{err}</p>}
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

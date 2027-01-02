import { Button } from "@ui/components/button.tsx";
import { useState } from "react";
import { type Question, tool } from "../lib/hub.ts";
import { readOnly } from "../lib/session.ts";
import { ReadOnlyNote } from "./hub-parts.tsx";
import { ClientNote } from "./hub-waiting.tsx";

/**
 * A parked question as a person reads it: what stopped, why, what to do (or that it is nothing of theirs), and each
 * answer by what it causes, one click each. The words come with the question (`hub/question-words.ts`, attached by
 * `QUESTIONS`); the stored English sentence stays under "Detalhes técnicos", never lost. Web only: the MCP App bundle
 * has no room for this card, and draws the plain one (`hub-waiting.tsx`).
 */
const W = {
  yours: "Precisa de você",
  answer: "Só precisa da sua resposta",
  ours: "Falha do parity",
  todo: "O que fazer:",
  pick: "Escolha uma resposta:",
  or: "Ou:",
  other: "Responder com outras palavras",
  own: "Escreva a sua resposta…",
  send: "Enviar",
  sure: (label: string) => `${label}?`,
  yes: (label: string) => `Sim, ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
  cancel: "Cancelar",
  details: "Detalhes técnicos",
  asked: "A pergunta como a migração escreveu:",
  id: (id: string, blocks?: string) => `Pergunta ${id}${blocks ? ` · trava: ${blocks}` : ""}`,
  sending: "Enviando…",
};

/**
 * `goOn`: starts the run, given by the screen only to someone who may (the same start as "Retomar"). Called when the
 * server says the answer means "go on" and the run ended on it: "Tentar de novo" promises the step runs again, and a
 * run that ended on a person reads the answer only once it is started.
 */
export function AskCard({
  q,
  done,
  big,
  goOn,
}: { q: Question; done: () => void; big?: boolean; goOn?: () => void }) {
  const w = q.words;
  const [text, setText] = useState("");
  const [other, setOther] = useState(false);
  const [sure, setSure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ro = readOnly();
  // The same line `/parity:decide` writes; the value is the run's option, whatever the button says.
  const answer = async (a: string) => {
    setBusy(true);
    const r = await tool<{ goOn?: boolean }>("ANSWER_QUESTION", {
      id: q.id,
      answer: a,
      revision: q.revision,
    });
    setBusy(false);
    if (r && typeof r === "object" && "error" in r) return setErr(String(r.error));
    setText("");
    setSure(null);
    done();
    if (r?.goOn) goOn?.();
  };
  const answers =
    w?.answers ??
    (q.options ?? []).map((value) => ({ value, label: value, effect: "", confirm: false }));
  const asking = answers.find((a) => a.value === sure);
  // Free text where it is the answer (a URL, a path, one line per item), or where the words do not know the shape.
  const freeText = !w || w.text || !answers.length;
  const chip = w?.ours ? W.ours : w?.yours ? W.yours : W.answer;
  const chipTone = w?.ours
    ? "border-tone-info/40 text-tone-info"
    : w?.yours
      ? "border-tone-warn/45 text-tone-warn"
      : "border-border text-muted-foreground";
  // The typed answer first where it is the real one (a URL, a path, a number): the options are then only a way out.
  const first = !!w?.textFirst;
  const typed =
    freeText || other ? (
      <div className="mt-3 flex items-end gap-2">
        <textarea
          value={text}
          onChange={(x) => setText(x.target.value)}
          onKeyDown={(x) => {
            if (x.key === "Enter" && !x.shiftKey && text.trim()) {
              x.preventDefault();
              void answer(text.trim());
            }
          }}
          rows={1}
          aria-label={W.own}
          placeholder={w?.placeholder ?? W.own}
          className="min-h-9 min-w-0 flex-1 resize-none rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus:border-foreground/30"
        />
        <Button
          variant={first ? "brand" : "outline"}
          size="sm"
          data-tap
          disabled={!text.trim() || busy}
          onClick={() => void answer(text.trim())}
        >
          {W.send}
        </Button>
      </div>
    ) : (
      <Button
        variant="link"
        size="sm"
        className="mt-1 h-auto px-0 text-xs text-muted-foreground"
        onClick={() => setOther(true)}
      >
        {W.other}
      </Button>
    );
  const box = !ro && !asking && typed;
  const Tag = big ? "div" : "li";
  return (
    <Tag
      className={big ? "mt-4 rounded-lg border border-tone-warn/40 bg-tone-warn/5 p-3" : "py-3"}
      data-testid={big ? "home-question" : "question-card"}
      data-code={w?.code}
    >
      <span className={`inline-block rounded-full border px-2 py-0.5 text-xs ${chipTone}`}>
        {chip}
      </span>
      <p className={`mt-1.5 break-words font-medium ${big ? "text-base" : "text-sm"}`}>
        {w ? w.title : q.question}
      </p>
      {w?.why && <p className="mt-0.5 text-sm text-muted-foreground">{w.why}</p>}
      {w?.ours && (
        <p className="mt-2 rounded-md border border-tone-info/30 bg-tone-info/5 px-2 py-1.5 text-sm">
          {w.ours}
        </p>
      )}
      {w?.todo && (
        <p className="mt-2 text-sm">
          <span className="font-medium">{W.todo}</span> {w.todo}
        </p>
      )}
      {w?.body && q.question && (
        <blockquote
          className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-sm"
          lang="en"
        >
          {q.question}
        </blockquote>
      )}
      <ClientNote q={q} />
      {first && box}
      {ro ? (
        <div className="mt-2">
          <ReadOnlyNote />
        </div>
      ) : asking ? (
        <div
          className="mt-3 rounded-md border border-tone-bad/40 p-2.5"
          role="alertdialog"
          aria-label={W.sure(asking.label)}
        >
          <p className="text-sm font-medium">{W.sure(asking.label)}</p>
          {asking.effect && <p className="text-sm text-muted-foreground">{asking.effect}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              variant="destructive"
              size="sm"
              data-tap
              disabled={busy}
              onClick={() => void answer(asking.value)}
            >
              {busy ? W.sending : W.yes(asking.label)}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-tap
              disabled={busy}
              onClick={() => setSure(null)}
            >
              {W.cancel}
            </Button>
          </div>
        </div>
      ) : (
        answers.length > 0 && (
          <div className="mt-3">
            {w && <p className="mb-1.5 text-xs text-muted-foreground">{first ? W.or : W.pick}</p>}
            <ul className="space-y-1.5">
              {answers.map((a, i) => (
                <li
                  key={a.value}
                  className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3"
                >
                  <Button
                    variant={i === 0 && !first ? "brand" : "outline"}
                    size="sm"
                    data-tap
                    data-value={a.value}
                    className="h-auto min-h-9 shrink-0 self-start whitespace-normal py-1.5 text-left sm:min-w-44"
                    disabled={busy}
                    onClick={() => (a.confirm ? setSure(a.value) : void answer(a.value))}
                  >
                    {a.label}
                  </Button>
                  {a.effect && <span className="text-xs text-muted-foreground">{a.effect}</span>}
                </li>
              ))}
            </ul>
          </div>
        )
      )}
      {!first && box}
      {err && (
        <p role="alert" className="mt-2 text-xs text-tone-bad">
          {err}
        </p>
      )}
      {w && (
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">{W.details}</summary>
          {!w.body && q.question && (
            <>
              <p className="mt-1.5">{W.asked}</p>
              <p className="mt-0.5 whitespace-pre-wrap break-words" lang="en">
                {q.question}
              </p>
            </>
          )}
          <p className="mt-1.5 break-all">{W.id(q.id, q.blocks)}</p>
        </details>
      )}
      {!w && <p className="mt-1 text-xs text-muted-foreground">{W.id(q.id)}</p>}
    </Tag>
  );
}

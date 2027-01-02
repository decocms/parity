/**
 * Approvals: what an agent may not do without the owner's yes. The server decides who may answer, and
 * refuses an answer to anything but the content shown here (`revision`); this screen only says so, and
 * says whether a person is verified at all (`sealed`): without sign-in, nobody is.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type ApprovalItem, type ApprovalsView, type Question, loadApprovals, tool } from "../lib/hub.ts";
import { readOnly } from "../lib/session.ts";
import { S, type Tone } from "../lib/strings.ts";
import { Empty, ReadOnlyNote, Section, Skeleton, StatusChip } from "./hub-parts.tsx";

const T = S.approvals;
const TONE: Record<ApprovalItem["status"], Tone> = { pending: "warn", approved: "ok", denied: "bad", decided: "info" };
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "");
type Step = { session: string; call: string };

/** The nav's count, from the questions every screen already holds. */
export const pendingApprovals = (questions: Question[]) => questions.filter((q) => q.status === "open" && q.id.startsWith("q-approval-")).length;

/** @param beat changes when the caller's own polling has read again; this screen sets no timer */
export function ApprovalsScreen({ beat, onAnswered, onStep }: { beat: unknown; onAnswered: () => void; onStep: (s: Step) => void }) {
  const [data, setData] = useState<ApprovalsView | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  // Pending when this screen first saw it: it keeps its place once decided. Otherwise the next request moves
  // up under a finger that is still on the button, and gets an answer nobody meant for it.
  const held = useRef(new Set<string>());
  const asked = useRef(0);
  const shown = useRef(0);
  const load = useCallback(async () => {
    const mine = ++asked.current;
    const d = await loadApprovals();
    if (mine < shown.current) return; // an older answer than the one on screen
    shown.current = mine;
    setFailed(!d);
    for (const i of d?.items ?? []) if (i.status === "pending") held.current.add(i.id);
    setData((prev) => d ?? prev ?? null);
  }, []);
  useEffect(() => void load(), [load, beat]);
  const answered = async () => {
    await load();
    onAnswered();
  };

  if (data === undefined) return <div className="p-3"><Skeleton className="h-40" /></div>;
  if (data === null)
    return (
      <Empty>
        <span role="alert" className="block text-tone-bad">{T.failed}</span>
        <Button size="sm" variant="outline" className="mt-2" onClick={() => void load()}>{S.sessions.retry}</Button>
      </Empty>
    );
  const here = [...held.current].flatMap((id) => data.items.find((i) => i.id === id) ?? []);
  const rest = data.items.filter((i) => !held.current.has(i.id));
  const pending = here.filter((i) => i.status === "pending").length;
  const list = (items: ApprovalItem[]) => <ul className="divide-y divide-border">{items.map((i) => <Card key={i.id} i={i} onAnswered={answered} onStep={onStep} />)}</ul>;
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3 p-3">
      {failed && <p role="status" className="text-xs text-tone-bad">{T.stale}</p>}
      <p className={`text-xs ${data.sealed ? "text-muted-foreground" : "text-tone-warn"}`} data-testid="approvals-trust">{data.sealed ? T.sealed : T.unsealed}</p>
      {data.torn > 0 && <p role="alert" className="text-sm text-tone-warn">{T.torn(data.torn)}</p>}
      {!data.items.length ? data.torn === 0 && <Empty>{T.neverAsked}</Empty> : (
        <>
          <Section title={T.pending} right={pending || undefined}>
            {!pending && data.torn === 0 && <Empty>{T.nothingPending}</Empty>}
            {here.length > 0 && list(here)}
          </Section>
          {rest.length > 0 && <Section title={T.decided} right={rest.length}>{list(rest)}</Section>}
        </>
      )}
    </div>
  );
}

function Card({ i, onAnswered, onStep }: { i: ApprovalItem; onAnswered: () => Promise<void>; onStep: (s: Step) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const answer = async (a: "approve" | "deny") => {
    setBusy(true);
    setErr(null);
    const r = await tool<object>("ANSWER_QUESTION", { id: i.id, answer: a, revision: i.revision });
    const why = "error" in r ? String(r.error) : null;
    if (why) setErr(/ is already /.test(why) ? T.late : /not the one that was shown/.test(why) ? T.changed : T.notSent(why));
    // Also after a refusal: the reason is on the server, and it is what must be on screen now.
    await onAnswered();
    setBusy(false);
  };
  const d = i.decision;
  return (
    <li className="space-y-2 py-3" data-testid={i.id}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{i.action ? (T.action[i.action] ?? i.action) : T.actionUnknown}</span>
        <StatusChip tone={TONE[i.status]}>{T.status[i.status]}</StatusChip>
        <span className="min-w-0 break-words text-xs text-muted-foreground">{[i.agent && i.task && T.askedBy(i.agent, i.task), i.blocks, when(i.askedAt)].filter(Boolean).join(" · ")}</span>
      </div>
      <p className="text-sm"><span className="font-medium">{T.riskLabel}</span> {(i.action && T.risk[i.action]) ?? T.riskUnknown}</p>
      {i.reason && <p className="break-words text-xs text-muted-foreground">{T.reason} {i.reason}</p>}
      <Preview p={i.preview} />
      {i.step ? (
        <button type="button" className="text-xs underline hover:text-foreground" onClick={() => onStep(i.step as Step)}>{T.step}</button>
      ) : i.action !== "delegated" && <p className="text-xs text-muted-foreground">{T.noStep}</p>}
      {err && <p role="alert" className="text-xs text-tone-bad">{err}</p>}
      {d ? (
        <div className="text-sm">
          <p>{d.by === "delegation" ? T.delegation(d.name) : T.person(d.name)}{d.via ? `, ${T.via[d.via] ?? d.via}` : ""}{d.at ? ` · ${when(d.at)}` : ""}</p>
          <p className="break-words text-xs text-muted-foreground">{T.answer} {d.answer}</p>
        </div>
      ) : readOnly() ? <ReadOnlyNote /> : (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" data-tap disabled={busy} onClick={() => void answer("approve")}>{busy ? T.sending : T.approve}</Button>
          <Button size="sm" variant="outline" data-tap disabled={busy} onClick={() => void answer("deny")}>{T.deny}</Button>
          <span className="text-xs text-muted-foreground">{T.once}</span>
        </div>
      )}
    </li>
  );
}

const PRE = "max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs";

function Preview({ p }: { p: ApprovalItem["preview"] }) {
  if (p.type === "text") return <pre className={PRE}>{p.text}</pre>;
  if (p.type === "command")
    return (
      <div className="space-y-1">
        <pre className={PRE}>{p.command}</pre>
        <p className="text-xs text-muted-foreground">{T.runsIn} {p.cwd ? <code className="font-mono">{p.cwd}</code> : T.root}</p>
        {p.options && <p className="text-xs text-muted-foreground">{T.options}: <code className="break-words font-mono">{p.options}</code></p>}
      </div>
    );
  return (
    <div className="space-y-1 text-xs">
      <p className="break-words font-mono">{p.tool}</p>
      {p.args.length ? p.args.map(([k, v]) => (
        <div key={k}>
          <p className="text-muted-foreground">{k}</p>
          <pre className={PRE}>{v}</pre>
        </div>
      )) : <p className="text-muted-foreground">{T.noArgs}</p>}
    </div>
  );
}

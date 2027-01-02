/**
 * The store's apps and the decision on each (#1067), under the page table. Three rules the block keeps:
 * - a block tree nobody read is said as "não lidos", never as a store with no apps;
 * - a suggestion is marked as the hub's, apart from what the owner decided;
 * - the change control renders only where the write can pass: the loopback cockpit (`/api/context` says
 *   `writes`), or the hub for its admin (`admin`), as the run's own buttons.
 */
import { useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { BY_KIND, GROUPS, apart } from "../lib/app-groups.ts";
import { type AppRow, type AppsView, contextOnce, decideApp } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { StatusChip } from "./hub-parts.tsx";

const A = S.mig.apps;
const DECISIONS = ["reuse", "port", "leave-out"] as const;

/** Why, in words for someone who is not a developer: the owner's own reason, else the suggestion's by kind. */
export function appWhy(a: AppRow): string {
  if (a.by === "owner" || a.by === "delegated") return a.why;
  if (a.decision === null) return A.whyUnknown;
  if (a.kind === "own") return A.whyOwn;
  if (a.kind === "native") return A.whyNative;
  const host = a.evidence.find((e) => /^(script|endpoint): /.test(e))?.replace(/^\w+: /, "");
  return A.whyReuse(host ? (URL.canParse(host) ? new URL(host).hostname : host) : a.name);
}

function Change({ a, admin, onDone }: { a: AppRow; admin: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [decision, setDecision] = useState<string>(a.decision ?? "port");
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  if (!open)
    return (
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>{A.change}</Button>
    );
  async function send() {
    const r = await decideApp(a.id, decision, reason, admin);
    if ("error" in r) return setMsg(r.error);
    setOpen(false);
    onDone();
  }
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      <select value={decision} onChange={(e) => setDecision(e.target.value)} aria-label={A.pick(a.id)} className="h-8 rounded-lg border border-input bg-background px-2 text-xs">
        {DECISIONS.map((d) => <option key={d} value={d}>{A.decision[d]}</option>)}
      </select>
      <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={A.reason} aria-label={A.reasonFor(a.id)} className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
      <Button variant="outline" size="sm" onClick={() => setOpen(false)}>{A.cancel}</Button>
      <Button variant="brand" size="sm" disabled={decision === "leave-out" && !reason.trim()} onClick={send}>{A.save}</Button>
      {msg && <p role="alert" className="w-full text-xs text-tone-bad">{msg}</p>}
    </div>
  );
}

function AppRows({ rows, writes, admin, onChanged }: { rows: AppRow[]; writes: boolean; admin: string; onChanged: () => void }) {
  if (!rows.length) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[36rem] text-sm">
        <thead className="text-left text-xs text-muted-foreground">
          <tr>
            <th className="pb-2 font-medium">{A.cols.app}</th>
            <th className="pb-2 pl-2 font-medium">{A.cols.kind}</th>
            <th className="pb-2 pl-2 font-medium">{A.cols.where}</th>
            <th className="pb-2 pl-2 font-medium">{A.cols.decision}</th>
            <th className="pb-2 pl-2 font-medium">{A.cols.why}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id} className="border-t border-border align-top">
              <td className="py-2 font-mono text-xs">{a.id}</td>
              <td className="py-2 pl-2 text-xs">{A.kind[a.kind] ?? a.kind}</td>
              <td className="py-2 pl-2 text-xs text-muted-foreground">
                {a.pages.length ? a.pages.slice(0, 2).join(", ") : A.noPage}
                {a.sections.length > 0 && ` · ${A.sections(a.sections.length)}`}
              </td>
              <td className="py-2 pl-2">
                <StatusChip tone={a.decision === null ? "warn" : a.decision === "leave-out" ? "neutral" : "ok"}>
                  {a.decision ? A.decision[a.decision] : A.noDecision}
                </StatusChip>
                {a.by && <span className="block text-xs text-muted-foreground">{A.by[a.by]}</span>}
                {a.excludes.length > 0 && <span className="block text-xs text-muted-foreground">{A.leftOutScore(a.excludes.length)}</span>}
              </td>
              <td className="py-2 pl-2 text-xs">
                {appWhy(a)}
                {(writes || admin) && <Change a={a} admin={admin} onDone={onChanged} />}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AppsBlock({ view, admin, onChanged }: { view: AppsView | null | undefined; admin: string; onChanged: () => void }) {
  const [writes, setWrites] = useState(false);
  useEffect(() => {
    void contextOnce().then((x) => setWrites(x?.writes === true));
  }, []);
  // A hub older than the apps answers no `apps`: nothing to say rather than a wrong "nenhum".
  if (!view) return null;
  const rest = view.apps.filter((a) => !apart(a));
  return (
    <div className="mt-6" data-testid="apps">
      <h3 className="text-sm font-semibold">{A.title}</h3>
      <p className="mb-2 text-xs text-muted-foreground">{A.intro}</p>
      {view.state === "no-inventory" && <p className="text-sm text-muted-foreground">{A.noInventory}</p>}
      {view.state === "not-read" && (
        <p className="mb-2"><StatusChip tone="warn">{A.notRead(view.why ?? "")}</StatusChip></p>
      )}
      {view.state === "read" && !view.apps.length && <p className="text-sm text-muted-foreground">{A.none}</p>}
      {view.undecided.length > 0 && <p className="mb-2 text-sm text-tone-warn">{A.undecided(view.undecided.length)}</p>}
      {view.apps.length > 0 && (
        <>
          <ul className="mb-2 space-y-0.5 text-sm" data-testid="apps-groups">
            {GROUPS.map((k) => {
              const rows = view.apps.filter((a) => a.kind === k);
              return rows.length > 0 && <li key={k}>{A.group(rows.length, k, A.decision[BY_KIND[k]], rows.filter(apart).length)}</li>;
            })}
          </ul>
          <AppRows rows={view.apps.filter(apart)} writes={writes} admin={admin} onChanged={onChanged} />
          {rest.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-sm text-muted-foreground">{A.rest(rest.length, rest.length < view.apps.length)}</summary>
              <AppRows rows={rest} writes={writes} admin={admin} onChanged={onChanged} />
            </details>
          )}
        </>
      )}
    </div>
  );
}

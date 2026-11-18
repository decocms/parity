import { useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { foldStatuses } from "../lib/fold.ts";
import type { HubEvent, LibComponent, PlanOverview } from "../lib/hub.ts";
import { Empty, SplitBar } from "./hub-parts.tsx";

const SETTLED = new Set(["done", "skipped", "vanished"]);
const ACCEPTED = new Set(["as-is", "upgrade"]);
const VERDICT: Record<string, string> = { pass: "text-success", fail: "text-destructive", inconclusive: "text-muted-foreground" };

/** The whole plan inventory: what the Board no longer lists as work. Coverage on top, one row per component. */
export function ComponentsScreen({ plan, library, events }: { plan: PlanOverview | null; library: LibComponent[]; events: HubEvent[] }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const rows = useMemo(() => {
    const st = foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events);
    const verdict = new Map((plan?.components ?? []).map((c) => [c.name, c.verified]));
    return library.map((c) => ({ ...c, status: st.get(c.name)?.status ?? c.status ?? "pending", verdict: verdict.get(c.name) ?? null }));
  }, [library, events, plan]);
  if (!rows.length) return <Empty>No components in the plan yet.</Empty>;
  const settled = rows.filter((r) => SETTLED.has(r.status)).length;
  const accepted = rows.filter((r) => ACCEPTED.has(r.status)).length;
  const pct = Math.round(((settled + accepted) / rows.length) * 100);
  const needle = q.trim().toLowerCase();
  const shown = rows.filter((r) => (!status || r.status === status) && (!needle || r.name.toLowerCase().includes(needle)));
  const ctl = "h-8 rounded-lg border border-input bg-background px-2 text-xs";
  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-3 sm:p-4 lg:p-6">
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="mb-3 flex items-baseline gap-3">
          <span className="text-3xl font-semibold tabular-nums">{pct}%</span>
          <span className="text-sm text-muted-foreground">coverage: {settled + accepted} of {rows.length} components settled or accepted</span>
        </div>
        <SplitBar total={rows.length} segments={[{ label: "settled", n: settled, cls: "bg-success" }, { label: "accepted", n: accepted, cls: "bg-warning" }, { label: "open", n: rows.length - settled - accepted, cls: "bg-border" }]} />
      </section>
      <div className="flex flex-wrap gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search components" aria-label="Search components" className={`${ctl} w-56`} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className={ctl}>
          <option value="">Any status</option>
          {[...new Set(rows.map((r) => r.status))].sort().map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <span className="ml-auto self-center text-xs text-muted-foreground">{shown.length} shown</span>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full min-w-[34rem] text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 font-medium">Component</th><th className="px-3 py-2 font-medium">Status</th><th className="px-3 py-2 font-medium">Pages</th><th className="px-3 py-2 font-medium">Last verdict</th></tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.name} className="border-t border-border">
                <td className="px-3 py-1.5 font-mono text-xs">{r.name}</td>
                <td className="px-3 py-1.5"><Badge variant={r.status === "done" ? "success" : "outline"} className="text-[10px]">{r.status}</Badge></td>
                <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.scope === "global" ? "global" : r.pages.slice(0, 2).join(", ") || "—"}{r.pages.length > 2 && r.scope !== "global" ? ` +${r.pages.length - 2}` : ""}</td>
                <td className={`px-3 py-1.5 text-xs ${VERDICT[String(r.verdict)] ?? "text-muted-foreground"}`}>{r.verdict ?? "not measured"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

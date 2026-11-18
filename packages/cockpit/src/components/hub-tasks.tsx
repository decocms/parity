import { Badge } from "@ui/components/badge.tsx";
import { type OwnerTask, ago, canShots, shotUrl } from "../lib/hub.ts";
import { Empty } from "./hub-parts.tsx";

/** received → queued / deferred(reason) → in-progress → done(PR). `sent` is only what the hub knows: nobody acknowledged it yet. */
const FLOW = ["sent", "received", "queued", "in-progress", "done"] as const;
const VARIANT: Record<string, "success" | "warning" | "outline" | "destructive"> = {
  done: "success",
  deferred: "warning",
  dropped: "destructive",
  "in-progress": "warning",
};

function Timeline({ status }: { status: string }) {
  const at = FLOW.indexOf(status as (typeof FLOW)[number]);
  return (
    <ol className="flex items-center gap-1 text-[10px] text-muted-foreground" aria-label={`status ${status}`}>
      {FLOW.map((s, i) => (
        <li key={s} className={`flex items-center gap-1 ${at >= 0 && i <= at ? "text-foreground" : ""}`}>
          <span className={`size-1.5 rounded-full ${at >= 0 && i <= at ? "bg-success" : "bg-border"}`} />
          {s}
          {i < FLOW.length - 1 && <span className="opacity-30">›</span>}
        </li>
      ))}
      {at < 0 && <li className="ml-1 font-semibold text-foreground">{status}</li>}
    </ol>
  );
}

export function TasksScreen({ tasks }: { tasks: OwnerTask[] }) {
  if (!tasks.length) return <Empty>No owner task yet. Create one from Side by side, or `parity task add`.</Empty>;
  return (
    <ul className="mx-auto w-full max-w-3xl space-y-2 p-3 sm:p-4">
      {tasks.map((t) => (
        <li key={t.id} className="rounded-xl border border-border bg-card p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={VARIANT[t.status] ?? "outline"} className="text-[10px]">{t.status}</Badge>
            {t.component && <Badge variant="outline" className="font-mono text-[10px]">{t.component}</Badge>}
            {t.page && <span className="font-mono text-[11px] text-muted-foreground">{t.page}</span>}
            {t.pr && <Badge variant="success" className="text-[10px]">PR #{t.pr}</Badge>}
            <span className="ml-auto text-[11px] text-muted-foreground">{ago(t.ts)} ago · {t.via}</span>
          </div>
          <p className="mt-1.5 text-sm">{t.text}</p>
          {t.reason && <p className="mt-0.5 text-xs text-muted-foreground">{t.status}: {t.reason}{t.round ? ` (round ${t.round})` : ""}</p>}
          {t.selector && <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={t.selector}>{t.side} · {t.viewport} · {t.selector}</p>}
          {t.screenshot && canShots() && <a href={shotUrl(t.screenshot)} target="_blank" rel="noreferrer"><img src={shotUrl(t.screenshot)} alt="" className="mt-2 max-h-28 rounded-md border border-border" /></a>}
          <div className="mt-2"><Timeline status={t.status} /></div>
        </li>
      ))}
    </ul>
  );
}

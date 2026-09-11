import { useEffect, useState } from "react";
import { Activity, MessageChatCircle, Zap } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { type CockpitEvent, loadEvents, subscribeEvents } from "../lib/api.ts";
import { Panel } from "./panel.tsx";

const META: Record<string, { Icon: typeof Activity; cls: string; label: string }> = {
  note: { Icon: MessageChatCircle, cls: "text-special", label: "note" },
  dispatch: { Icon: Activity, cls: "text-primary", label: "dispatch" },
  bench: { Icon: Zap, cls: "text-warning", label: "bench" },
  score: { Icon: Zap, cls: "text-success", label: "score" },
  "phase-change": { Icon: Activity, cls: "text-primary", label: "phase" },
};

function describe(e: CockpitEvent): string {
  if (e.type === "note") return `"${e.text}" — ${e.side ?? ""} ${e.selector ?? ""}`.trim();
  const { ts: _ts, type: _type, ...rest } = e;
  const parts = Object.entries(rest)
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`);
  return parts.join(" · ") || "—";
}

const time = (ts: string) => {
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return ts;
  }
};

export function ActivityView() {
  const [events, setEvents] = useState<CockpitEvent[]>([]);
  const [live, setLive] = useState(false);

  useEffect(() => {
    let ok = true;
    loadEvents().then((e) => {
      if (ok) setEvents([...e].reverse()); // newest first
    });
    const unsub = subscribeEvents((e) => {
      setLive(true);
      setEvents((prev) => [e, ...prev]);
    });
    // If SSE is available we consider the feed live once mounted.
    if (typeof EventSource !== "undefined") setLive(true);
    return () => {
      ok = false;
      unsub();
    };
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">Activity</h2>
        <Badge
          variant="outline"
          className={`gap-1.5 text-[10px] ${live ? "border-success/40 text-success" : "text-muted-foreground"}`}
        >
          <span className={`size-1.5 rounded-full ${live ? "animate-pulse-brightness bg-success" : "bg-muted-foreground"}`} />
          {live ? "live" : "offline"}
        </Badge>
        <Badge variant="secondary">{events.length}</Badge>
      </div>

      <Panel title="Event stream" className="flex min-h-0 flex-1 flex-col">
        {events.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            No activity yet. Add a note (Page → <span className="text-special">Annotate</span>) or run
            <code className="mx-1 font-mono text-xs">parity bench</code>/the migration — events stream
            in here live from <code className="font-mono text-xs">.parity/events.jsonl</code>.
          </p>
        ) : (
          <ul className="min-h-0 flex-1 overflow-auto">
            {events.map((e, i) => {
              const m = META[e.type] ?? { Icon: Activity, cls: "text-muted-foreground", label: e.type };
              return (
                <li key={`${e.ts}-${i}`} className="flex items-start gap-3 border-b border-border/50 px-4 py-3 last:border-0">
                  <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md bg-muted">
                    <m.Icon className={`size-3.5 ${m.cls}`} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={`text-xs font-medium ${m.cls}`}>{m.label}</span>
                      {e.page && <code className="font-mono text-[11px] text-muted-foreground">{e.page}</code>}
                      <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">{time(e.ts)}</span>
                    </div>
                    <p className="mt-0.5 truncate text-sm">{describe(e)}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  );
}

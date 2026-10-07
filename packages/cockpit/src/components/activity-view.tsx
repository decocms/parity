import { useEffect, useMemo, useState } from "react";
import { Activity, CheckCircle, MessageChatCircle, Zap } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { type CockpitEvent, loadEvents, subscribeEvents } from "../lib/api.ts";
import { type CompStatus, deriveComponents } from "../lib/progress.ts";
import { Panel } from "./panel.tsx";

function CompStatusIcon({ status }: { status: CompStatus }) {
  if (status === "built") return <CheckCircle className="size-4 text-success" />;
  if (status === "needs-work") return <span className="size-2 rounded-full bg-warning" />;
  return <span className="size-2 animate-pulse-brightness rounded-full bg-special" />;
}

const META: Record<string, { Icon: typeof Activity; cls: string; label: string }> = {
  note: { Icon: MessageChatCircle, cls: "text-special", label: "note" },
  dispatch: { Icon: Activity, cls: "text-primary", label: "dispatch" },
  work: { Icon: Activity, cls: "text-primary", label: "work" },
  build: { Icon: Zap, cls: "text-primary", label: "build" },
  check: { Icon: Zap, cls: "text-muted-foreground", label: "check" },
  test: { Icon: Zap, cls: "text-warning", label: "test" },
  setup: { Icon: Activity, cls: "text-muted-foreground", label: "setup" },
  bench: { Icon: Zap, cls: "text-warning", label: "bench" },
  run: { Icon: Zap, cls: "text-warning", label: "run" },
  section: { Icon: CheckCircle, cls: "text-success", label: "section" },
  commit: { Icon: CheckCircle, cls: "text-success", label: "commit" },
  score: { Icon: Zap, cls: "text-success", label: "score" },
  "plan-mutation": { Icon: Activity, cls: "text-special", label: "plan" },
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

  useEffect(() => {
    let ok = true;
    loadEvents().then((e) => {
      if (ok) setEvents([...e].reverse()); // newest first
    });
    const unsub = subscribeEvents((e) => {
      setEvents((prev) => [e, ...prev]);
    });
    return () => {
      ok = false;
      unsub();
    };
  }, []);

  const components = useMemo(() => deriveComponents(events), [events]);
  const built = components.filter((c) => c.status === "built").length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-4">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-semibold">Activity</h2>
        <Badge variant="secondary">{events.length} events</Badge>
      </div>

      {/* Live component progress — folds the event stream into current status per
          component, so migration work is visible as it lands (not page-scoped). */}
      {components.length > 0 && (
        <Panel
          title={`Components in progress — ${built}/${components.length} built`}
          className="flex max-h-[38%] shrink-0 flex-col"
        >
          <ul className="min-h-0 flex-1 overflow-auto">
            {components.map((c) => (
              <li
                key={c.name}
                className="relative flex items-center gap-2.5 border-b border-border/50 px-3 py-2.5 last:border-0"
              >
                <span className="grid size-5 shrink-0 place-items-center">
                  <CompStatusIcon status={c.status} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{c.name}</span>
                    {c.page && <code className="shrink-0 font-mono text-[10px] text-muted-foreground">{c.page}</code>}
                  </div>
                  {c.detail && <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{c.detail}</p>}
                </div>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {c.status === "built" ? (
                    <span className="text-success">built</span>
                  ) : c.status === "porting" ? (
                    <span className="text-special">porting</span>
                  ) : (
                    <span className="text-warning">needs-work</span>
                  )}
                </span>
                {c.status === "porting" && (
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-muted">
                    <span className="block h-full animate-preview-ramp bg-brand" />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}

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

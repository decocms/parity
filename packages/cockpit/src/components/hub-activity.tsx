import { useEffect, useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type HubEvent, tool } from "../lib/hub.ts";
import { Empty, Section, useFresh } from "./hub-parts.tsx";

/** Bookkeeping that would bury the signal; ticked on, it all shows. */
const NOISE = new Set(["work", "measure", "build", "test", "check", "setup", "agent-backgrounded", "run", "parity"]);

const line = (e: HubEvent): string => {
  const bits = ["page", "component", "phase", "to", "name", "score", "text", "reason", "agent", "task"]
    .map((k) => (e[k] !== undefined && e[k] !== null ? String(e[k]).slice(0, 90) : null))
    .filter(Boolean);
  return bits.join(" · ");
};

interface Hunt {
  round: number | null;
  tested?: unknown;
  findings: Array<{ id?: string; severity?: string; title?: string; disposition?: string; filed?: unknown }>;
}

export function ActivityScreen({ events }: { events: HubEvent[] }) {
  const [noise, setNoise] = useState(false);
  const [hunt, setHunt] = useState<Hunt | null>(null);
  useEffect(() => {
    void tool<Hunt>("HUNT").then((h) => setHunt("error" in h ? null : h));
  }, []);
  const shown = useMemo(() => events.filter((e) => noise || !NOISE.has(e.type)).slice(-200).reverse(), [events, noise]);
  const fresh = useFresh(shown.map((e, i) => `${e.ts}-${e.type}-${shown.length - i}`));
  return (
    <div className="mx-auto w-full max-w-4xl space-y-3 p-3 sm:p-4">
      <Section
        title="Events"
        right={<label className="flex items-center gap-1.5"><input type="checkbox" checked={noise} onChange={(e) => setNoise(e.target.checked)} /> include noise</label>}
      >
        {shown.length ? (
          <ul className="max-h-[60vh] space-y-1 overflow-auto font-mono text-[11px]">
            {shown.map((e, i) => (
              <li key={`${e.ts}-${e.type}-${shown.length - i}`} className={`flex gap-2 ${fresh.has(`${e.ts}-${e.type}-${shown.length - i}`) ? "anim-row" : ""}`}>
                <span className="shrink-0 text-muted-foreground">{e.ts.slice(11, 19)}</span>
                <Badge variant="outline" className="shrink-0 text-[9px]">{e.type}</Badge>
                <span className="min-w-0 truncate">{line(e)}</span>
              </li>
            ))}
          </ul>
        ) : <Empty>No events yet.</Empty>}
      </Section>
      <Section title="Hunter" right={hunt?.round ? `round ${hunt.round}` : undefined}>
        {hunt?.findings?.length ? (
          <ul className="space-y-1.5 text-sm">
            {hunt.findings.map((f, i) => (
              <li key={f.id ?? i} className="flex flex-wrap items-center gap-1.5">
                <Badge variant={f.severity === "high" || f.severity === "critical" ? "destructive" : "outline"} className="text-[10px]">{f.severity ?? "?"}</Badge>
                <span className="min-w-0 flex-1">{f.title}</span>
                {f.disposition && <span className="text-xs text-muted-foreground">{f.disposition}</span>}
              </li>
            ))}
          </ul>
        ) : <Empty>No hunt findings.</Empty>}
      </Section>
    </div>
  );
}

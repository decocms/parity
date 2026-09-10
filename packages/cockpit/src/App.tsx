import { useState } from "react";
import { Activity, Columns03, Eye, Moon01, Sun, Zap } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { BuildView } from "./components/build-view.tsx";
import { type AnchoredNote, ComparePanes } from "./components/compare-panes.tsx";
import { Panel } from "./components/panel.tsx";
import { type ComponentBench, COMPONENTS, dirtyFirst } from "./data/components.ts";

const NAV = [
  { id: "board", label: "Board", Icon: Columns03 },
  { id: "diff", label: "Diff", Icon: Eye },
  { id: "build", label: "Build", Icon: Zap },
  { id: "activity", label: "Activity", Icon: Activity },
];

function DeltaCell({ d }: { d: number | null }) {
  if (d == null) return <span className="text-muted-foreground">—</span>;
  return <span className={`font-medium ${d < 0 ? "text-destructive" : "text-success"}`}>{d > 0 ? `+${d}` : d}</span>;
}

/** The clickable component list — dirty first, like the old cockpit's picker. */
function ComponentPicker({
  selected,
  onSelect,
}: {
  selected: string;
  onSelect: (name: string) => void;
}) {
  return (
    <Panel title="Components" className="flex min-h-0 flex-col">
      <ul className="min-h-0 flex-1 overflow-auto">
        {dirtyFirst(COMPONENTS).map((c) => {
          const dirty = c.deltas.length > 0;
          return (
            <li key={c.name}>
              <button
                type="button"
                onClick={() => onSelect(c.name)}
                data-active={selected === c.name}
                className="flex w-full flex-col gap-1.5 border-b border-border/50 px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-accent/60 data-[active=true]:bg-accent data-[active=true]:shadow-[inset_2px_0_0_var(--primary)]"
              >
                <span className="text-sm font-medium">{c.name}</span>
                <div className="flex flex-wrap items-center gap-1">
                  {dirty ? (
                    <Badge variant="outline" className="border-destructive/40 text-[10px] text-destructive">
                      {c.deltas.length} deltas
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="border-success/40 text-[10px] text-success">
                      clean
                    </Badge>
                  )}
                  {c.motion.length > 0 && (
                    <Badge variant="outline" className="border-warning/40 text-[10px] text-warning">
                      {c.motion.length} motion
                    </Badge>
                  )}
                  <Badge variant="outline" className="text-[10px] text-muted-foreground">
                    {c.viewport}
                  </Badge>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

/** Box-tree + motion detail for the selected component. */
function ComponentDetail({ comp }: { comp: ComponentBench }) {
  return (
    <Panel title="Component deltas">
      <Tabs defaultValue="deltas">
        <TabsList variant="underline" className="px-3">
          <TabsTrigger variant="underline" value="deltas">
            Box-tree
          </TabsTrigger>
          <TabsTrigger variant="underline" value="motion">
            Motion
          </TabsTrigger>
        </TabsList>
        <TabsContent value="deltas" className="m-0">
          {comp.deltas.length === 0 ? (
            <p className="p-3 text-xs text-muted-foreground">Geometry clean — no box-tree deltas.</p>
          ) : (
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">selector</th>
                  <th className="px-3 py-2 font-medium">prop</th>
                  <th className="px-3 py-2 text-right font-medium">Δ</th>
                </tr>
              </thead>
              <tbody>
                {comp.deltas.map((r) => (
                  <tr key={`${r.key}-${r.prop}`} className="border-b border-border/50 last:border-0">
                    <td className="px-3 py-2 font-mono">{r.key}</td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">{r.prop}</td>
                    <td className="px-3 py-2 text-right font-mono">
                      <DeltaCell d={r.d} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </TabsContent>
        <TabsContent value="motion" className="m-0 flex flex-col gap-2 p-3">
          {comp.motion.length === 0 ? (
            <p className="text-xs text-muted-foreground">No motion findings.</p>
          ) : (
            comp.motion.map((m) => (
              <div key={m.key} className="rounded-lg border border-border p-2.5">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs">{m.key}</span>
                  <Badge variant="destructive" className="text-[10px]">
                    {m.kind}
                  </Badge>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{m.detail}</p>
              </div>
            ))
          )}
        </TabsContent>
      </Tabs>
    </Panel>
  );
}

function NotesPanel({ notes }: { notes: AnchoredNote[] }) {
  return (
    <Panel
      title="Notes → instructions"
      badge={notes.length > 0 ? <Badge variant="secondary">{notes.length}</Badge> : undefined}
    >
      <div className="p-3">
        {notes.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Turn on <span className="text-special">Annotate</span>, then click any element on either
            side to leave a note. It becomes an instruction the agent picks up.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {notes.map((n, i) => (
              <li key={i} className="rounded-lg border border-border p-2.5">
                <div className="mb-1 flex items-center gap-2">
                  <Badge variant="outline" className="border-special/40 text-[10px] text-special">
                    {n.side}
                  </Badge>
                  <code className="truncate font-mono text-[11px] text-muted-foreground">{n.selector}</code>
                </div>
                <p className="text-sm">{n.text}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}

function DiffView({
  selected,
  onSelect,
  notes,
  onNote,
}: {
  selected: string;
  onSelect: (name: string) => void;
  notes: AnchoredNote[];
  onNote: (n: AnchoredNote) => void;
}) {
  const comp = COMPONENTS.find((c) => c.name === selected) ?? COMPONENTS[0]!;

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">{comp.name}</h2>
        {comp.deltas.length > 0 ? (
          <Badge variant="warning">{comp.deltas.length} deltas</Badge>
        ) : (
          <Badge variant="success">clean</Badge>
        )}
        {comp.motion.length > 0 && <Badge variant="destructive">{comp.motion.length} motion</Badge>}
        <Badge variant="outline" className="gap-1.5">
          <Spinner size="2xs" /> measuring
        </Badge>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" size="sm">
            Accept as-is
          </Button>
          <Button variant="brand" size="sm">
            Re-run bench
          </Button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto lg:grid-cols-[200px_minmax(0,1fr)_340px] lg:overflow-hidden">
        <ComponentPicker selected={selected} onSelect={onSelect} />
        <ComparePanes prodUrl="/sample/prod.html" candUrl="/sample/cand.html" onNote={onNote} />
        <div className="flex min-h-0 flex-col gap-4 overflow-auto">
          <ComponentDetail comp={comp} />
          <NotesPanel notes={notes} />
        </div>
      </div>
    </div>
  );
}

function Placeholder({ label }: { label: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center">
      <p className="text-sm text-muted-foreground">{label} — coming in a later wave.</p>
    </div>
  );
}

export function App() {
  const [dark, setDark] = useState(true);
  const [nav, setNav] = useState("diff");
  const [selected, setSelected] = useState("Header");
  const [notes, setNotes] = useState<AnchoredNote[]>([]);

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
  }

  function openComponent(name: string) {
    setSelected(name);
    setNav("diff");
  }

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        {/* Top bar — no sidebar; the views live here */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
          <div className="flex items-center gap-2">
            <div className="size-5 rounded-md bg-brand" />
            <span className="font-semibold tracking-tight">parity</span>
          </div>

          <nav className="ml-2 flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
            {NAV.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setNav(id)}
                data-active={nav === id}
                className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm"
              >
                <Icon className="size-3.5" />
                {label}
              </button>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-3 font-mono text-xs text-muted-foreground">
            <span className="hidden items-center gap-1.5 md:flex">
              <span className="size-2 rounded-full bg-chart-1" /> osklen.com
              <span className="opacity-50">→</span>
              <span className="size-2 rounded-full bg-chart-2" /> localhost:3000
            </span>
            <Badge variant="outline" className="font-mono text-[10px]">
              porting / pages · round 3
            </Badge>
            <Button variant="ghost" size="icon-sm" onClick={toggleTheme} title="Toggle theme">
              {dark ? <Sun className="size-4" /> : <Moon01 className="size-4" />}
            </Button>
          </div>
        </header>

        {nav === "diff" ? (
          <DiffView
            selected={selected}
            onSelect={setSelected}
            notes={notes}
            onNote={(n) => setNotes((prev) => [n, ...prev])}
          />
        ) : nav === "build" ? (
          <BuildView onOpen={openComponent} />
        ) : (
          <Placeholder label={NAV.find((n) => n.id === nav)?.label ?? ""} />
        )}
      </div>
    </TooltipProvider>
  );
}

import { useState } from "react";
import { Activity, Columns03, Eye, Moon01, Sun, Zap } from "@untitledui/icons";
import type { ReactNode } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Separator } from "@ui/components/separator.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { type AnchoredNote, ComparePanes } from "./components/compare-panes.tsx";

/** Stand-in data — the shape parity's box-tree diff (`bench-*.json`) produces. */
const DELTAS = [
  { key: "header", prop: "rect.height", prod: "72px", cand: "64px", d: -8 },
  { key: "header > .logo", prop: "margin-top", prod: "32px", cand: "24px", d: -8 },
  { key: "header > .logo", prop: "justify-self", prod: "center", cand: "start", d: null },
  { key: "header > nav > a", prop: "gap", prod: "40px", cand: "32px", d: -8 },
  { key: ".card .price", prop: "font-weight", prod: "700", cand: "600", d: null },
] as const;

const MOTION = [
  {
    key: "header > nav > a",
    kind: "missing-transition",
    detail: "prod transitions color+background 300ms; cand only color 150ms",
  },
  {
    key: "header > nav > a::after",
    kind: "missing-element",
    detail: "prod draws a 1px underline via ::after on hover; cand has none",
  },
];

const NAV = [
  { id: "board", label: "Board", Icon: Columns03 },
  { id: "diff", label: "Diff", Icon: Eye },
  { id: "run", label: "Run", Icon: Zap },
  { id: "activity", label: "Activity", Icon: Activity },
];

function DeltaCell({ d }: { d: number | null }) {
  if (d == null) return <span className="text-muted-foreground">—</span>;
  return <span className={`font-medium ${d < 0 ? "text-destructive" : "text-success"}`}>{d > 0 ? `+${d}` : d}</span>;
}

/** A rail panel — one bordered surface (no nested DS Card/Table, which would
 *  double the card-shadow ring and clip it at the corners). */
function Panel({ title, badge, children }: { title: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <h3 className="text-sm font-semibold">{title}</h3>
        {badge}
      </div>
      <Separator />
      {children}
    </section>
  );
}

function DiffView({ notes, onNote }: { notes: AnchoredNote[]; onNote: (n: AnchoredNote) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">Header</h2>
        <Badge variant="warning">4 deltas</Badge>
        <Badge variant="destructive">2 motion</Badge>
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

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* Hero: prod × candidate, live */}
        <ComparePanes prodUrl="/sample/prod.html" candUrl="/sample/cand.html" onNote={onNote} />

        {/* Right rail: deltas + notes */}
        <div className="flex min-h-0 flex-col gap-4 overflow-auto">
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
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="px-3 py-2 font-medium">selector</th>
                      <th className="px-3 py-2 font-medium">prop</th>
                      <th className="px-3 py-2 text-right font-medium">Δ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {DELTAS.map((r) => (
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
              </TabsContent>
              <TabsContent value="motion" className="m-0 flex flex-col gap-2 p-3">
                {MOTION.map((m) => (
                  <div key={m.key} className="rounded-lg border border-border p-2.5">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs">{m.key}</span>
                      <Badge variant="destructive" className="text-[10px]">
                        {m.kind}
                      </Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{m.detail}</p>
                  </div>
                ))}
              </TabsContent>
            </Tabs>
          </Panel>

          <Panel
            title="Notes → instructions"
            badge={notes.length > 0 ? <Badge variant="secondary">{notes.length}</Badge> : undefined}
          >
            <div className="p-3">
              {notes.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Turn on <span className="text-special">Annotate</span>, then click any element on
                  either side to leave a note. It becomes an instruction the agent picks up.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {notes.map((n, i) => (
                    <li key={i} className="rounded-lg border border-border p-2.5">
                      <div className="mb-1 flex items-center gap-2">
                        <Badge variant="outline" className="border-special/40 text-[10px] text-special">
                          {n.side}
                        </Badge>
                        <code className="truncate font-mono text-[11px] text-muted-foreground">
                          {n.selector}
                        </code>
                      </div>
                      <p className="text-sm">{n.text}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Panel>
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
  const [notes, setNotes] = useState<AnchoredNote[]>([]);

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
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
          <DiffView notes={notes} onNote={(n) => setNotes((prev) => [n, ...prev])} />
        ) : (
          <Placeholder label={NAV.find((n) => n.id === nav)?.label ?? ""} />
        )}
      </div>
    </TooltipProvider>
  );
}

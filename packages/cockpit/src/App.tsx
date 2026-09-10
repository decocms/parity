import { useState } from "react";
import { Activity, Columns03, Eye, Moon01, Sun, Zap } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "@ui/components/card.tsx";
import { Separator } from "@ui/components/separator.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@ui/components/table.tsx";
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
      <div className="flex h-dvh w-full overflow-hidden bg-sidebar text-foreground">
        {/* Sidebar */}
        <aside className="flex w-60 shrink-0 flex-col">
          <div className="flex h-12 items-center gap-2 px-4">
            <div className="size-5 rounded-md bg-brand" />
            <span className="font-semibold tracking-tight">parity</span>
            <Badge variant="outline" className="ml-auto font-mono text-[10px]">
              cockpit
            </Badge>
          </div>
          <nav className="flex flex-col gap-0.5 px-2 py-2">
            {NAV.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setNav(id)}
                data-active={nav === id}
                className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-sidebar-foreground/70 transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-foreground"
              >
                <Icon className="size-4 opacity-70" />
                {label}
              </button>
            ))}
          </nav>
          <div className="mt-auto px-4 py-3 font-mono text-[11px] leading-relaxed text-muted-foreground">
            osklen · faststore-v4
            <br />
            phase: porting / pages
            <br />
            round 3 · page /new-in
          </div>
        </aside>

        {/* Inset */}
        <main className="m-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-background card-shadow">
          {/* Header */}
          <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
            <h1 className="text-sm font-semibold">Migration parity</h1>
            <div className="flex items-center gap-3 font-mono text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-chart-1" /> www.osklen.com
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-chart-2" /> localhost:3000
              </span>
            </div>
            <Button variant="ghost" size="sm" className="ml-auto" onClick={toggleTheme}>
              {dark ? <Sun className="size-4" /> : <Moon01 className="size-4" />}
              {dark ? "Light" : "Dark"}
            </Button>
          </header>

          {/* Diff view */}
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

            <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
              {/* Hero: prod × candidate, live */}
              <ComparePanes
                prodUrl="/sample/prod.html"
                candUrl="/sample/cand.html"
                onNote={(n) => setNotes((prev) => [n, ...prev])}
              />

              {/* Right rail: deltas + notes */}
              <div className="flex min-h-0 flex-col gap-4 overflow-auto">
                <Card className="p-0">
                  <CardHeader className="p-3">
                    <CardTitle className="text-sm">Component deltas</CardTitle>
                  </CardHeader>
                  <Separator />
                  <CardContent className="p-0">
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
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>selector</TableHead>
                              <TableHead>prop</TableHead>
                              <TableHead className="text-right">Δ</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {DELTAS.map((r) => (
                              <TableRow key={`${r.key}-${r.prop}`}>
                                <TableCell className="font-mono text-xs">{r.key}</TableCell>
                                <TableCell className="text-xs text-muted-foreground">{r.prop}</TableCell>
                                <TableCell className="text-right font-mono text-xs">
                                  <DeltaCell d={r.d} />
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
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
                  </CardContent>
                </Card>

                <Card className="p-0">
                  <CardHeader className="flex-row items-center gap-2 p-3">
                    <CardTitle className="text-sm">Notes → instructions</CardTitle>
                    {notes.length > 0 && <Badge variant="secondary">{notes.length}</Badge>}
                  </CardHeader>
                  <Separator />
                  <CardContent className="p-3">
                    {notes.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        Turn on <span className="text-special">Annotate</span>, then click any element
                        on either side to leave a note. It becomes an instruction the agent picks up.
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
                  </CardContent>
                </Card>
              </div>
            </div>
          </div>
        </main>
      </div>
    </TooltipProvider>
  );
}

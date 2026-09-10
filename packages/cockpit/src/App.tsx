import { useState } from "react";
import { Activity, Browser, Columns03, Moon01, Sun } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { PageView } from "./components/page-view.tsx";
import { PAGES, pageByPath } from "./data/components.ts";

const NAV = [
  { id: "board", label: "Board", Icon: Columns03 },
  { id: "page", label: "Page", Icon: Browser },
  { id: "activity", label: "Activity", Icon: Activity },
];

/** The board — the migration's pages as the launcher. Click one to open it. */
function BoardView({ onOpen }: { onOpen: (path: string) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">Pages</h2>
        <Badge variant="secondary">{PAGES.length}</Badge>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {PAGES.map((p) => {
          const total = p.components.length;
          const settled = p.components.filter((c) => c.deltas.length === 0).length;
          const done = settled === total;
          return (
            <button
              key={p.path}
              type="button"
              onClick={() => onOpen(p.path)}
              className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:bg-accent/50"
            >
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{p.path}</span>
                <Badge variant="outline" className="text-[10px] text-muted-foreground">
                  {p.kind}
                </Badge>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant={done ? "success" : "secondary"}>
                  {settled}/{total} settled
                </Badge>
                {!done && (
                  <span className="text-xs text-muted-foreground">
                    {total - settled} in flight
                  </span>
                )}
              </div>
            </button>
          );
        })}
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
  const [nav, setNav] = useState("page");
  const [path, setPath] = useState("/new-in-roseira-jacquard");

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
  }

  function openPage(p: string) {
    setPath(p);
    setNav("page");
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

        {nav === "board" ? (
          <BoardView onOpen={openPage} />
        ) : nav === "page" ? (
          <PageView key={path} page={pageByPath(path)} pages={PAGES} onSelectPage={setPath} />
        ) : (
          <Placeholder label={NAV.find((n) => n.id === nav)?.label ?? ""} />
        )}
      </div>
    </TooltipProvider>
  );
}

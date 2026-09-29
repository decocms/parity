import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle, ChevronDown } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import { type AnchoredNote, ComparePanes } from "./compare-panes.tsx";
import { Panel } from "./panel.tsx";
import { type CockpitEvent, createTask, loadEvents, postNote, subscribeEvents } from "../lib/api.ts";
import { deriveComponents } from "../lib/progress.ts";
import { type ComponentBench, type PageData, dirtyFirst } from "../data/components.ts";

/** Component state.
 *  Static (from plan + bench): settled | needs-work | pending.
 *  Live (from the event feed): porting | measuring — set while an agent is
 *  actually working, then resolved back to settled/needs-work by a bench event. */
type Status = "settled" | "needs-work" | "pending" | "porting" | "measuring";
interface Live {
  status: Status;
  deltas?: number;
}

/** The static, real status from the plan + bench (no live event yet). */
function baseStatus(c: ComponentBench): Status {
  if (c.settled) return "settled";
  if (c.deltas.length > 0) return "needs-work";
  // No deltas: settled if it was measured clean, pending if never benched.
  return c.measured === false ? "pending" : "settled";
}

function DeltaCell({ d }: { d: number | null }) {
  if (d == null) return <span className="text-muted-foreground">—</span>;
  return <span className={`font-medium ${d < 0 ? "text-destructive" : "text-success"}`}>{d > 0 ? `+${d}` : d}</span>;
}

interface PagePick {
  path: string;
  kind: string;
}

/** The page title doubles as the page switcher — click it to change which page
 *  you are watching. Minimal dropdown (no extra dep). */
function PageSwitcher({
  page,
  pages,
  onSelect,
}: {
  page: PageData;
  pages: PagePick[];
  onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-sm font-semibold transition-colors hover:bg-accent"
      >
        {page.path}
        <ChevronDown className="size-3.5 text-muted-foreground" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <ul className="absolute left-0 top-full z-50 mt-1 w-72 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg">
            {pages.map((p) => (
              <li key={p.path}>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(p.path);
                    setOpen(false);
                  }}
                  data-active={p.path === page.path}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent data-[active=true]:bg-accent"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{p.path}</span>
                  <Badge variant="outline" className="text-[10px] text-muted-foreground">
                    {p.kind}
                  </Badge>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Join a site base with the page path, so switching pages navigates the
 *  iframe. Sample fallback is a single file — left as-is. */
function withPath(base: string, path: string): string {
  if (/^https?:\/\//.test(base)) {
    try {
      return new URL(path, base).href;
    } catch {
      /* bad path */
    }
  }
  return base;
}

function StatusIcon({ status }: { status: Status }) {
  if (status === "settled") return <CheckCircle className="size-4 text-success" />;
  if (status === "measuring") return <Spinner size="2xs" />;
  if (status === "porting") return <span className="size-2 animate-pulse-brightness rounded-full bg-special" />;
  if (status === "needs-work") return <span className="size-2 rounded-full bg-warning" />;
  return <span className="size-2 rounded-full border border-muted-foreground/40" />;
}

export function PageView({
  page,
  pages,
  onSelectPage,
  prodUrl,
  candUrl,
  targetName,
}: {
  page: PageData;
  pages: PagePick[];
  onSelectPage: (path: string) => void;
  prodUrl: string;
  candUrl: string;
  targetName?: string;
}) {
  const rows = dirtyFirst(page.components);
  const [selected, setSelected] = useState(() => rows[0]?.name ?? "");

  const [notes, setNotes] = useState<AnchoredNote[]>([]);
  const [tab, setTab] = useState("deltas");
  const [toast, setToast] = useState<string | null>(null);
  // Live status per component, driven by the event feed — this is what makes
  // porting/measuring animate for real when a migration is running.
  const [live, setLive] = useState<Record<string, Live>>({});

  useEffect(() => {
    setLive({}); // reset when the page changes
    // Apply one event to this page's component statuses (backfill + live use it).
    const apply = (e: CockpitEvent) => {
      const comp = typeof e.component === "string" ? e.component : null;
      if (!comp) return;
      if (e.page && e.page !== page.path) return; // only this page's components
      setLive((prev) => {
        if (e.type === "dispatch") return { ...prev, [comp]: { status: "porting" } };
        if (e.type === "bench" || e.type === "section") {
          const deltas = typeof e.deltas === "number" ? e.deltas : undefined;
          const clean = e.clean === true || deltas === 0;
          return { ...prev, [comp]: clean ? { status: "settled", deltas: 0 } : { status: "needs-work", deltas } };
        }
        return prev;
      });
    };
    let ok = true;
    loadEvents().then((evs) => ok && evs.forEach(apply)); // backfill so it survives a reopen
    const unsub = subscribeEvents(apply);
    return () => {
      ok = false;
      unsub();
    };
  }, [page.path]);

  const statusOf = (c: ComponentBench): Status => live[c.name]?.status ?? baseStatus(c);
  const deltasOf = (c: ComponentBench): number => live[c.name]?.deltas ?? c.deltas.length;

  // All migration events (backfill + live), for the "also in progress" section —
  // globals and off-page components being worked on right now. Not page-scoped:
  // in this deco-fresh plan most real work lives outside any sampled page.
  const [events, setEvents] = useState<CockpitEvent[]>([]);
  useEffect(() => {
    let ok = true;
    loadEvents().then((e) => ok && setEvents(e));
    const unsub = subscribeEvents((e) => setEvents((prev) => [...prev, e]));
    return () => {
      ok = false;
      unsub();
    };
  }, []);
  const ownNames = new Set(rows.map((r) => r.name));
  const alsoInProgress = deriveComponents(events).filter((c) => !ownNames.has(c.name));

  // Stable across renders so the memoized ComparePanes (the iframe) doesn't
  // re-render — and reload the site — every time a live event updates the list.
  const addNote = useCallback(
    (n: AnchoredNote) => {
      setNotes((prev) => [n, ...prev]);
      setTab("notes"); // jump to Notes so the captured note is visible
      // Persist to .parity/notes.jsonl (+ emit a live event) via the daemon.
      if (n.run) {
        createTask({ ...n, page: page.path, prodUrl, candUrl }).then((r) => {
          setToast("error" in r ? `Task not started: ${r.error}` : "Task started — capturing both sides, then the orchestrator runs → Tasks");
          window.setTimeout(() => setToast(null), 5000);
        });
        return;
      }
      postNote({ page: page.path, side: n.side, selector: n.selector, text: n.text }).then((saved) => {
        setToast(saved ? "Note saved to .parity/notes.jsonl → Activity" : "Note captured (no daemon running)");
        window.setTimeout(() => setToast(null), 3200);
      });
    },
    [page.path, prodUrl, candUrl],
  );

  // Stable iframe URLs — recomputed only when the site or page actually changes,
  // not on every live event, so the panes don't reload mid-animation.
  const prodSrc = useMemo(() => withPath(prodUrl, page.path), [prodUrl, page.path]);
  const candSrc = useMemo(() => withPath(candUrl, page.path), [candUrl, page.path]);

  const settled = rows.filter((r) => statusOf(r) === "settled").length;
  const pending = rows.filter((r) => statusOf(r) === "pending").length;
  const remaining = rows.reduce((s, r) => s + (statusOf(r) === "settled" ? 0 : deltasOf(r)), 0);
  const sel = rows.find((r) => r.name === selected) ?? rows[0]!;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top strip — page + real progress (no simulation) */}
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2.5">
        <PageSwitcher page={page} pages={pages} onSelect={onSelectPage} />
        <Badge variant="outline">{page.kind}</Badge>
        <Badge variant={settled === rows.length ? "success" : "secondary"}>
          {settled} of {rows.length} settled
        </Badge>
        {remaining > 0 && (
          <span className="text-xs text-muted-foreground">
            <span className="font-medium text-warning">{remaining}</span> deltas to resolve
          </span>
        )}
        {pending > 0 && (
          <span className="text-xs text-muted-foreground">· {pending} not measured yet</span>
        )}
      </div>

      {/* Master (components) + detail (compare over deltas), adjacent */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto p-4 lg:grid-cols-[260px_minmax(0,1fr)] lg:overflow-hidden">
        {/* The one component list: real status AND picker */}
        <Panel title="Components" className="flex min-h-0 flex-col">
          <ul className="min-h-0 flex-1 overflow-auto">
            {rows.map((r) => {
              const status = statusOf(r);
              return (
                <li key={r.name}>
                  <button
                    type="button"
                    onClick={() => setSelected(r.name)}
                    data-active={selected === r.name}
                    className="relative flex w-full items-center gap-2.5 border-b border-border/50 px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-accent/60 data-[active=true]:bg-accent data-[active=true]:shadow-[inset_2px_0_0_var(--primary)]"
                  >
                    <span className="grid size-5 shrink-0 place-items-center">
                      <StatusIcon status={status} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{r.name}</span>
                        {r.provenance === "library" && (
                          <Badge variant="outline" className="border-success/40 text-[10px] text-success">
                            lib
                          </Badge>
                        )}
                      </div>
                    </div>
                    {/* Loading bar as a bottom-edge overlay — absolute so mounting
                        it when porting starts (and unmounting on settle) never
                        changes the row height, i.e. no list reflow / jump. */}
                    {status === "porting" && (
                      <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-muted">
                        <span className="block h-full animate-preview-ramp bg-brand" />
                      </span>
                    )}
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {status === "settled" ? (
                        <span className="text-success">0 Δ</span>
                      ) : status === "pending" ? (
                        "—"
                      ) : status === "porting" ? (
                        <span className="text-special">porting</span>
                      ) : (
                        `${deltasOf(r)} Δ`
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          {/* Globals + off-page components being worked on live (from events).
              In this deco-fresh plan most real work sits outside any sampled
              page, so it wouldn't show above — this surfaces it as it happens. */}
          {alsoInProgress.length > 0 && (
            <div className="shrink-0 border-t border-border">
              <div className="px-3 py-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/60">
                Also in progress
              </div>
              <ul className="max-h-56 overflow-auto">
                {alsoInProgress.map((c) => {
                  const st = c.status === "built" ? "settled" : c.status;
                  return (
                    <li
                      key={c.name}
                      className="relative flex items-center gap-2.5 border-b border-border/50 px-3 py-2.5 last:border-0"
                    >
                      <span className="grid size-5 shrink-0 place-items-center">
                        <StatusIcon status={st} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <span className="truncate text-sm font-medium">{c.name}</span>
                        {c.detail && (
                          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{c.detail}</p>
                        )}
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
                  );
                })}
              </ul>
            </div>
          )}
        </Panel>

        {/* Detail: the visual on top, the numbers right under it */}
        <div className="flex min-h-0 flex-col gap-4">
          <div className="min-h-0 flex-1">
            <ComparePanes
              prodUrl={prodSrc}
              candUrl={candSrc}
              candLabel={targetName}
              focusSelector={sel.selector ?? null}
              onNote={addNote}
            />
          </div>

          <Panel title={`${sel.name} — details`} className="flex h-64 shrink-0 flex-col">
            <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
              <TabsList variant="underline" className="px-3">
                <TabsTrigger variant="underline" value="deltas">
                  Box-tree {sel.deltas.length > 0 && <span className="ml-1 text-destructive">{sel.deltas.length}</span>}
                </TabsTrigger>
                <TabsTrigger variant="underline" value="motion">
                  Motion {sel.motion.length > 0 && <span className="ml-1 text-warning">{sel.motion.length}</span>}
                </TabsTrigger>
                <TabsTrigger variant="underline" value="notes">
                  Notes {notes.length > 0 && <span className="ml-1 text-special">{notes.length}</span>}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="deltas" className="m-0 min-h-0 flex-1 overflow-auto">
                {sel.deltas.length === 0 ? (
                  <p className="p-3 text-xs text-muted-foreground">
                    {statusOf(sel) === "pending"
                      ? "Not measured yet — run `parity bench` for this component."
                      : "Geometry clean — no box-tree deltas."}
                  </p>
                ) : (
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border text-left text-muted-foreground">
                        <th className="px-3 py-2 font-medium">selector</th>
                        <th className="px-3 py-2 font-medium">property</th>
                        <th className="px-3 py-2 text-right font-medium">prod</th>
                        <th className="px-3 py-2 text-right font-medium">cand</th>
                        <th className="px-3 py-2 text-right font-medium">Δ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sel.deltas.map((r) => (
                        <tr key={`${r.key}-${r.prop}`} className="border-b border-border/50 last:border-0">
                          <td className="px-3 py-2 font-mono">{r.key}</td>
                          <td className="px-3 py-2 font-mono text-muted-foreground">{r.prop}</td>
                          <td className="px-3 py-2 text-right font-mono text-muted-foreground">{r.prod}</td>
                          <td className="px-3 py-2 text-right font-mono">{r.cand}</td>
                          <td className="px-3 py-2 text-right font-mono">
                            <DeltaCell d={r.d} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </TabsContent>

              <TabsContent value="motion" className="m-0 min-h-0 flex-1 overflow-auto p-3">
                {sel.motion.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No motion findings.</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {sel.motion.map((m) => (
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
                  </div>
                )}
              </TabsContent>

              <TabsContent value="notes" className="m-0 min-h-0 flex-1 overflow-auto p-3">
                {notes.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Turn on <span className="text-special">Annotate</span> in the compare toolbar, then
                    click any element to leave a note anchored to it.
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
              </TabsContent>
            </Tabs>
          </Panel>
        </div>
      </div>

      {toast && (
        <div className="fixed bottom-6 right-6 z-[70] flex items-center gap-2 rounded-xl border border-border bg-popover px-3.5 py-2.5 text-sm shadow-lg">
          <CheckCircle className="size-4 text-success" />
          <span className="text-foreground">{toast}</span>
        </div>
      )}
    </div>
  );
}

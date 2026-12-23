import { useCallback, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type CellState, type ScenarioCell, type ScenarioMatrix, canShots, loadScenarios, scenarioShotUrl } from "../lib/hub.ts";
import type { Tone } from "../lib/strings.ts";
import { QaChecklist } from "./hub-qa-checklist.tsx";
import { Empty, Section, Skeleton, StatusChip } from "./hub-parts.tsx";

/**
 * Cenários: pages × environment scenarios of the newest run that captured any (`parity run
 * --scenario`). A cell is green only when both sides were captured, readable and judged with no
 * finding; every hole (not captured, unreadable, unjudged) says why in grey or amber. The grid's
 * job is to show what was NOT measured as plainly as what failed.
 */

const STATE: Record<CellState, { tone: Tone; label: string; cls: string }> = {
  pass: { tone: "ok", label: "ok", cls: "border-tone-ok/40 bg-tone-ok/10 text-tone-ok" },
  fail: { tone: "bad", label: "falha", cls: "border-tone-bad/50 bg-tone-bad/15 text-tone-bad" },
  warn: { tone: "warn", label: "atenção", cls: "border-tone-warn/50 bg-tone-warn/15 text-tone-warn" },
  inconclusive: { tone: "info", label: "inconclusivo", cls: "border-tone-info/40 bg-tone-info/10 text-tone-info" },
  "not-measured": { tone: "neutral", label: "não medido", cls: "border-dashed border-border text-muted-foreground" },
};
const ORDER: CellState[] = ["fail", "warn", "inconclusive", "not-measured", "pass"];

/** The page frame every screen draws for itself (see hub-tasks). */
const WRAP = "mx-auto w-full max-w-6xl p-3 sm:p-4";

const KIND: Record<string, string> = { network: "Rede", power: "Energia", "in-app": "App", storage: "Sessão", a11y: "Acessibilidade" };

/** `/p/x::mobile` → `/p/x` + `mobile`. */
const pageParts = (key: string) => {
  const i = key.lastIndexOf("::");
  return i < 0 ? { path: key, vp: "" } : { path: key.slice(0, i), vp: key.slice(i + 2) };
};

export function ScenariosScreen() {
  const [m, setM] = useState<ScenarioMatrix | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<{ page: string; scenario: string } | null>(null);
  // The tab lives in the URL (`?tab=device`) like every other view state, so a link opens it.
  const [tab, setTabState] = useState<"auto" | "checklist">(() => (["checklist", "device"].includes(new URLSearchParams(location.search).get("tab") ?? "") ? "checklist" : "auto"));
  const setTab = (t: "auto" | "checklist") => {
    const u = new URL(location.href);
    if (t === "checklist") u.searchParams.set("tab", "checklist");
    else u.searchParams.delete("tab");
    history.replaceState(history.state, "", u);
    setTabState(t);
  };
  const load = useCallback(() => {
    loadScenarios()
      .then((x) => {
        setM(x);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  if (err) return <div className={WRAP}><Empty>Não foi possível ler os cenários: {err}</Empty></div>;
  if (!m) return <div className={WRAP}><Skeleton className="h-64" /></div>;

  const cell = sel ? m.cells[sel.page]?.[sel.scenario] : undefined;
  const scen = sel ? m.scenarios.find((s) => s.id === sel.scenario) : undefined;

  return (
    <div className={`${WRAP} space-y-4`}>
      <header className="flex flex-wrap items-end gap-3">
        <div>
          <h2 className="text-lg font-semibold">Cenários</h2>
          <p className="text-sm text-muted-foreground">
            A mesma página em condições reais (rede lenta, economia de bateria, link aberto dentro do Instagram, visita de retorno), prod × candidata na mesma condição.
          </p>
        </div>
        <Button size="sm" variant="outline" className="ml-auto" onClick={load}>
          Atualizar
        </Button>
      </header>

      <div role="tablist" aria-label="Tipo de cenário" className="inline-flex rounded-lg border border-border p-0.5">
        {(
          [
            ["auto", "Automáticos"],
            ["checklist", "Checklist"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`rounded-md px-3 py-1 text-sm ${tab === id ? "bg-accent text-foreground" : "text-muted-foreground"}`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "checklist" ? (
        <QaChecklist />
      ) : !m.run ? (
        <Section title="Nenhum run com cenários ainda">
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">Nenhum run desta migração capturou um cenário. Rode, gravando dentro do <code>.parity</code>:</p>
            <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">
              parity run --prod &lt;prod&gt; --cand &lt;cand&gt; --scenario slow-3g,low-power,inapp-instagram,returning --output .parity/parity-output
            </pre>
            <p className="text-muted-foreground">
              Lista completa: <code>parity scenarios</code>.
            </p>
          </div>
        </Section>
      ) : (
        <>
          <Summary m={m} />
          {m.skippedReason && <p className="text-sm text-tone-warn">Cenários não rodaram neste run: {m.skippedReason}</p>}
          <Section
            title="Páginas × cenários"
            right={
              <span>
                run {m.run.id} · {m.pages.length} página(s) · {m.scenarios.length} cenário(s)
              </span>
            }
          >
            {m.pages.length === 0 ? (
              <Empty>O run pediu cenários, mas nenhuma captura foi gravada.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-separate border-spacing-1 text-sm">
                  <thead>
                    <tr>
                      <th className="px-2 py-1 text-left text-xs font-medium text-muted-foreground">Página</th>
                      {m.scenarios.map((s) => (
                        <th key={s.id} className="min-w-28 px-2 py-1 text-left align-bottom text-xs font-medium" title={s.label}>
                          <span className="block text-[10px] uppercase tracking-wide text-muted-foreground">{KIND[s.kind] ?? s.kind}</span>
                          {s.id}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {m.pages.map((p) => {
                      const { path, vp } = pageParts(p);
                      return (
                        <tr key={p}>
                          <td className="whitespace-nowrap px-2 py-1">
                            <span className="font-mono text-xs">{path}</span>
                            {vp && <span className="ml-2 text-xs text-muted-foreground">{vp}</span>}
                          </td>
                          {m.scenarios.map((s) => {
                            const c = m.cells[p]?.[s.id];
                            const st = STATE[c?.state ?? "not-measured"];
                            const active = sel?.page === p && sel?.scenario === s.id;
                            return (
                              <td key={s.id}>
                                <button
                                  type="button"
                                  onClick={() => setSel(active ? null : { page: p, scenario: s.id })}
                                  aria-pressed={active}
                                  title={c?.reason ?? c?.findings[0]?.summary ?? st.label}
                                  className={`flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left text-xs font-medium transition-colors ${st.cls} ${active ? "ring-2 ring-ring" : "hover:brightness-110"}`}
                                >
                                  <span>{st.label}</span>
                                  {c && c.findings.filter((f) => !f.inconclusive).length > 0 && (
                                    <span className="tabular-nums">{c.findings.filter((f) => !f.inconclusive).length}</span>
                                  )}
                                </button>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          {sel && cell && scen && <CellDetail runId={m.run.id} page={sel.page} label={scen.label} cell={cell} onClose={() => setSel(null)} />}
        </>
      )}

      {tab === "auto" && (
      <div className="grid gap-4 md:grid-cols-2">
        <Section title="Ainda não rodados" right={<span>{m.notRun.length}</span>}>
          {m.notRun.length === 0 ? (
            <Empty>Todos os cenários automáticos rodaram neste run.</Empty>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">Cobertura que ninguém mediu. Não contam como ok.</p>
              <div className="flex flex-wrap gap-1.5">
                {m.notRun.map((s) => (
                  <StatusChip key={s.id} tone="neutral" title={s.label}>
                    {s.id}
                  </StatusChip>
                ))}
              </div>
            </div>
          )}
        </Section>
        <Section
          title="Só no aparelho"
          right={
            <button type="button" className="underline" onClick={() => setTab("checklist")}>
              abrir a checklist
            </button>
          }
        >
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">Nenhum emulador reproduz estes: estão na Checklist, seção "No aparelho", para executar num celular de verdade com evidência.</p>
            <ul className="space-y-1 text-sm">
              {m.deviceOnly.map((s) => (
                <li key={s.id} className="flex items-center gap-2">
                  <StatusChip tone="neutral">{s.id}</StatusChip>
                  <span className="text-muted-foreground">{s.label}</span>
                </li>
              ))}
            </ul>
          </div>
        </Section>
      </div>
      )}
    </div>
  );
}

function Summary({ m }: { m: ScenarioMatrix }) {
  const total = ORDER.reduce((n, k) => n + m.counts[k], 0);
  return (
    <>
      {/* Phone: one line of chips, the grid stays on screen. */}
      <div className="flex flex-wrap gap-1.5 sm:hidden">
        {ORDER.map((k) => (
          <StatusChip key={k} tone={STATE[k].tone}>
            {m.counts[k]} {STATE[k].label}
          </StatusChip>
        ))}
      </div>
    <div className="hidden gap-2 sm:grid sm:grid-cols-5">
      {ORDER.map((k) => (
        <div key={k} className="rounded-xl border border-border bg-card p-3">
          <div className="text-2xl font-semibold tabular-nums">{m.counts[k]}</div>
          <div className="mt-1">
            <StatusChip tone={STATE[k].tone}>{STATE[k].label}</StatusChip>
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">{total ? Math.round((m.counts[k] / total) * 100) : 0}% das células</div>
        </div>
      ))}
    </div>
    </>
  );
}

function Side({ title, runId, side }: { title: string; runId: string; side?: ScenarioCell["prod"] }) {
  return (
    <figure className="min-w-0 flex-1 space-y-1">
      <figcaption className="flex items-center gap-2 text-xs">
        <span className="font-semibold">{title}</span>
        {side ? (
          <span className={side.status >= 400 || !side.status ? "text-tone-bad" : "text-muted-foreground"}>
            {side.status || "sem resposta"}
          </span>
        ) : (
          <span className="text-muted-foreground">não capturado</span>
        )}
      </figcaption>
      {side?.finalUrl && <div className="truncate font-mono text-[11px] text-muted-foreground" title={side.finalUrl}>{side.finalUrl}</div>}
      {side?.error && <div className="text-xs text-tone-warn">{side.error}</div>}
      {side?.shot && canShots() ? (
        <div className="max-h-[480px] overflow-y-auto rounded-md border border-border bg-muted">
          <img src={scenarioShotUrl(runId, side.shot)} alt={`${title} sob o cenário`} className="w-full" loading="lazy" />
        </div>
      ) : (
        <div className="grid h-32 place-items-center rounded-md border border-dashed border-border text-xs text-muted-foreground">sem imagem</div>
      )}
    </figure>
  );
}

function CellDetail({ runId, page, label, cell, onClose }: { runId: string; page: string; label: string; cell: ScenarioCell; onClose: () => void }) {
  const st = STATE[cell.state];
  const { path, vp } = pageParts(page);
  return (
    <Section
      title={`${path} ${vp ? `(${vp})` : ""} · ${label}`}
      right={
        <span className="flex items-center gap-2">
          <StatusChip tone={st.tone}>{st.label}</StatusChip>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Fechar
          </Button>
        </span>
      }
    >
      <div className="space-y-4">
        {cell.reason && <p className="text-sm text-muted-foreground">{cell.reason}</p>}
        {cell.findings.length > 0 && (
          <ul className="space-y-2">
            {cell.findings.map((f) => (
              <li key={f.id} className="rounded-md border border-border p-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <StatusChip tone={f.inconclusive ? "info" : f.severity === "high" || f.severity === "critical" ? "bad" : "warn"}>
                    {f.inconclusive ? "inconclusivo" : f.severity}
                  </StatusChip>
                  <code className="text-muted-foreground">{f.check}</code>
                </div>
                <p className="mt-1 text-sm">{f.summary}</p>
                {f.details && <pre className="mt-1 overflow-x-auto whitespace-pre-wrap text-xs text-muted-foreground">{f.details}</pre>}
              </li>
            ))}
          </ul>
        )}
        {cell.state === "pass" && <p className="text-sm text-muted-foreground">Os dois lados responderam e foram comparados sob este cenário, sem achado.</p>}
        <div className="flex flex-col gap-4 md:flex-row">
          <Side title="Prod" runId={runId} side={cell.prod} />
          <Side title="Candidata" runId={runId} side={cell.cand} />
        </div>
      </div>
    </Section>
  );
}

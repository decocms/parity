import { useCallback, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@ui/components/dialog.tsx";
import { agoText } from "../lib/accounts.ts";
import { type ScenarioCell, type ScenarioMatrix, type ScenarioRunRef, base, canShots, loadScenarios, scenarioShotUrl } from "../lib/hub.ts";
import { asksAdminToken, hubFetch } from "../lib/session.ts";
import { ORDER, type Verdict, VERDICT, plainReason, verdictOf } from "../lib/scenario-verdict.ts";
import { QaChecklist } from "./hub-qa-checklist.tsx";
import { Empty, Section, Skeleton, StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

/**
 * Cenários: each automated scenario, production and the new site side by side under the same condition, from the
 * newest scenario pass on record (a "Testar agora" here, the go-live's own pass, or a `parity run --scenario`).
 * Four states and no other: igual only when both sides were captured, readable and judged with no finding; a
 * scenario the pass did not ask for is "não rodado", and every hole in between is "não deu para julgar". Nothing
 * unread reads as igual.
 */

const SEVERITY: Record<string, string> = { critical: "crítico", high: "grave", medium: "médio", low: "baixo" };
const FROM: Record<ScenarioRunRef["from"], string> = { reading: "testado no hub", "go-live": "passada antes do go-live", run: "run da migração" };

/** The page frame every screen draws for itself (see hub-tasks). */
const WRAP = "mx-auto w-full max-w-6xl p-3 sm:p-4";

/** `/p/x::mobile` → `/p/x` + `mobile`. */
const pageParts = (key: string) => {
  const i = key.lastIndexOf("::");
  return i < 0 ? { path: key, vp: "" } : { path: key.slice(0, i), vp: key.slice(i + 2) };
};
const when = (ts: string) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : `${d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })} (${agoText(ts)})`;
};

interface Ask {
  id: string;
  kind: string;
  running?: boolean;
  outcome?: string;
  reason?: string;
  scenarios?: string[];
  left?: string[];
}
const loadAsks = async (): Promise<{ asks: Ask[]; canAsk: boolean } | null> => {
  const r = await hubFetch(`${base()}/api/measure-now`).catch(() => null);
  return r?.ok ? r.json() : null;
};

export function ScenariosScreen({ admin = "", pages = [], setAdmin }: { admin?: string; pages?: string[]; setAdmin?: (v: string) => void }) {
  const [m, setM] = useState<ScenarioMatrix | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | undefined>(undefined);
  const [page, setPage] = useState<string | null>(null);
  const [big, setBig] = useState<{ id: string; label: string; cell: ScenarioCell } | null>(null);
  // The tab lives in the URL (`?tab=device`) like every other view state, so a link opens it.
  const [tab, setTabState] = useState<"auto" | "checklist">(() => (["checklist", "device"].includes(new URLSearchParams(location.search).get("tab") ?? "") ? "checklist" : "auto"));
  const setTab = (t: "auto" | "checklist") => {
    const u = new URL(location.href);
    if (t === "checklist") u.searchParams.set("tab", "checklist");
    else u.searchParams.delete("tab");
    history.replaceState(history.state, "", u);
    setTabState(t);
  };
  const [tick, setTick] = useState(0);
  const [rowErr, setRowErr] = useState("");
  const asks = usePoll(loadAsks, tick, 5000);
  const running = asks?.asks.find((a) => a.kind === "scenarios" && a.running);
  const load = useCallback(() => {
    loadScenarios(runId)
      .then((x) => {
        setM(x);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, [runId]);
  // A pass that ends is read at once: the newest result replaces the one on screen.
  useEffect(load, [load, running?.id]);

  if (err) return <div className={WRAP}><Empty>Não foi possível ler os cenários: {err}</Empty></div>;
  if (!m) return <div className={WRAP}><Skeleton className="h-64" /></div>;

  const shown = page && m.pages.includes(page) ? page : (m.pages[0] ?? null);
  const requested = new Set(m.scenarios.map((s) => s.id));
  const canAsk = Boolean(asks?.canAsk && admin);
  // Back to the newest pass: a test asked while an older one is on screen must show its own result.
  const asked = () => {
    setRunId(undefined);
    setTick((t) => t + 1);
  };

  return (
    <div className={`${WRAP} space-y-4`}>
      <header className="flex flex-wrap items-end gap-3">
        <div>
          <h2 className="text-lg font-semibold">Cenários</h2>
          <p className="text-sm text-muted-foreground">
            A mesma página em condições reais (rede lenta, economia de bateria, link aberto dentro do Instagram, visita de retorno), produção e site novo na mesma condição.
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
      ) : (
        <>
          <TestNow m={m} pages={pages} admin={admin} setAdmin={setAdmin} canAsk={canAsk} asks={asks?.asks ?? []} running={running} onAsked={asked} onChecklist={() => setTab("checklist")} />

          {!m.run ? (
            <Section title="Resultado">
              <Empty>Nenhum cenário foi testado nesta migração ainda. Nada aqui conta como ok.</Empty>
            </Section>
          ) : (
            <Section
              title="Resultado"
              right={
                m.runs.length > 1 ? (
                  <select
                    value={m.run.id}
                    onChange={(e) => setRunId(e.target.value)}
                    className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                    aria-label="Qual passada de cenários"
                  >
                    {m.runs.map((r, i) => (
                      <option key={r.id} value={r.id}>
                        {i === 0 ? "a mais nova · " : ""}
                        {when(r.timestamp)} · {FROM[r.from]}
                        {r.unreadable ? " · ilegível" : ""}
                      </option>
                    ))}
                  </select>
                ) : undefined
              }
            >
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground" data-testid="scenario-run">
                  Medido em {when(m.run.timestamp)} · {FROM[m.run.from]}
                  {m.run.by ? ` por ${m.run.by}` : ""} ·{" "}
                  {m.run.commit ? (
                    <>
                      site novo no commit <code>{m.run.commit.slice(0, 8)}</code>
                    </>
                  ) : (
                    "commit do site novo não conhecido"
                  )}
                </p>
                {m.run.unreadable ? (
                  <p className="text-sm text-tone-warn">Esta passada não pôde ser lida ({m.run.unreadable}). Nenhum cenário dela conta como igual.</p>
                ) : m.skippedReason ? (
                  <p className="text-sm text-tone-warn">Os cenários não rodaram nesta passada: {m.skippedReason}</p>
                ) : m.pages.length === 0 ? (
                  <p className="text-sm text-tone-warn">A passada pediu cenários, mas nenhuma página foi capturada.</p>
                ) : null}
                {m.pages.length > 1 && (
                  <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Página">
                    {m.pages.map((p) => {
                      const { path, vp } = pageParts(p);
                      return (
                        <button
                          key={p}
                          type="button"
                          role="tab"
                          aria-selected={p === shown}
                          onClick={() => setPage(p)}
                          className={`rounded-md border px-2 py-1 text-xs ${p === shown ? "border-ring bg-accent" : "border-border text-muted-foreground"}`}
                        >
                          <span className="font-mono">{path}</span> {vp}
                        </button>
                      );
                    })}
                  </div>
                )}
                <Tally m={m} page={shown} />
                {rowErr && <p className="text-xs text-tone-warn">{rowErr}</p>}
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {/* What differs first, then what could not be judged; the registry's order within each. */}
                  {m.automated
                    .map((s) => {
                      const cell = shown ? m.cells[shown]?.[s.id] : undefined;
                      return { s, cell, verdict: verdictOf(requested.has(s.id) && !m.run?.unreadable, cell) };
                    })
                    .sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict))
                    .map(({ s, cell, verdict }) => (
                      <ScenarioRow
                        key={s.id}
                        id={s.id}
                        label={s.label}
                        unchecked={s.unchecked}
                        runId={m.run?.id ?? ""}
                        verdict={verdict}
                        cell={cell}
                        onOpen={cell ? () => setBig({ id: s.id, label: s.label, cell }) : undefined}
                        test={canAsk && !running ? () => ask({ kind: "scenarios", scope: "milestone", scenarios: [s.id] }, admin).then((e) => { setRowErr(e); asked(); }) : undefined}
                      />
                    ))}
                </ul>
              </div>
            </Section>
          )}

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
                  <li key={s.id} className="flex flex-wrap items-center gap-2">
                    <span>{s.label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{s.id}</span>
                  </li>
                ))}
              </ul>
            </div>
          </Section>
        </>
      )}

      <Dialog open={!!big} onOpenChange={(o) => !o && setBig(null)}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-[min(96vw,1400px)]">
          <DialogHeader>
            <DialogTitle>{big?.label}</DialogTitle>
          </DialogHeader>
          {big && m.run && (
            <div className="grid gap-4 md:grid-cols-2">
              <Shot title="Produção" runId={m.run.id} side={big.cell.prod} large />
              <Shot title="Site novo" runId={m.run.id} side={big.cell.cand} large />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** POST a scenario pass; the server takes the URLs from the record and checks every id against the registry. */
async function ask(body: object, admin: string): Promise<string> {
  const r = await hubFetch(`${base()}/api/measure-now`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
    body: JSON.stringify(body),
  }).catch((e: Error) => e);
  return r instanceof Error ? r.message : r.ok ? "" : ((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
}

function TestNow({ m, pages, admin, setAdmin, canAsk, asks, running, onAsked, onChecklist }: { m: ScenarioMatrix; pages: string[]; admin: string; setAdmin?: (v: string) => void; canAsk: boolean; asks: Ask[]; running?: Ask; onAsked: () => void; onChecklist: () => void }) {
  // What no check judges yet starts unticked, as the default ask leaves it out: ticked, it only says the page opened.
  const [picked, setPicked] = useState<Set<string>>(() => new Set(m.automated.filter((s) => !s.unchecked).map((s) => s.id)));
  const [page, setPage] = useState("");
  const [err, setErr] = useState("");
  const last = asks.find((a) => a.kind === "scenarios" && !a.running);
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const go = async (body: object) => {
    setErr(await ask(body, admin));
    onAsked();
  };
  return (
    <Section title="Testar agora" right="cada cenário abre cada página em produção e no site novo">
      <div className="space-y-3 text-sm">
        {canAsk ? (
          <>
            <div className="flex flex-wrap gap-1.5" aria-label="Cenários a testar">
              {m.automated.map((s) => (
                <label key={s.id} className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${picked.has(s.id) ? "border-ring bg-accent" : "border-border text-muted-foreground"}`} title={s.id}>
                  <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} className="size-3" />
                  {s.label}
                  {s.unchecked && <span className="text-muted-foreground">(sem verificação ainda)</span>}
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select value={page} onChange={(e) => setPage(e.target.value)} className="rounded-md border border-border bg-background px-2 py-1" aria-label="Página">
                <option value="">Páginas do marco atual (até 5)</option>
                {pages.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
              {running ? (
                <>
                  <span className="text-tone-info">testando {running.scenarios?.length ?? ""} cenário(s)… leva alguns minutos</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      const r = await hubFetch(`${base()}/api/measure-now/stop`, { method: "POST", headers: admin !== "session" ? { "x-parity-admin": admin } : {} }).catch(() => null);
                      setErr(r?.ok ? "" : "não foi possível parar");
                      onAsked();
                    }}
                  >
                    Parar
                  </Button>
                </>
              ) : (
                <Button size="sm" disabled={!picked.size} onClick={() => go({ kind: "scenarios", scope: page ? "page" : "milestone", page, scenarios: m.automated.map((s) => s.id).filter((id) => picked.has(id)) })}>
                  Testar agora
                </Button>
              )}
            </div>
          </>
        ) : (
          // The token is asked here: the overview shows its field only beside a button to press, so "informe na Visão
          // geral" sent the person to a field that was not there.
          asksAdminToken() && setAdmin ? (
            <label className="flex flex-wrap items-center gap-2 text-muted-foreground">
              Para testar daqui, o token de administrador:
              <input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" aria-label="Token de admin" className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground" />
            </label>
          ) : (
            <p className="text-muted-foreground">Só um administrador do hub pede um teste; o resultado aparece aqui para todos.</p>
          )
        )}
        {err && <p className="text-xs text-tone-warn">{err}</p>}
        {last && last.outcome !== "measured" && (
          <p className="text-xs text-tone-warn" title={last.reason}>
            O último teste não deu resultado ({last.outcome === "stopped" ? "parado" : last.outcome === "inconclusive" ? "nada pôde ser julgado" : "falhou"}){last.reason ? `: ${last.reason}` : ""}
          </p>
        )}
        {last?.left?.length ? <p className="text-xs text-muted-foreground">O passe mede até 5 páginas: ficaram de fora {last.left.join(", ")}.</p> : null}
        <p className="text-xs text-muted-foreground">Produção é aberta ao vivo: a gravação de produção (golden) nunca foi capturada sob um cenário, então não serve para comparar aqui.</p>
        <p className="text-xs text-muted-foreground">
          Nos cenários de app (Instagram, Facebook, WhatsApp), o hub reproduz o navegador do app (user agent) e os parâmetros de rastreio, não o navegador de dentro do app de verdade: esse fica na{" "}
          <button type="button" className="underline" onClick={onChecklist}>
            Checklist, seção "No aparelho"
          </button>
          .
        </p>
      </div>
    </Section>
  );
}

function Tally({ m, page }: { m: ScenarioMatrix; page: string | null }) {
  const requested = new Set(m.scenarios.map((s) => s.id));
  const n: Record<Verdict, number> = { same: 0, different: 0, unjudged: 0, "not-run": 0 };
  for (const s of m.automated) n[verdictOf(requested.has(s.id) && !m.run?.unreadable, page ? m.cells[page]?.[s.id] : undefined)]++;
  return (
    <div className="flex flex-wrap gap-1.5">
      {ORDER.map((k) => (
        <StatusChip key={k} tone={VERDICT[k].tone}>
          {n[k]} {VERDICT[k].label}
        </StatusChip>
      ))}
    </div>
  );
}

function ScenarioRow({ id, label, unchecked, runId, verdict, cell, onOpen, test }: { id: string; label: string; unchecked?: boolean; runId: string; verdict: Verdict; cell?: ScenarioCell; onOpen?: () => void; test?: () => void }) {
  const v = VERDICT[verdict];
  const live = (cell?.findings ?? []).filter((f) => !f.inconclusive);
  const why = verdict === "unjudged" ? (cell?.reason ?? cell?.findings[0]?.summary) : undefined;
  return (
    <li className={`grid gap-3 p-3 ${verdict === "not-run" && !cell ? "" : "lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]"}`} data-testid={`scenario-${id}`}>
      <div className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone={verdict === "different" && !live.some((f) => f.severity === "high" || f.severity === "critical") ? "warn" : v.tone}>{v.label}</StatusChip>
          <span className="font-medium">{label}</span>
        </div>
        <div className="font-mono text-[11px] text-muted-foreground">{id}</div>
        {verdict === "same" && <p className="text-xs text-muted-foreground">Os dois lados abriram e foram comparados nesta condição, sem diferença.</p>}
        {verdict === "not-run" && (
          <p className="text-xs text-muted-foreground">
            {unchecked ? "Ainda não há verificação para este cenário, por isso o teste completo não o inclui. Testado sozinho, só mostra se a página abre." : "Esta passada não testou este cenário. Não conta como igual."}
          </p>
        )}
        {why && (
          <p className="text-xs text-tone-warn" title={why}>
            {plainReason(why)}
          </p>
        )}
        {live.length > 0 && (
          <ul className="space-y-1">
            {live.map((f) => (
              <li key={f.id} className="text-xs" title={f.check}>
                <span className="font-medium">{SEVERITY[f.severity] ?? f.severity}:</span> {f.summary}
              </li>
            ))}
          </ul>
        )}
        {test && (
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={test}>
            Testar só este
          </Button>
        )}
      </div>
      {cell && (cell.prod || cell.cand) ? (
        <button type="button" onClick={onOpen} className="grid grid-cols-2 gap-2 text-left" title="Abrir grande">
          <Shot title="Produção" runId={runId} side={cell.prod} />
          <Shot title="Site novo" runId={runId} side={cell.cand} />
        </button>
      ) : verdict === "not-run" ? null : (
        <div className="grid grid-cols-2 gap-2">
          <Shot title="Produção" runId={runId} />
          <Shot title="Site novo" runId={runId} />
        </div>
      )}
    </li>
  );
}

function Shot({ title, runId, side, large }: { title: string; runId: string; side?: ScenarioCell["prod"]; large?: boolean }) {
  return (
    <figure className="min-w-0 space-y-1">
      <figcaption className="flex items-center gap-2 text-xs">
        <span className="font-semibold">{title}</span>
        {side ? (
          <span className={side.status >= 400 || !side.status ? "text-tone-bad" : "text-muted-foreground"}>{side.status || "sem resposta"}</span>
        ) : (
          <span className="text-muted-foreground">não capturado</span>
        )}
      </figcaption>
      {large && side?.finalUrl && (
        <div className="truncate font-mono text-[11px] text-muted-foreground" title={side.finalUrl}>
          {side.finalUrl}
        </div>
      )}
      {side?.shot && canShots() ? (
        <div className={`${large ? "max-h-[75vh]" : "h-40"} overflow-hidden rounded-md border border-border bg-muted ${large ? "overflow-y-auto" : ""}`}>
          <img src={scenarioShotUrl(runId, side.shot)} alt={`${title} neste cenário`} className="w-full" loading="lazy" />
        </div>
      ) : (
        <div className={`grid ${large ? "h-64" : "h-40"} place-items-center rounded-md border border-dashed border-border text-xs text-muted-foreground`}>sem imagem</div>
      )}
    </figure>
  );
}

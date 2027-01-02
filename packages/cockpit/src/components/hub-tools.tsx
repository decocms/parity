import type { ReactNode } from "react";
import { type ToolSample, type ToolsReport, loadTools } from "../lib/hub.ts";
import { PERSONAS } from "../lib/personas.ts";
import { S } from "../lib/strings.ts";
import { withParam } from "../lib/url-state.ts";
import { ReadFailed, Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

/**
 * What the agents ran, left and did by hand (`GET /api/tools`): a plain block beside the time. It shows usage, it
 * does not grade it: a command not called is not a fault, and nothing here says "more". Each line opens on the calls
 * behind it (who, on which component, when, the first lines of the command) and links to that moment of the session:
 * a count nobody can open is a claim, and the owner asked whether it was true.
 *
 * Its words live here and not in `strings.ts`: the MCP App never draws this panel, and its bundle has no room.
 */
const WORK: Record<string, string> = {
  "read-production": "scripts lendo a produção (HTML, CSS, JS, imagens)",
  measure: "scripts de medição (caixas, estilos, tamanhos de imagem)",
  "measure-script": "scripts próprios cujo código não foi lido",
  "fetch-store": "curl/wget na produção",
};
const SOURCE: Record<string, string> = {
  "shell:parity": "comandos do parity",
  "shell:parity-help": "lendo a ajuda do parity (--help)",
  "shell:read-code": "lendo código",
  "shell:write-code": "escrevendo o código do alvo",
  "shell:git-gh": "git e gh",
  "shell:build-test": "build e testes",
  "shell:other": "outros comandos de shell",
  "tool:Read": "lendo arquivos (Read)",
  // Written out, not derived from WORK: a call at module level keeps this file in the MCP App's bundle.
  "shell:read-production": "scripts lendo a produção (HTML, CSS, JS, imagens)",
  "shell:measure": "scripts de medição (caixas, estilos, tamanhos de imagem)",
  "shell:measure-script": "scripts próprios cujo código não foi lido",
  "shell:fetch-store": "curl/wget na produção",
};
const WHY: Record<string, string> = {
  refused: "recusado",
  failed: "falhou",
  "failed-before": "falhou antes",
  "capability-off": "capacidade desligada",
  "not-needed": "não precisou",
  "did-not-know-how": "não soube usar",
  "too-slow": "lento demais",
  "output-unusable": "saída inútil",
  "wrong-tool": "ferramenta errada",
  "said-no-reason": "disse sem motivo",
  "not-said": "não disse",
};
const n = (x: number) => x.toLocaleString("pt-BR");
const pct = (x: number) => `${Math.round(x * 100)}%`;
const entries = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]);
const tasks = (k: number) => `${n(k)} tarefa${k === 1 ? "" : "s"}`;
const who = (role: string) => PERSONAS[role]?.name ?? role;
const when = (iso: string) => {
  const d = new Date(iso);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString("pt-BR", today ? { hour: "2-digit", minute: "2-digit" } : { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
};
const avg = (x: number | null, digits = 1) => (x === null ? "–" : x.toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits }));
/** That call in Sessões: the agent's conversation, open on the call. */
const sessionHref = (s: ToolSample) => {
  let href = withParam(location.href, "v", "sessions");
  href = withParam(href, "session", s.task);
  return withParam(href, "call", s.call ?? null);
};

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-sm">{children}</div>
    </div>
  );
}

/** One line of the panel; with samples, it opens on them. `of`: how many calls the line counts. */
function Opens({ children, samples, of, order = "recentes" }: { children: ReactNode; samples?: ToolSample[]; of: number; order?: "recentes" | "maiores" }) {
  if (!samples?.length) return <li>{children}</li>;
  return (
    <li>
      <details className="group">
        <summary className="cursor-pointer list-none marker:hidden [&::-webkit-details-marker]:hidden">
          <span className="mr-1 inline-block text-muted-foreground transition-transform group-open:rotate-90" aria-hidden>▸</span>
          {children}
        </summary>
        <div className="mb-2 ml-4 mt-1 space-y-2" data-testid="tool-samples">
          <p className="text-muted-foreground">{samples.length < of ? `As ${samples.length} ${order === "maiores" ? "de maior saída" : "mais recentes"} de ${n(of)} chamadas:` : `${samples.length === 1 ? "A chamada" : `As ${samples.length} chamadas`}:`}</p>
          {samples.map((s) => (
            <div key={`${s.task}-${s.call ?? s.at}`} className="rounded-md border border-border p-2">
              <div className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
                <span className="text-foreground">{who(s.agent)}</span>
                {s.subject && <span>· {s.subject}</span>}
                <span>· {when(s.at)}</span>
                {s.failed && <span className="text-tone-bad">· falhou</span>}
                <a className="ml-auto underline hover:text-foreground" href={sessionHref(s)} target="_blank" rel="noopener noreferrer">ver na sessão</a>
              </div>
              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">{s.text}</pre>
            </div>
          ))}
        </div>
      </details>
    </li>
  );
}

export function ToolsBody({ t }: { t: ToolsReport | null | undefined }) {
  if (t === null) return <ReadFailed />;
  if (!t) return <p className="text-sm text-muted-foreground">Lendo as ferramentas…</p>;
  if (t.noData) return <p className="text-sm text-muted-foreground">Sem dados de ferramentas: {t.reason}.</p>;
  const used = t.commands.filter((c) => c.calls > 0).slice(0, 8);
  const left = t.skipped.filter((s) => s.expected > s.used).slice(0, 5);
  // Only what enough runs back: under the floor, "never called" says nothing about a command.
  const never = t.neverSeen.filter((x) => x.verdict === "never-seen");
  const c = t.candidates;
  const candidates = c.joins.length + c.failing.length + c.scriptAfter.length + c.largeOutput.length;
  const work = t.work ?? [];
  return (
    <div className="space-y-4" data-testid="tools">
      {t.dispatches.read < t.dispatches.total && <p className="text-xs text-tone-warn">{tasks(t.dispatches.total - t.dispatches.read)} sem registro legível: os números abaixo são um mínimo.</p>}
      <Line label="Comandos do parity">
        {used.length ? (
          <ul className="space-y-0.5 text-xs">
            {used.map((x) => {
              const refused = Object.values(x.refused).reduce((a, b) => a + b, 0);
              return (
                <Opens key={x.command} samples={x.samples} of={x.calls}>
                  <span className="font-mono">{x.command}</span> <b className="tabular-nums">{n(x.calls)}</b>
                  <span className="text-muted-foreground"> · {entries(x.byRole).map(([r, v]) => `${who(r)} ${v}`).join(", ")}{x.differs ? ` · ${x.differs} acharam diferença` : ""}{x.inconclusive ? ` · ${x.inconclusive} sem poder julgar` : ""}{x.failed ? ` · ${x.failed} falharam` : ""}{refused ? ` · ${refused} recusados` : ""}{x.hub.steps ? ` · hub ${x.hub.steps}` : ""}</span>
                </Opens>
              );
            })}
          </ul>
        ) : (
          <span className="text-muted-foreground">Nenhum agente chamou um comando do parity.</span>
        )}
      </Line>
      {work.length > 0 && (
        <Line label="Feito à mão, sem um comando do parity">
          <ul className="space-y-0.5 text-xs">
            {work.map((w) => (
              <Opens key={w.purpose} samples={w.samples} of={w.calls}>
                {WORK[w.purpose] ?? w.purpose} <b className="tabular-nums">{n(w.calls)}</b>
                <span className="text-muted-foreground"> em {tasks(w.dispatches)} · {entries(w.byRole).map(([r, v]) => `${who(r)} ${v}`).join(", ")}{w.purpose === "fetch-store" ? " · o `parity html` lê isto" : ""}</span>
              </Opens>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted-foreground">Escrever um arquivo do alvo pelo shell (<span className="font-mono">cat &gt; src/…</span>) não conta aqui: é o agente escrevendo o código.</p>
        </Line>
      )}
      <Line label={`Texto lido pelos agentes: ${n(t.output.totalChars)} caracteres`}>
        <ul className="space-y-0.5 text-xs">
          {t.output.bySource.slice(0, 6).map((s) => (
            <Opens key={s.source} samples={s.samples} of={s.calls ?? s.samples?.length ?? 0} order="maiores">
              <span className="tabular-nums">{pct(s.share)}</span> {SOURCE[s.source] ?? s.source.replace(/^tool:/, "")}
            </Opens>
          ))}
        </ul>
      </Line>
      {t.pilot && (
        <Line label="Ferramentas próprias × shell, média por tarefa">
          <ul className="space-y-0.5 text-xs" data-testid="tools-pilot">
            {t.pilot.map((p) => (
              <li key={`${p.role}-${p.tools}`}>
                {who(p.role)}, {p.tools === "mcp" ? "com ferramentas" : "pelo shell"}: {tasks(p.dispatches)}
                <span className="text-muted-foreground"> · {avg(p.calls)} chamadas · {avg(p.refused)} recusas · {avg(p.minutes)} min · {p.costUsd === null ? "custo não medido" : `US$ ${avg(p.costUsd, 2)}`}{p.enough ? "" : " · dados insuficientes para comparar"}</span>
              </li>
            ))}
          </ul>
        </Line>
      )}
      {left.length > 0 && (
        <Line label="Indicados e não usados">
          <ul className="space-y-0.5 text-xs">
            {left.map((s) => (
              <li key={s.command}><span className="font-mono">{s.command}</span> em {s.expected - s.used} de {tasks(s.expected)}<span className="text-muted-foreground"> · {entries(s.notUsed).map(([w, v]) => `${WHY[w] ?? w} ${v}`).join(", ")}</span></li>
            ))}
          </ul>
        </Line>
      )}
      {never.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {never.length} comando(s) nunca chamados em {tasks(never[0]?.over.dispatches ?? 0)} e {never[0]?.over.migrations} migrações. Chamadas de pessoas não são registradas.
        </p>
      )}
      {t.late.foundLate.length > 0 && <p className="text-xs">Achados tarde: {t.late.foundLate.map((f) => `${f.command} em ${f.cards} card(s)`).join(", ")}.</p>}
      {candidates > 0 && <p className="text-xs text-muted-foreground">{candidates} candidato(s) para uma pessoa decidir: veja `parity tools`.</p>}
    </div>
  );
}

export function ToolsPanel({ refresh }: { refresh?: unknown } = {}) {
  const t = usePoll(loadTools, refresh, 60000);
  return (
    <Section title={S.section.tools} right={t && !t.noData ? `${n(t.shell.calls)} chamadas de shell · ${tasks(t.dispatches.read)}` : undefined}>
      <ToolsBody t={t} />
    </Section>
  );
}

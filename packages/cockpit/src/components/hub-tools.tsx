import type { ReactNode } from "react";
import { type ToolsReport, loadTools } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { ReadFailed, Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

/**
 * What the agents ran, left and did by hand (`GET /api/tools`): a plain block beside the time, names and counts
 * only. It shows usage, it does not grade it: a command not called is not a fault, and nothing here says "more".
 */
const HAND: Record<string, string> = {
  "browser-script": "script de navegador próprio",
  "own-parser": "parser próprio (python/node inline)",
  "script-file": "script em arquivo",
  fetch: "curl/wget na loja",
  gh: "gh",
  git: "git",
  grep: "grep",
};
const SOURCE: Record<string, string> = {
  "shell:parity": "comandos do parity",
  "shell:read-code": "lendo código",
  "shell:git-gh": "git e gh",
  "shell:fetch-store": "páginas da loja",
  "shell:measure-script": "scripts de medição próprios",
  "shell:build-test": "build e testes",
  "shell:other": "outros comandos de shell",
  "tool:Read": "Read",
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

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-sm">{children}</div>
    </div>
  );
}

export function ToolsBody({ t }: { t: ToolsReport | null | undefined }) {
  if (t === null) return <ReadFailed />;
  if (!t) return <p className="text-sm text-muted-foreground">Lendo as ferramentas…</p>;
  if (t.noData) return <p className="text-sm text-muted-foreground">Sem dados de ferramentas: {t.reason}.</p>;
  const used = t.commands.filter((c) => c.calls > 0).slice(0, 8);
  const left = t.skipped.filter((s) => s.expected > s.used).slice(0, 5);
  const never = t.neverSeen;
  const enough = never.filter((x) => x.verdict === "never-seen").length;
  const c = t.candidates;
  const candidates = c.joins.length + c.failing.length + c.scriptAfter.length + c.largeOutput.length;
  return (
    <div className="space-y-4" data-testid="tools">
      {t.dispatches.read < t.dispatches.total && <p className="text-xs text-tone-warn">{t.dispatches.total - t.dispatches.read} despacho(s) sem registro legível: os números abaixo são um mínimo.</p>}
      <Line label="Comandos do parity">
        {used.length ? (
          <ul className="space-y-0.5 text-xs">
            {used.map((x) => {
              const refused = Object.values(x.refused).reduce((a, b) => a + b, 0);
              return (
                <li key={x.command}>
                  <span className="font-mono">{x.command}</span> <b className="tabular-nums">{n(x.calls)}</b>
                  <span className="text-muted-foreground"> · {entries(x.byRole).map(([r, v]) => `${r} ${v}`).join(", ")}{x.failed ? ` · ${x.failed} falharam` : ""}{refused ? ` · ${refused} recusados` : ""}{x.hub.steps ? ` · hub ${x.hub.steps}` : ""}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <span className="text-muted-foreground">Nenhum agente chamou um comando do parity.</span>
        )}
      </Line>
      {t.hand.length > 0 && (
        <Line label="Feito à mão">
          <ul className="space-y-0.5 text-xs">
            {t.hand.map((h) => (
              <li key={h.kind}>{HAND[h.kind] ?? h.kind} <b className="tabular-nums">{n(h.calls)}</b><span className="text-muted-foreground"> em {h.dispatches} despacho(s){h.answeredBy ? ` · o \`parity ${h.answeredBy}\` responde isto` : ""}</span></li>
            ))}
          </ul>
        </Line>
      )}
      <Line label={`Texto lido pelos agentes: ${n(t.output.totalChars)} caracteres`}>
        <ul className="space-y-0.5 text-xs">
          {t.output.bySource.slice(0, 6).map((s) => (
            <li key={s.source} className="tabular-nums">{pct(s.share)} {SOURCE[s.source] ?? s.source.replace(/^tool:/, "")}</li>
          ))}
        </ul>
      </Line>
      {left.length > 0 && (
        <Line label="Indicados e não usados">
          <ul className="space-y-0.5 text-xs">
            {left.map((s) => (
              <li key={s.command}><span className="font-mono">{s.command}</span> {s.expected - s.used} de {s.expected}<span className="text-muted-foreground"> · {entries(s.notUsed).map(([w, v]) => `${WHY[w] ?? w} ${v}`).join(", ")}</span></li>
            ))}
          </ul>
        </Line>
      )}
      {never.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {never.length} comando(s) nunca chamados em {never[0]?.over.dispatches} despacho(s) e {never[0]?.over.migrations} migração(ões){enough ? "" : ": poucas execuções para concluir"}. Chamadas de pessoas não são registradas.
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
    <Section title={S.section.tools} right={t && !t.noData ? `${n(t.shell.calls)} chamadas de shell · ${t.dispatches.read} despachos` : undefined}>
      <ToolsBody t={t} />
    </Section>
  );
}

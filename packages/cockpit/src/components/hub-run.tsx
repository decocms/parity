/**
 * Execução (#965 e): o laço da migração inteira, rodando no processo do hub, com iniciar e pausar. Regras que a
 * tela mantém:
 * - o estado vem do registro (eventos e lease do laço), nunca de um palpite: depois de reiniciar o hub, ele
 *   aparece pausado e continua de onde parou quando alguém inicia de novo;
 * - o servidor diz por que não pode iniciar (contrato, outro laço, uma sessão do plugin conduzindo) e a tela
 *   repete a razão dele;
 * - com login, só administradores iniciam e pausam; sem login, quem tem o token de admin (#907).
 */
import { useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type RunRead, inHost, loadRun, runAction } from "../lib/hub.ts";
import { adminSeed, signedIn } from "../lib/session.ts";
import type { Tone } from "../lib/strings.ts";
import { ReadFailed, Section, Skeleton, StatusChip } from "./hub-parts.tsx";
import { ClientNote } from "./hub-waiting.tsx";

const LABEL: Record<RunRead["state"], [string, Tone]> = {
  idle: ["não iniciada", "neutral"],
  running: ["rodando", "ok"],
  limit: ["esperando o limite de uso", "warn"],
  waiting: ["esperando uma pessoa", "warn"],
  paused: ["pausada", "warn"],
  done: ["concluída", "ok"],
  failed: ["falhou", "bad"],
};

export function RunSection() {
  const [v, setV] = useState<RunRead | null | undefined>(undefined);
  const [admin, setAdmin] = useState(() => adminSeed());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const reload = () => void loadRun().then(setV);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is stable
  useEffect(() => {
    if (inHost()) return;
    reload();
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, []);
  if (inHost()) return null;
  if (v === null) return <Section title="Execução"><ReadFailed /></Section>;
  if (!v) return <Section title="Execução"><Skeleton className="h-16" /></Section>;

  const [label, tone] = LABEL[v.state];
  const live = v.state === "running" || v.state === "limit";
  async function act(action: "start" | "pause") {
    setBusy(true);
    const r = await runAction(action, admin);
    setBusy(false);
    setMsg(r.error ?? null);
    reload();
  }
  return (
    <Section title="Execução" id="run-loop" right={<StatusChip tone={tone}>{label}</StatusChip>}>
      <p className="text-sm" data-testid="run-state">
        {v.state === "limit" && v.until ? <>Volta sozinha às <b>{new Date(v.until).toLocaleString()}</b>. </> : null}
        {v.reason}
        {v.since ? <span className="text-xs text-muted-foreground"> · desde {new Date(v.since).toLocaleString()}</span> : null}
      </p>
      {v.questions.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-sm">
          {v.questions.map((q) => <li key={q.id}><span className="font-mono text-xs">{q.id}</span> {q.question}<ClientNote q={q} /></li>)}
        </ul>
      )}
      {v.plugin && <p className="mt-2 text-sm text-tone-warn">{v.plugin}.</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {!signedIn() && <input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" placeholder="Token de admin" aria-label="Token de admin" className="rounded-md border border-border bg-background px-2 py-1.5 text-sm" />}
        {live ? (
          <Button variant="outline" size="sm" disabled={busy || !v.inHub || !admin} onClick={() => void act("pause")}>{busy ? "Pausando…" : "Pausar"}</Button>
        ) : (
          <Button variant="brand" size="sm" disabled={busy || !!v.refusal || v.state === "done" || !admin} onClick={() => void act("start")}>{busy ? "Iniciando…" : v.state === "idle" ? "Iniciar" : "Continuar"}</Button>
        )}
        {live && !v.inHub && <p className="text-xs text-muted-foreground">Roda fora deste hub ({v.by}): pause lá.</p>}
        {!live && v.refusal && v.state !== "done" && <p className="text-xs text-muted-foreground">Não inicia: {v.refusal}.</p>}
      </div>
      {msg && <p role="alert" className="mt-2 text-xs text-tone-bad">{msg}</p>}
    </Section>
  );
}

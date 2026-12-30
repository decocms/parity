/**
 * Contrato da execução (#966 a): o que a migração vai rodar (escopo, orçamento, autonomia) e o que ainda
 * precisa do dono, num lugar só, e a única confirmação que o grava. Regras que a tela mantém:
 * - confirma o que está na tela: o servidor recusa se o contrato mudou desde a leitura (`revision`);
 * - item em aberto deixa o botão desligado, e o servidor também recusa: um contrato com buraco não é "tudo padrão";
 * - sem contrato confirmado a execução não anda sozinha, e a tela diz isso;
 * - com login, só quem é dono ou administrador da organização confirma; sem login, o token de admin.
 */
import { useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type ContractItem, type ContractRead, confirmContract, inHost, loadContract } from "../lib/hub.ts";
import { adminSeed, signedIn } from "../lib/session.ts";
import { ReadFailed, Section, Skeleton, StatusChip } from "./hub-parts.tsx";

const GROUP: Record<ContractItem["group"], string> = { source: "Origem e destino", scope: "Escopo", budget: "Orçamento", autonomy: "Autonomia" };
const FROM: Record<ContractItem["from"], string> = { state: "registrado", qa: "do perfil de QA", intake: "do formulário", default: "padrão", unset: "não definido" };

function show(v: unknown): string {
  if (v === null || v === undefined) return "padrão da execução";
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.length ? v.join(", ") : "nenhum";
  return JSON.stringify(v);
}

export function ContractSection() {
  const [v, setV] = useState<ContractRead | null | undefined>(undefined);
  const [admin, setAdmin] = useState(() => adminSeed());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const reload = () => void loadContract().then(setV);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is stable
  useEffect(() => {
    if (!inHost()) reload();
  }, []);
  // Num host MCP não há rota para ele nem token de admin: a tela fica no navegador.
  if (inHost()) return null;
  if (v === null) return <Section title="Contrato da execução"><ReadFailed /></Section>;
  if (!v) return <Section title="Contrato da execução"><Skeleton className="h-24" /></Section>;

  const confirmed = v.state === "confirmed";
  async function confirm() {
    if (!v) return;
    setBusy(true);
    const r = await confirmContract(admin, v.revision);
    setBusy(false);
    if ("error" in r) {
      setMsg(r.error);
      return reload(); // a razão está no servidor; o que vale agora é o que ele lê
    }
    setMsg(null);
    setV(r);
  }
  return (
    <Section title="Contrato da execução" id="run-contract" right={<StatusChip tone={confirmed ? "ok" : "warn"}>{confirmed ? "confirmado" : "não confirmado"}</StatusChip>}>
      {confirmed ? (
        <p className="text-sm" data-testid="contract-confirmed">
          Confirmado {v.confirmedBy ? `por ${v.confirmedBy.who}` : ""} em {new Date(v.confirmedAt as string).toLocaleString()} · modo <b>{v.mode === "autonomous" ? "autônomo" : "supervisionado"}</b>.
        </p>
      ) : (
        <p className="text-sm text-tone-warn">Sem contrato confirmado a execução não anda sozinha. Confirmar grava o que está abaixo, uma vez, como decisão do dono.</p>
      )}
      {v.intake.state !== "valid" && (
        <p role="alert" className="mt-2 text-sm text-tone-bad">
          {v.intake.state === "absent" ? "Não há intake.json: o contrato sai do formulário da migração." : `intake.json inválido: ${(v.intake.errors ?? []).join("; ")}`}
        </p>
      )}
      <div className="mt-3 space-y-3">
        {(Object.keys(GROUP) as ContractItem["group"][]).map((g) => (
          <div key={g}>
            <div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{GROUP[g]}</div>
            <dl className="grid grid-cols-[minmax(8rem,auto)_1fr] gap-x-3 gap-y-1 text-sm">
              {v.items.filter((i) => i.group === g).map((i) => (
                <div key={i.item} className="contents">
                  <dt className="font-mono text-xs text-muted-foreground">{i.item}</dt>
                  <dd className="min-w-0 break-words">{show(i.value)} <span className="text-xs text-muted-foreground">· {FROM[i.from]}</span></dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
        {v.open.length > 0 && (
          <p role="alert" className="text-sm text-tone-bad" data-testid="contract-open">
            Ainda precisa do dono: <b>{v.open.join(", ")}</b>. Responda no formulário da migração antes de confirmar.
          </p>
        )}
        {!confirmed && (v.canConfirm ? (
          <div className="flex flex-wrap items-center gap-2">
            {!signedIn() && <input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" placeholder="Token de admin" aria-label="Token de admin" className="rounded-md border border-border bg-background px-2 py-1.5 text-sm" />}
            <Button variant="brand" size="sm" disabled={busy || v.open.length > 0 || !admin} onClick={() => void confirm()}>{busy ? "Confirmando…" : "Confirmar contrato"}</Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Somente leitura: {signedIn() ? "só donos e administradores da organização confirmam." : "o contrato é confirmado no hub da máquina da migração, aberto com --admin-token."}</p>
        ))}
        {msg && <p role="alert" className="text-xs text-tone-bad">{msg}</p>}
      </div>
    </Section>
  );
}

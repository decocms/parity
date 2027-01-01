/**
 * "Uso de LLM" for a person: what this migration used, what was paid apart, who used the most, and how the Claude
 * subscription stands, before any file name or price variable (lib/usage-words.ts). The technical screen is kept whole,
 * under a closed disclosure. Web only.
 */
import { useEffect, useState } from "react";
import type { AccountsView, AgentsReport, UsageSummary } from "../lib/hub.ts";
import { base, loadAccounts } from "../lib/hub.ts";
import { hubFetch, signedIn } from "../lib/session.ts";
import { type RoleCost, accountLines, orgAccountLines, usageLead } from "../lib/usage-words.ts";
import { agentName } from "./agent-avatar.tsx";
import { CeilingNow } from "./hub-ceiling.tsx";
import { UsageScreen } from "./hub-dashboard.tsx";
import { ToolsPanel } from "./hub-tools.tsx";
import { Section, Skeleton } from "./hub-parts.tsx";

async function loadRoleCost(): Promise<RoleCost | null> {
  try {
    const r = await hubFetch(`${base()}/api/cost?by=role`);
    return r.ok ? ((await r.json()) as RoleCost) : null;
  } catch {
    return null;
  }
}

/** Asked at the hub's root: the organization's credentials are not under a migration's address, where `loadAccounts` asks. */
async function loadOrgAccounts(): Promise<AccountsView | null> {
  const r = await hubFetch("/api/org-accounts").catch(() => null);
  return r?.ok ? r.json().catch(() => null) : null;
}

export function UsageHome({
  usage,
  agents,
  admin,
}: { usage: UsageSummary | null; agents?: AgentsReport | null; admin: string }) {
  const [cost, setCost] = useState<RoleCost | null | undefined>(undefined);
  const [accounts, setAccounts] = useState<AccountsView | null | undefined>(undefined);
  // Read again with the usage the screen is given: that is this screen's beat.
  useEffect(() => {
    void loadRoleCost().then(setCost);
    void (signedIn() ? loadOrgAccounts() : loadAccounts()).then((a) => setAccounts(a ?? null));
  }, [usage]);
  const lead = cost ? usageLead(cost, agentName) : null;
  const org = signedIn();
  const lines = org
    ? orgAccountLines(accounts ?? null)
    : accounts?.configured
      ? accountLines(accounts.accounts)
      : [];
  return (
    <div className="w-full space-y-4 p-3 sm:p-4 xl:p-6">
      <Section title="Uso de LLM desta migração">
        <div className="space-y-4 p-4 text-sm" data-testid="usage-lead">
          {cost === undefined ? (
            <Skeleton className="h-24" />
          ) : !lead ? (
            <p className="text-muted-foreground">
              {cost === null
                ? "Não foi possível ler o custo desta migração."
                : "Nenhuma chamada de modelo registrada ainda nesta migração."}
            </p>
          ) : (
            <>
              <p className="text-base font-semibold">{lead.total}</p>
              <ul className="list-disc space-y-1 pl-5">
                {lead.parts.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
              {lead.top.length > 0 && (
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Quem mais usou
                  </h4>
                  <ol className="list-decimal space-y-1 pl-5">
                    {lead.top.map((t) => (
                      <li key={t}>{t}</li>
                    ))}
                  </ol>
                </div>
              )}
            </>
          )}
          <div>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {org ? "A credencial do Claude" : "A assinatura do Claude"}
            </h4>
            {accounts === undefined ? null : lines.length ? (
              <>
                <ul className="space-y-1">
                  {lines.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
                {lines.length > (org ? 1 : 0) && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    É o uso da conta inteira, com tudo o que rodou nela, não só desta migração.
                  </p>
                )}
              </>
            ) : (
              <p className="text-muted-foreground">
                {accounts === null
                  ? "Este hub não mostra as contas do Claude para você: só quem opera o hub as vê."
                  : "O hub não tem conta do Claude registrada: os agentes usaram o login desta máquina, que ele não lê."}
              </p>
            )}
          </div>
        </div>
      </Section>
      <CeilingNow admin={admin} />
      <details className="rounded-xl border border-border bg-card">
        <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
          Detalhes técnicos: arquivos, tabela de preços, por função e por rodada
        </summary>
        <UsageScreen usage={usage} agents={agents} tools={<ToolsPanel />} />
      </details>
    </div>
  );
}

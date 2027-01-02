import { describe, expect, it } from "vitest";
import type { AccountView, AccountsView } from "../../../cockpit/src/lib/hub.ts";
import {
  type RoleCost,
  accountLines,
  orgAccountLines,
  usageLead,
  weekWorth,
} from "../../../cockpit/src/lib/usage-words.ts";
import type { CostPart } from "../../src/timeline/cost.ts";

const part = (
  model: Partial<CostPart["model"]>,
  machine: Partial<CostPart["machine"]> = {},
): CostPart => {
  const m = {
    calls: 0,
    tokens: 0,
    measuredUsd: null,
    estimatedUsd: null,
    unpriced: 0,
    floor: false,
    ...model,
  };
  const mc = {
    seconds: 0,
    open: 0,
    usd: null,
    price: "not recorded" as const,
    byKind: {},
    ...machine,
  };
  const known = (m.measuredUsd ?? 0) + (m.estimatedUsd ?? 0) + (mc.usd ?? 0);
  return {
    model: m,
    machine: mc,
    totalUsd: mc.price === "not recorded" || m.unpriced ? null : known,
    knownUsd: known,
  };
};
const name = (k: string) => (k === "scout" ? "Bia Batedora" : k);

describe("what this migration used, first", () => {
  // The numbers of a real run's first half hour: 42 calls of parity's own functions through a provider that reports
  // its cost, and one agent on a Claude account, priced from the table.
  const real: RoleCost = {
    noData: false,
    total: part({ calls: 43, tokens: 517395, measuredUsd: 1.440072, estimatedUsd: 0.1186583 }),
    rows: [
      {
        key: "(parity's own LLM calls)",
        ...part({ calls: 42, tokens: 404796, measuredUsd: 1.440072 }),
      },
      { key: "scout", ...part({ calls: 1, tokens: 112599, estimatedUsd: 0.1186583 }) },
    ],
  };

  it("leads with the overview's total, a floor when machine time is unknown", () => {
    const l = usageLead(real, name);
    expect(l?.total).toBe(
      'Pelo menos US$ 1.56 nesta migração — o mesmo número de "Custo e tempo", na Visão geral.',
    );
  });

  it("says what was billed apart and what is list price, never as one fact", () => {
    const parts = usageLead(real, name)?.parts ?? [];
    expect(parts).toHaveLength(3);
    expect(parts[0]).toMatch(/^US\$ 1\.44 pagos à parte, por chave de API/);
    expect(parts[1]).toMatch(/^US\$ 0\.12 é preço de tabela .*Numa assinatura isso não é cobrado/);
    expect(parts[2]).toMatch(/tempo de máquina não entrou/);
  });

  it("a run all on a subscription says nothing was paid by key (false-positive guard)", () => {
    const sub: RoleCost = {
      noData: false,
      total: part(
        { calls: 1, tokens: 1000, estimatedUsd: 0.5 },
        { price: "no machine time", usd: 0 },
      ),
      rows: [{ key: "porter", ...part({ calls: 1, tokens: 1000, estimatedUsd: 0.5 }) }],
    };
    const l = usageLead(sub, name);
    expect(l?.parts.join(" ")).not.toMatch(/por chave de API: o provedor/);
    expect(l?.total).toMatch(/^US\$ 0\.50/);
  });

  it("names who used the most, with the kind of dollar each is", () => {
    expect(usageLead(real, name)?.top).toEqual([
      "As funções de LLM do próprio parity (detecção de componentes, seletores…): US$ 1.44 pagos por chave, 42 chamadas, 405 mil tokens.",
      "Bia Batedora (scout): US$ 0.12 preço de tabela, 1 chamada, 113 mil tokens.",
    ]);
  });

  it("nothing recorded is said, not drawn as zero", () => {
    expect(usageLead({ noData: true, reason: "none" }, name)).toBeNull();
  });
});

describe("the subscription, as the hub reads it", () => {
  const acct = (o: Partial<AccountView>): AccountView =>
    ({
      label: "conta-a",
      parked: false,
      source: "login",
      live: null,
      usage: {
        estimated: true,
        used5h: 0,
        usedWeek: 0,
        allowance: null,
        pct5h: null,
        pctWeek: null,
        etaMs: null,
        basis: "no-allowance",
      },
      ...o,
    }) as AccountView;
  const NOW = Date.parse("2027-01-01T03:00:00.000Z");

  it("Anthropic's own reading, with its age; else the hub's estimate, said to be one", () => {
    const live = acct({
      live: {
        at: "2027-01-01T02:57:00.000Z",
        fresh: true,
        invalid: false,
        status: null,
        claim: null,
        h5: { pct: 0.34, resetAt: null, status: null },
        d7: { pct: 0.12, resetAt: null, status: null },
      },
    });
    const est = acct({
      label: "conta-b",
      usage: {
        estimated: true,
        used5h: 1,
        usedWeek: 1,
        allowance: { fiveHour: 1, week: 1 },
        pct5h: 0.4,
        pctWeek: 0.1,
        etaMs: null,
        basis: "recent-rate",
      },
    });
    expect(
      accountLines(
        [live, est, acct({ label: "conta-c" }), acct({ label: "chave", source: "apiKey" })],
        NOW,
      ),
    ).toEqual([
      "conta-a: 34% da janela de 5 horas, 12% da semana — leitura da Anthropic há 3 min.",
      "conta-b: cerca de 40% da janela de 5 horas, 10% da semana — estimativa do hub, não a leitura da Anthropic.",
      "conta-c: sem leitura ainda.",
    ]);
  });

  it("signed in, names the organization's credential that runs the agents, never 'none' while there is one", () => {
    const org = (accounts: AccountView[], subscription = false) =>
      ({ configured: true, accounts, subscription }) as AccountsView;
    const key = acct({ label: "chave-a", source: "apiKey" });
    expect(orgAccountLines(org([key]), NOW)).toEqual([
      "chave-a: API key da organização, cobrada por uso. É ela que roda os agentes desta migração.",
    ]);
    expect(orgAccountLines(org([acct({ source: "token" })], true), NOW)).toEqual([
      "conta-a: assinatura da organização. É ela que roda os agentes desta migração.",
      "conta-a: sem leitura ainda.",
    ]);
    expect(orgAccountLines(org([]), NOW)[0]).toMatch(/ainda não tem credencial/);
    expect(orgAccountLines(org([acct({ source: "token" })]), NOW)[0]).toMatch(/serve agora/);
    expect(orgAccountLines(null, NOW)[0]).toMatch(/Não foi possível ler/);
  });
});

describe("how much of a subscription's week a migration is", () => {
  const week = (resetAt: string, points: number, usd: number) => ({
    resetAt,
    from: 0,
    fromAt: resetAt,
    to: points / 100,
    toAt: resetAt,
    usd,
    waiting: 0,
    tokens: {},
  });
  const acct = (weeks: unknown[], brlMonth: number | null = null) =>
    ({ label: "conta-a", weeks, brlMonth }) as unknown as AccountView;

  it("at the week's own rate, with R$ when the price is known, and each week beside the one before", () => {
    const [w] = weekWorth(
      [acct([week("2027-01-03T07:00:00Z", 10, 30), week("2027-01-10T07:00:00Z", 4, 6)], 130)],
      75,
    );
    expect(w?.now).toBe(
      "conta-a: 1% da semana vale US$ 1.50 (nesta semana, em 4 pontos). Nesse valor, esta migração usou cerca de 50% de uma semana dela, uns R$ 15,00 da mensalidade.",
    );
    expect(w?.before).toEqual([
      "semana até 10/01: US$ 1.50 por 1%, 50% a menos que na anterior",
      "semana até 03/01: US$ 3.00 por 1%",
    ]);
  });

  it("says whether a change is the limit or the mix of cache and models", () => {
    const mixed = (w: ReturnType<typeof week>, cacheRead: number, output: number) => ({
      ...w,
      tokens: { "model-a": { input: 0, output, cacheRead, cacheWrite: 0 } },
    });
    const first = mixed(week("2027-01-03T07:00:00Z", 10, 30), 27e6, 3e6);
    const line = (second: unknown) => weekWorth([acct([first, second])], 75)[0]?.before[0];
    expect(line(mixed(week("2027-01-10T07:00:00Z", 10, 15), 13.5e6, 1.5e6))).toBe(
      "semana até 10/01: US$ 1.50 por 1%, 50% a menos que na anterior (90% dos tokens lidos do cache). A mistura de cache e modelos é parecida: o que mudou foi o limite",
    );
    expect(line(mixed(week("2027-01-10T07:00:00Z", 10, 15), 2e6, 3e6))).toContain("pode não ser o limite");
  });

  it("a week just started uses the last measured one and says so; none measured is said, not zero", () => {
    const [w] = weekWorth(
      [acct([week("2027-01-03T07:00:00Z", 10, 30), week("2027-01-10T07:00:00Z", 1, 1)])],
      75,
    );
    expect(w?.now).toContain("na semana até 03/01, a última medida");
    expect(w?.now).not.toContain("R$");
    expect(weekWorth([acct([week("2027-01-03T07:00:00Z", 2, 9)])], 75)[0]?.now).toContain("ainda sem medida");
    expect(weekWorth([acct([])], 75)).toEqual([]);
  });
});

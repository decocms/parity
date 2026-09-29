# Roadmap → parity 1.0.0

> **Historical — not maintained since 2026-08-19.** Kept for the release criteria and the issue
> learnings below. The 1.0.0 cut never happened: the project kept shipping 0.x patches (0.33.x as
> of 2026-09-29) and the plan moved to migration automation. Current direction lives in
> [`PLAN.md`](../../../PLAN.md); open work in [`NEXT.md`](../../../NEXT.md).
>
> Artefato de tracking do release 1.0.0. Atualizado a cada milestone.
> Regra operacional: **nenhum milestone fecha com PR aberto**.

## Visão

O parity 1.0.0 é um **validador de migração dirigível por agente LLM**: o agente
(ou o dev) escolhe exatamente o que testar (`--only e2e,seo`), recebe uma saída
leve e machine-readable escopada ao que rodou, e uma **pontuação que reflete só
os módulos executados**. O teste end-to-end é o coração do produto: jornada de
compra, carrinho multi-item, cupom, paginação interativa e probes específicos
de plataforma (VTEX) — tudo com descoberta de seletores confiável e cacheada
com invalidação real.

## Critérios de release (gate da 1.0.0)

- [x] Zero bugs abertos: #118 (lazy-section false positive) e nota travada em 0 (#116) fechados
- [~] Todos os checks verdes ponta-a-ponta em **2 migrações de referência reais** (Fresh → TanStack) — parcial, ver "Achado do M6" abaixo
- [x] `--only/--skip` + score por módulo shipped e documentados
- [x] Cache de seletores com invalidação (TTL + fingerprint) + validação ao vivo shipped
- [x] E2E novo rodando: carrinho multi-item, cupom válido/inválido configurável, seller-null (VTEX, informativo), paginação interativa (page-link / load-more / infinite-scroll), persistência do carrinho
- [x] Flow `spa-navigation` + budget de `_serverFn`/preload (M2.5, #54)
- [x] `parity extract` gerando bundle usável — testado ao vivo contra wikipedia.org (4 componentes detectados corretamente); validação em 3 lojas de e-commerce reais ainda não feita
- [x] Docs atualizadas: `cli.md`, `checks.md`, `config.md`, `extract.md` (auditoria de consistência + fix em #138). Não existe um `modules.md` separado — a taxonomia de módulos vive em `cli.md`#module-selection e na coluna Module de `checks.md`, e é descoberta via `parity list modules --json`; decisão deliberada de não duplicar em um terceiro arquivo.
- [x] Suíte vitest verde (961 testes); schema aditivo mantido em todo o M1-M2.5 (nenhum campo removido/renomeado)

### Achado do M6: run completo trava neste ambiente de dev, causa não isolada

Rodando `parity run` completo (múltiplos viewports/sides concorrentes) contra
o par de referência bagaggio (prod Fresh × cand TanStack) neste ambiente
sandboxed, o pipeline trava sem exceção na fase de collect, sem nem
completar `launchBrowser()` pela segunda vez no processo (a primeira chamada,
feita pela validação ao vivo de seletores do M4, sempre completa com
sucesso). Investigação isolou:

- `launchBrowser()` sozinho, chamado 1x, 2x concorrente, ou 2x sequencial
  (launch→close→launch) — **sempre funciona**, rápido (<300ms).
- `capturePage()` completo (goto+scroll+screenshot+vitals) — **funciona**,
  ~15-25s, com logging `DEBUG_PARITY=1` confirmando cada fase.
- `parity journey` (só purchase-journey, mobile) contra o mesmo par —
  **completa com sucesso** em ~63s, PASS, screenshots corretos.
- Hipótese de bot-block do Cloudflare (ambos os sites usam `__cf_bm`) —
  descartada: 4 contexts concorrentes navegando via Playwright funcionam
  normalmente em teste isolado.
- Hipótese de `bun run --hot` (dev com hot-reload) — descartada: o mesmo
  travamento ocorre rodando `bun src/cli.ts run ...` direto, sem `--hot`.
- O travamento só se manifesta dentro da orquestração completa de
  `runCommand` (múltiplos flows por viewport×side via `runWithConcurrency`),
  nunca em nenhum componente isolado testado.

**Conclusão**: provavelmente contenção de recursos deste ambiente específico
(múltiplos processos Chrome/Claude Code já rodando durante o teste) mais do
que um bug de código — mas não foi 100% descartado. Registrado aqui em vez
de reivindicar uma validação completa que não foi de fato alcançada.
**Próximo passo recomendado**: rodar a mesma matriz num ambiente CI limpo
(GitHub Actions runner dedicado) antes do tag 1.0.0 final.

## Milestones

| Milestone | Versão | Escopo | Status |
| --- | --- | --- | --- |
| **M1 Estabilizar** | 0.12.x | Merge #116 (score v2) · fix #118 · invalidação do cache de seletores (TTL 7d + fingerprint estrutural + zod) · merge de TODAS as chaves descobertas (bug: 7 de ~14 eram descartadas) · dedupe da compaction HTML (`html-compact.ts`) · ciclo de vida learned-selectors (`origin: verified/llm-guess`, staleness por `lastValidated`) | ✅ concluído |
| **M2 E2E completo** | 0.13.x | Split de `flows.ts` (3.9k linhas → `src/engine/flows/`) · robustez (waitForCartMutation, selectVariant no seed) · **multi-item no carrinho** · **cupom configurável** (`rc.coupon`, passo `apply-valid-coupon`) · **seller "null" VTEX via UI** (informativo, nunca bloqueia) · **paginação interativa** (3 modos, check híbrido com fallback fetch) · `verify-cart-persistence` · `set-qty-input` · `pdp-breadcrumbs` · `plp-sorting` | ✅ concluído |
| **M2.5 SPA-nav (fast-follow, #54)** | 0.13.x | **Flow `spa-navigation`** (F5 vs navegação client-side `<Link>` real — detecção SPA/full-reload via marcador de contexto JS, sem falso-positivo — diff de section-markers + console de hidratação, pega globals sumindo e hydration mismatch só-SPA) · **check `serverfn-hover-flood`** (novo passo `hover-preload-budget` no `flowPlp`, budget/pattern configuráveis via `rc.serverFnFloodBudget`/`rc.serverFnPattern`, degrada limpo em sites não-TanStack). Debug bridge e diff pre/post-hydrate completo continuam pós-1.0 (dependem de suporte no deco-start). | ✅ concluído |
| **M3 Seleção + score** | 0.14.x | Registry de módulos (`e2e, seo, visual, vitals, cache, console, html, network`, 28 checks) · `parity run --only/--skip/--why` · prompt de seleção no TTY (readline, sem lib de TUI nova) · presets module-aware · score v2 **por módulo** + composto ponderado por páginas analisadas (nota reflete só o que rodou) · trend só entre runs com o mesmo conjunto de módulos · `parity list modules --json` | ✅ concluído |
| **M4 Descoberta v2** | 0.15.x | Descoberta multi-página (home+PLP+PDP, seções rotuladas no prompt) · sinal de confidence por chave (`low_confidence_keys`) · **validação ao vivo** dos seletores antes de promover a learned-selectors · seletor que falha validação é descartado do run · `parity learned validate --url` | ✅ concluído |
| **M5 Extract** | 0.16.x | `parity extract`: evolução da máquina de `parity section`/`fix` (via `captureSectionArtifacts` extraído, sem duplicar) para extração single-site — detecção automática de componentes (heurística + dedup por containment; refino LLM opcional relabela, ainda sem merge/split), HTML + computed styles + screenshots + **assets/links/textos**, exporters plugáveis (markdown p/ agentes de migração + JSON manifest). Testado ao vivo contra wikipedia.org; validação em 3 lojas reais fica no M6. | ✅ concluído |
| **M6 Release** | 1.0.0 | Auditoria + fix de consistência de docs (#138) · `parity extract` validado ao vivo (wikipedia.org) · investigação de hang em run completo neste ambiente (ver achado acima, não bloqueante para código-fonte) · CHANGELOG · **publish npm pendente confirmação explícita do usuário** | 🚧 quase lá |

## Aprendizados das issues (auditoria jul/2026)

Varredura de todas as issues (abertas e fechadas) atrás de pistas de bugs e
melhorias ainda não endereçadas:

- **#54 (Bagaggio post-mortem)** — a fonte mais rica: 6 classes de bugs que o
  parity não pegou. **M2.5 concluído**: flow `spa-navigation` (prioridade
  máxima segundo a própria issue) e check `serverfn-hover-flood`. Já coberto
  desde então: `picture-missing-dims` (CLS de `<img>` sem dims), classificação
  de console hydration (`#418`/`#423`/`#425` inclusive). **Pós-1.0**: debug
  bridge (`window.__DECO_DEBUG__`, depende de suporte no deco-start), diff
  pre/post-hydrate completo, atribuição de CLS por elemento, cenário de
  pressão de memória (worker OOM).
- **#102** — tier de modelo importa: selector-discovery/step-recovery em Haiku
  regrediu a jornada; ficaram em Sonnet. O M4 (descoberta v2) mantém Sonnet e
  mede antes de qualquer downgrade de custo.
- **#100** — dashboard dizia "3/3 completed" quando a jornada abortou no passo
  3\. Verificar na 1.0 que todo aborto precoce fica explícito no report.
- **#53** — runs isolados por flow com saída estruturada: é exatamente o M3
  (`--only`), validando a direção.
- **#12 / #47 / #46 / #40 / #22** — falsos positivos históricos (session quirk
  VTEX, cart-reveal unknown, eager rendering, pixels async, carousel) já
  tratados; padrão a manter: todo check novo do M2 nasce com fixture de falso
  positivo no teste.

## Non-goals da 1.0

- **Exporter Figma** — fica pós-1.0. A preparação é só arquitetural: exporters
  plugáveis (`ExtractExporter`) e o `ExtractBundle` já carregando bounding boxes,
  tokens de estilo, hierarquia e screenshots — Figma vira um arquivo novo
  (`exporters/figma.ts`) sem mudança no core.
- Seleção de módulos **obrigatória** em não-TTY (breaking; hoje sem seleção = roda tudo).
- Filtros de PLP (facets) e wishlist no e2e.
- Reports multi-idioma.

## Garantias de back-compat

- Sem `--only` = comportamento atual (todos os checks) — CI existente não quebra.
- `report.json`/JSONL: mudanças **aditivas apenas**; checks casam passos por `name`.
- `learned-selectors.json` auto-migra via zod defaults.
- `FlowName` inalterado; `flows.ts` vira shim de re-export após o split.

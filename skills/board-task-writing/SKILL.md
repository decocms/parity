---
name: board-task-writing
description: How to write a task card on the deco Studio board so the board's Super Agent fixes it right the first time — evidence, a verification command against the PR preview, scope. Load before creating or rewriting a card (parity sweep cards, the sweeper's findings, any hand-written task), and before setting a board prompt.
---

# Writing board tasks the Super Agent can finish

The board's Super Agent works alone: it reads the card, checks out the repo, opens a PR, and a
deploy preview builds at `https://pr-<n>-<site>.deco-cx.workers.dev`. It cannot ask a question.
Whatever the card leaves out, it guesses. Two runs on `storefront-tanstack` (2026-10-18) show
what the guess costs:

- **Cache card:** fixed correctly, but the agent wrote "I couldn't test it on the live site, I
  didn't find a public address". The card never said where to check. A person had to verify.
- **404 card:** the card said "Failed to load resource: 404" with no URL. The agent found the
  request anyway, but its first fix was "200 locally" and still 404 on the preview: the
  production build re-runs setup and wiped the registration. It got it right only after a
  comment gave the exact `curl` against the preview and the expected output.

Both gaps are the card's, not the agent's. A card is done when the agent could close it without
a human, and a human could check the result in one command.

## The shape

```markdown
[QA] audit-network: [404] POST /deco/invoke/site/loaders/wishlist

## Observado
POST https://<site>/deco/invoke/site/loaders/wishlist → 404 {"error":"Unknown handler: site/loaders/wishlist"}
Em toda página (94× no console da home). Desktop e mobile.

## Esperado
200 com o estado da wishlist (`{"productIDs":[]}` sem login).

## Como reproduzir
1. curl -s -X POST -H 'content-type: application/json' -d '{}' https://<site>/deco/invoke/site/loaders/wishlist
2. …

## Como verificar (no preview do PR, não local)
curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' \
  https://pr-<n>-<site>.deco-cx.workers.dev/deco/invoke/site/loaders/wishlist
→ 200. Cole a saída no card antes de pedir review.

## Pista
`src/setup.ts` registra os loaders só para o resolve do CMS; o endpoint de invoke usa outro registro.

## Fora de escopo
Os 404 de imagem do CMS no mesmo console. São outro card.
```

## Rules, each from a failure

1. **Exact evidence, not a symptom.** The failing URL, method, status and response body. The
   selector, the expected and actual value. "Console error 404" sends the agent searching. The
   URL starts it at the cause. When parity's evidence lacks the URL (a console line), pull it from
   the network audit of the same page before filing.
2. **Absolute URLs for the page and the request.** A truncated `https://host/products/on…` names
   nothing. Use the path in the title and the full URL in the body.
3. **A verification command with its expected output, run against the PR preview.** This is the
   rule that matters most. The agent verifies whatever the card tells it to. If the card says
   nothing, it verifies on the dev server, and dev is not what ships. Say "no preview do PR, não
   local". Write the command so a person can paste it: `curl` for network, `parity check <check>
   --prod <live> --cand <preview> --page <path>` or `parity overlay --url <preview> --trigger
   <sel>` for behaviour.
4. **Esperado in one line, measurable.** "Should work" cannot be checked. Write "200", "0
   requests > 3000ms", "the header does not move when the minicart opens" instead.
5. **One defect per card, said once.** The same 404 on 17 pages is one card listing 17 pages.
   A card per page splits the agent's work and the reviewer's attention. Unrelated defects seen
   together go in separate cards: name them under "Fora de escopo" so the agent does not widen
   the PR.
6. **A hint is a hint.** Point at the file or seam if you know it (`Pista`), never prescribe a
   patch you have not tried. The agent reads the code, and you may be wrong.
7. **Say what was not verified.** "Só reproduzido no desktop", "catálogo sem estoque, carrinho
   não testado". An agent told nothing assumes full coverage.
8. **No measurement failures as tasks.** Parity's own timeouts (`[capture-timeout]`), a selector
   it could not find, an inconclusive probe: none of these is a site defect. They go in the sweep
   summary as "não verificado", never as a card.

Language: the card body follows the board's audience (PT-BR on a Brazilian client's board).
Code, commands and URLs stay as they are.

## The board prompt: the rule every run inherits

Rule 3 belongs on every card, so put it on the board once. `TASK_BOARD_PROMPT_UPSERT` (deco
Studio MCP) appends instructions to every Super Agent run started from that board:

```text
Antes de mover para review: valide a correção no preview do PR
(https://pr-<n>-<site>.deco-cx.workers.dev), que é o build de produção, não no dev server local.
Rode o comando de "Como verificar" do card contra o preview e cole a saída no card.
Se o card não tiver esse comando, escreva um e diga qual foi. "Funcionou local" não é verificação.
```

`TASK_BOARD_PROMPT_LIST` shows what is set. `TASK_BOARD_PROMPT_DELETE` clears it, and that is
the only off switch.

## Monitoring a run

- Assigning the card to `super-agent` (`TASK_BOARD_ITEM_UPDATE assigneeId: "super-agent"`)
  queues a run. `TASK_BOARD_ITEM_RERUN` only works on a card already assigned.
- The run is a thread titled `Implementer: <card title>` (`COLLECTION_THREADS_LIST`). Its
  messages (`COLLECTION_THREAD_MESSAGES_LIST`) show every command it ran.
- `TASK_BOARD_ITEM_PRS_GET` gives the PR and its `deco/preview` check. When the check is green,
  run the card's verification command yourself. A green check means the preview built, not that
  the bug is fixed.
- If the fix does not hold, comment the failing command and its output on the card, then rerun.
  The agent reads comments, and a precise one fixes it in the next run.
- The org quota (`ORGANIZATION_TASK_QUOTA_GET`) caps runs per period. Spend them on cards that
  pass the rules above.

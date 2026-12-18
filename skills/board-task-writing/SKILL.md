---
name: board-task-writing
description: How to write a task card on the deco Studio board so the board's Super Agent fixes it right the first time — evidence, a verification command against the PR preview, scope. Load before creating or rewriting a card (parity sweep cards, the sweeper's findings, any hand-written task), and before setting a board prompt.
---

# Writing board tasks the Super Agent can finish

The board's Super Agent works alone: it reads the card, checks out the repo, opens a PR, and a
deploy preview builds at `https://pr-<n>-<site>.deco-cx.workers.dev`. It cannot ask a question.
Whatever the card leaves out, it guesses. Two runs on `storefront-tanstack` (2026-10-18) show
what the guess costs:

- **Cache card:** fixed correctly, but the implementer wrote "I couldn't test it on the live site,
  I didn't find a public address". The card never said what to check or where.
- **404 card:** the card said "Failed to load resource: 404" with no URL. The agent found the
  request anyway, but its first fix was "200 locally" on the dev server and still 404 on the
  preview: the production build re-runs setup and wiped the registration. It got it right only
  after a comment gave the exact `curl` and its expected output.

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

## Como verificar (build de produção, não o dev server)
curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' \
  <base>/deco/invoke/site/loaders/wishlist
→ 200. Local: `<base>` = `npm run build && npm run preview`, não `vite dev`.
Na revisão: `<base>` = https://pr-<n>-<site>.deco-cx.workers.dev. Cole a saída no card.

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
3. **A verification command with its expected output, against a production build.** This is
   the rule that matters most. The agent verifies whatever the card tells it to, and with nothing
   it checks on the dev server, which is not what ships. The board's default `in_progress` prompt
   has the implementer verify locally and not wait for the preview, and the `in_review` Reviewer
   exercises the preview. So write the command once with a `<base>`: locally that is the
   production build served (`build` + `preview`), and in review it is the PR preview. Write it so
   a person can paste it: `curl` for network, `parity check <check> --prod <live> --cand <base>
   --page <path>` or `parity overlay --url <base> --trigger <sel>` for behaviour.
   - **Headers come from the edge.** Cache-Control, redirects and anything the worker or CDN
     sets are not reproduced by a local `build` + `preview` — verify those on the PR preview only,
     and say so in the card.
   - **Browser-rendered behaviour** (a CSR listing, a variant switch, a drawer) has no `curl`.
     The paste-ready check is a Playwright test reading `BASE_URL` — the card's "Teste de
     regressão" when the sweeper wrote one, `BASE_URL=<base> npx playwright test -c
     tests/qa/playwright.config.ts <file>`.
   - Put the check in the issue's `verify` field and the one-line expectation in `expected`: they
     replace the card's generic "Como verificar" instead of sitting next to it.
   - **Verify the visible outcome.** A check that reads the DOM can pass while the screen is
     wrong: the variant-photo test read the first `<img>` and passed after a change left the
     carousel showing the old slide. Check the element actually painted (centre in the
     viewport, `elementFromPoint` hits it) or compare screenshots.
   - **The suite runs on every PR**, against that PR's preview, not only when someone remembers:
     a regression merged once because nobody ran it.
4. **Esperado in one line, measurable.** "Should work" cannot be checked. Write "200", "0
   requests > 3000ms", "the header does not move when the minicart opens" instead.
5. **One defect per card, said once — and not one already on the board.** A bug with an open card
   (or a fix in review) is not filed again; update that card instead. The same 404 on 17 pages is one card listing 17 pages.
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

9. **The summary says the visible symptom.** `<summary>` (after `<check>: `, the prefix stays
   as is) starts with the area, says what the user sees in plain words, carries the measured
   value when there is one, and fits ~70 chars. A check id, a component name or bare jargon
   ("spacing", "proxy", "null", "fixed-style") is not a summary: the owner reads progress from
   these titles and an agent is steered by them.
   - Good: "Header: 24 px more space above the menu (desktop, every page)", "Product shelf breaks
     when a product comes back empty", "Login impossible: /login does not open VTEX ID", "Home
     slow: LCP 4.1 s vs 2.3 s on prod (mobile)", "Store locator: list of stores is empty",
     "Mobile menu: CONTATO row misaligned".
   - Bad: "header spacing", "shelf null products", "login proxy", "LCP home", "fixed-style-parity".
   - Same language rule as the body (below). `parity qa file` warns in the dry run on a summary
     under 3 words, only a check id, or over ~90 chars; it never blocks filing.

Language: the card body follows the board's audience (PT-BR on a Brazilian client's board).
Code, commands and URLs stay as they are.

## Migration findings

A migration files through the same rubric and the same command (`parity qa file`) as the
monthly sweep. Four things are specific to it:

- **Never file a decided row.** Read the component's `status` (`parity plan page <path> --json`,
  `tasks[].status`) first. `as-is` (divergence accepted), `skipped` (out of scope) and `vanished` (prod dropped
  it; built and shipped disabled) are never filed, not even as `low`. `upgrade` means the
  target is deliberately ahead of prod: a "does not match prod" card is wrong by construction;
  file it only when it diverges from the row's `reference`. These are user decisions, and filing
  one reopens it every round.
- **The page is in the title.** The board matches cards by title (`[QA] [<page>] <check>:
  <summary>`), so set `page` and put the component in `check`: `[QA] [/p] ProductShelf: …`.
  Without the page, the same component on two pages collides and the second is swallowed as a
  duplicate that can never be closed. Omit `page` only for findings with no page (build setup,
  repo-wide config).
- **`Source:` in `details`.** When the plan row has a `file` and the source repo is on disk,
  `details` carries `Source: <source repo>/<file>`. It turns a "measure and guess" fix into "read
  the class string and copy it". Omit it only in live-only mode.
- **Dedup before filing.** The dry run (`parity qa file --json`) marks a finding whose card is
  already on the board as "update"; rule 5 applies unchanged.

## Board prompts: read them before adding one

Every board ships default prompts per column (`TASK_BOARD_PROMPT_LIST`). `in_progress`: change
only what the task needs, make it reachable, verify **locally** and do not wait for the preview.
`in_review`: review the diff, fix on the PR branch, exercise the **preview**, record what was
checked, approve or request changes. `TASK_BOARD_PROMPT_UPSERT` **replaces** the prompt on that
scope, so an "add one rule" upsert silently drops the defaults. Prefer putting the rule on the
card ("Como verificar"). If a board needs a house rule, list first, then upsert the default text
with your line added. `TASK_BOARD_PROMPT_DELETE` clears a scope.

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

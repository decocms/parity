# `parity hub` — the run on a phone, and an MCP App

```bash
export PARITY_HUB_TOKEN=$(openssl rand -hex 16)
parity hub --dir <target>/.parity --host 0.0.0.0 --port 4400
# prints http://<lan-ip>:4400/?token=…  — open it on the phone once
```

One server, two faces:

- **`/`** — the `packages/cockpit` React app (built into `dist/cockpit` by the parity build and
  shipped in the npm package). It is the same app `parity cockpit` serves — one server, one UI;
  the cockpit is this server with the writes on and bound to loopback (see
  [cockpit.md](./cockpit.md)). The hub answers only
  the **read** routes (`/api/context|state|plan|board|page|components|overview|events|bench*`,
  `/api/plan/component`, the SSE at `/events`) and the compare panes' `/proxy`. The SSE sends each
  event with `id: <seq>` (its line number in `events.jsonl`, also on every `/api/events` row) and
  replays from `?since=<seq>` or the `Last-Event-ID` a reconnect sends, so neither a reconnect nor
  the gap between the backfill and the stream opening drops events. Everything that
  would run something — `/api/tasks*` (headless claude), `/api/plan/*` writes, `/api/jobs`,
  `/api/reindex`, `/api/hub-settings`, PRs, `/legacy` — answers 404, and `/api/context` says
  `writes: false`, so the app renders none of the controls that would call them (the card's
  *Decisão* section is the one today). `--prod` / `--cand` give the panes their
  URLs (prod defaults to `migration.json` `source.prodUrl`).
  Screens (bottom tabs on a phone): **Overview** (a STOPPED / PAUSED / STALE banner with the
  `loop-stop` reason; "Where the run is": setup phases as a line only while the run is in
  setup (a "setup ✓" chip afterwards), a timeline of rounds (score per dot, click selects) and the
  selected round as a loop triagem → correção → verificação, the last arc holding the finding
  sources (medição, caça, performance, benchmark, qa-sweep, drift) as dots. Folded by
  `src/hub/loop.ts` from `phase-change`, `score`, `agent-start`, `card-route`, `round-summary`,
  `hunt/round-N.json`, `qa/sweep-rN.json`, queue `route`/`round` and the gates; what the log does
  not carry reads "não registrado", never a guess. The correção tile hovers into the round's cards
  with their real route and gate back-edges. **Ver site** (header) lists prod and the candidate
  previews the hub finds by itself (`src/hub/previews.ts`: listening 127.0.0.1:43xx ports whose
  process cwd is under `<target>/.parity/worktrees/`, Linux `/proc` only, re-scanned on every
  refresh; stopped ones stay listed as "parado"); each opens through the scoped `/proxy`, whose
  allow-list is exactly those origins. Side by side picks its candidate from the same list;
  `--cand` is only an override. The agents on the step still show with component and page;
  one card per round from the orchestrator's `round-summary` event, or `rounds/<n>.md` when
  there is none; score trend; the Components bar splits verified identical · ported, not measured · differs ·
  accepted (as-is / upgrade) · skipped / vanished · not started, over the components **in use**
  (located on a page, measured by an audit, named by the live page, or global); the rest are
  counted beside it as "não vistos em nenhuma página — revisar" and never decided for the owner.
  One computation (`src/migrate/progress.ts`) feeds the tile, the lens, the Pages screen and the MCP
  tools (`RUN_OVERVIEW.components`, `PLAN_OVERVIEW`, `COMPONENTS.inUse`), so they cannot disagree), **Components** (a board by status; cards move on
  `status` events, the agent on a card is badged from `agent-start`'s `component`, filter by
  page), **Pages** (each card says "página: gate ok · componentes: 6 de 21 medidos idênticos" — the page's own
  gate and the component measure are two rulers; click a card for the page's components, last
  verdicts and a "ver lado a lado" button; a page's percentage is over its components, so a component reaching done lifts every page that uses it. The Components lens adds the background site index (`parity site index`): scanned/total pages, ETA, a Reach column (sortable) with a "página única" tag at reach 1, and "candidatos a legado (após varredura completa)" — listed only when the crawl covered the whole sitemap, never decided), **Side by side** (below), **Tasks** (owner tasks:
  sent → received → queued / deferred(reason) → in-progress → done(PR)), **Activity**
  (events, the hunter's findings).
- **The first screen of a migration (#1075)** is one layout from a phone to a wide desktop, in this order:
  - **Three questions** (web app): *Está rodando?* (the card's own state in one or two words; during the setup the
    step that runs and for how long, never the raw phase; in the rounds, "Rodada 3 de 10"; the last event's time),
    *O que me bloqueia?* ("Nada te bloqueia" only where the card says "nada precisa de você"; an open question with
    **Responder**; a stopped run says what its button below is for; **Aumentar orçamento** while the rounds run or
    once they ran out), *Quando termina?* (the active milestone's estimate; "Sem previsão ainda" with why). The
    judgement is `blockAnswer` (`packages/cockpit/src/lib/open-overview.ts`), which a test pins.
  - **What happens now**: one sentence with the store's name and one button, from `homeState`
    (`packages/cockpit/src/lib/home.ts`, a pure function the tests pin) over what the hub already serves
    (`/api/hub`, `/api/loop/run`, `/api/contract`, the questions, the event log). *Não iniciada*: "Tudo pronto
    para começar", the contract in two or three sentences and **Começar**, the form's one click (confirm the
    contract when it is not, then start the run loop: the same two calls, with their checks); an open contract
    item keeps it off and names the item in words. *Preparando*: first whether it needs the person, what runs now and
    what comes next ("Nada precisa de você agora. Agora: gravação da loja atual." / "Depois: template, …; então
    começa a migração das páginas."), then the setup steps as a live list with their state
    and time (inventory, reading the store, repository, template, project rules, publishing, install and build),
    side by side as they run, from the steps' start and end events (`run-step-start {id, step, attempt}`, which
    the run loop now writes before every step, and each step's own `*-start` / `*-end`). Each row has a second
    line. Running: what the step does now, with a count only when the total is known ("página 3 de 24 ·
    /smartphones", "rodando · pnpm install"), never a percentage; under it, once at least 3 items and a minute were
    counted, the time left at the count's own pace ("faltam cerca de 12 min"), none when it fell behind that pace.
    Done: what its end event says it found ("733 rotas, 42 modelos de página, 140 seções"). A step that ran more than
    once says so, whatever its state: "2ª tentativa; a 1ª parou após 30 min porque passou do tempo · 38 min no
    total" (the time beside the step is this try's). A step that says nothing shows its state alone; see
    "What a setup step does now" below. *Rodando*: the page and
    card now, the agents and the page loops' workers with how long; "nada precisa de você" is said here only,
    for a run that runs with no open question. *Esperando você*: the first open question in plain words with its
    options as buttons and a free answer, right there; several are "mais N". *Pausada / parada*: why, since when,
    and the button that solves it (Retomar; Conectar conta when the start or the halt names an account, the
    refused start's `fix: "accounts"`; Aumentar orçamento when the rounds ran out; with the machine out of
    memory, what to free before Retomar). *Concluída*: the result and the go-live PR (`golive-end`'s `pr`). A
    migration the plugin conducted before the hub is *parada* since its last event, with Retomar; one a plugin
    session conducts now reads as running and says to pause it there. What was not read is said as unknown: a
    failed read of the run, a missing event log (the steps are "desconhecido", never "na fila"), or a host
    without the run route (the event log's status stands in, never "não iniciada"). The server's own reason, in
    its words, is one click away ("Ver o motivo técnico").
  - Under the card (web app): once the setup is over, **Onde a migração está** (the rounds as one bar); then the
    numbers as tiles, each left out until it has something to count (score, round, components, pages, coverage,
    waiting for you, your tasks, open cards, LLM, agents now); the **Marcos**; and **Pronto para ir ao ar?**, which
    during the setup is one closed line ("Ainda não: a lista começa a ser medida depois da preparação"), since every
    item would read "never ran". A reason the server names by `code` is said in words, its sentence (which may name
    a path) behind "Ver o motivo técnico": `no-runs` is the coverage item with no run report read yet.
  - **How much is done**: the store's % from the inventory (`GET /api/inventory`, each page kind once), pages
    ready, the score of record and the estimate, and a table of page kinds: routes, % migrated, parity score
    (the lowest of its templates, with its three groups under the name), next step ("pronta" when every group is at its target). No inventory and no plan: not drawn. A kind whose score leaves a
    section out because its app was left out says so under its name ("a nota não cobre: …"). Below the table,
    **Apps da loja**: first one line per group (own, platform, third parties: how many and what the hub suggests),
    then, in sight, the apps nobody decided, a person decided or that differ from their group's suggestion; the
    rest behind a closed "Ver os N apps". Each row: whose it is (da VTEX, de terceiro, da própria loja), where it shows, its decision
    and who made it ("sugestão do hub" apart from "decidido por você"), and why in plain words. A block tree
    not read reads "Os apps não foram lidos", never an empty list. In the loopback cockpit (`writes`) and,
    on the hub, for its admin, each row has **Mudar**: `POST /api/inventory/app {app, decision, reason}` (on the
    hub `x-parity-admin`, 403 without it), written as the owner's (never `delegated`); `leave-out` needs the
    reason. Porting skips a pending component whose own app the owner left out, and takes it back to `pending`
    when that decision changes: both when porting starts, so a change during it holds from the next start.
  - **Now** (agents and workers) while it runs, then **Custo e tempo** (`/api/time`, and `/api/cost` where the
    hub has it: a total with a part unpriced is "pelo menos"). A panel with nothing to say is not drawn.
    After it, in the web app, the score over the rounds (from two measured rounds) and the components by status over
    time (once one left "pending").
  - **Detalhes**, closed and mounted only when opened: the contract item by item in words (raw values one more
    click away), capabilities, routes, coverage, rounds and the activity table. The MCP App, which has no room for
    the open overview, keeps the go-live checklist, where the run is, milestones and charts in here too.
  The header names the store and the move ("VTEX IO → FastStore v4", from `state.stack` / `state.platform` of
  `/api/hub`, the record's or the form's ids), the state in two words and Pausar / Retomar. The machine's memory,
  processor and disk, each with its unit and, where one is measured, its total ("RAM 7.7 GB livres", "CPU 40% de 12
  núcleos", "disco 49 GB livres"); swap only when it alerts ("swap 7.5 GB de 8.0 GB em uso"). Below 1280 px only a
  measure that alerts stays ("sem folga · CPU" when no agent fits and none does), and the route ("VTEX IO → FastStore") gives way before the store's name. The MCP App draws the same screen. The browser's **Board** is the whole plan: every step the run
  will take, in the order it takes them, from the routers' own code (`src/hub/plan-board.ts`, served at
  `GET /m/<id>/api/loop/run?view=board`): the setup's steps (`runOutline`, over the tables `runRoute` walks), each
  component in porting's scope order, the batch's review and merge, install and build, then each page in
  `pageOrderOf`'s order as four cards (measure, QA's judgement, its fixes, closed at its target), then the
  verification and the go-live steps. Lanes: A fazer (in the run's order; "próximo" on the card `runRoute`, or in
  porting `routePorting`, would run next on this record), Fazendo, Em revisão, Feito; a card that waits says what
  for ("espera: cabeçalho, menu"), a landed component what it misses ("falta o merge do lote", "falta o QA da
  página"), and each says which agent will do it. What no record says yet (how many fix rounds) is not invented. Cards
  are grouped by page or by kind, filtered by kind of task (Preparar, Componente, Página / QA, Correção, Publicação),
  page, agent and text, counted per lane, and a lane shows 40 before "mais N". Titles are the plan's own words (a
  component's role, a page's kind); the raw id is under "detalhes". An empty plan says it is empty, never "all done".
  Owner tasks and the queue's findings join as Correção, the worst first: a finding says its severity ("Gravidade
  alta") and a task its priority on the card's face, in an icon and words; a card nobody rated says neither.
  While porting runs, the overview says how many components are written of how many and which is being written. The
  MCP App, and a migration this hub reads from another one, keep the older board: work only (queue and hunter cards, owner tasks, components with an agent, an open task or
  finding, or a failed check). The whole plan inventory is also the **Components** lens. On a phone the board is one
  lane at a time. Motion is CSS only and off under `prefers-reduced-motion`.
- **What a setup step does now** (`GET /api/step-progress`, `src/step-progress.ts`): `{<step>: {what, label?, done?,
  total?, at, since?, from?}}` (`since`/`from`: when the current count began and its `done` then, the pace the
  estimate reads), read every 3 s while a step runs on the open first screen. The inventory, the plan's capture, the
  recording of production, the repository and template steps (their `git` / `gh`) and the build's commands write
  `.parity/step-progress/<step>.json`, overwritten at most once a second and removed when the step ends: a snapshot,
  so the event log does not grow with it. A `parity` command the hub starts for a step finds the file in
  `PARITY_STEP_PROGRESS`; without it the command writes nothing, and a failed write is never its failure. A file whose
  process is gone is not served, and the screen drops one older than the step's start. The steps an agent does
  (reading the store, project rules, publishing) write none, nor does a build in a container or on a joined computer.
  Not in the MCP App, which has no such route.
- **Navigation.** From 768 px the screens sit in a left sidebar in two groups — *Migração*
  (Visão geral, Sessões, Quadro, Lado a lado, Tarefas, Atividade) and *Sistema* (Uso de LLM) — with
  live counts: subagents running on Sessões, open questions on Visão geral. A phone keeps the bottom
  tabs (all seven, same badges). Under `parity cockpit` a third group, *Legado*, links the
  pre-React page at `/legacy`; the hub's context carries no `legacy` path, so the group is absent.
  The open screen is in the URL (`?v=board`, `?v=sessions`…), so a reload stays on it, Back
  works, and a screen can be linked. `?chat` opens the chat drawer.
- **Sessões** (`GET /api/sessions`, `SESSIONS`, folded by `src/hub/sessions.ts`). Left rail
  (`lg:grid-cols-[18rem_1fr]`): every agent in the log grouped by role — orchestrator, porter, fixer,
  triager, runner, other, and *system* for halts, usage-limit pauses, resumes and restarts — each
  `running | finished | lost | halted` with its task and age, the stream pill (*Ao vivo* while the
  SSE is open, *Reconectando* while EventSource retries, *Atualizando a cada 10 s* in an MCP host,
  which has no stream) and the CLI's LLM token total from `/api/usage`. `running` follows the same
  rule as the run overview (`liveRule`): an unmatched start from a dead session is `lost`.
  A lost agent carries `halt` when the log has a `halt-start` written after the agent's start and
  before another session took over (by log position, like `halts.ts`), within the ghost bound (3 h): the
  screen then reads "parado: limite de gasto da org" (`usage-limit`), "esperando o owner" (`waiting-owner`)
  and so on, plus "deve voltar às HH:MM" while the halt is open and the reset is known, or "o loop retomou às
  HH:MM" once its `halt-end` is written. No halt recorded: it stays "perdido (sessão encerrada)", never a
  reason made up. No new event: it reads `halt-start`/`halt-end`.
  **Unpublished work** (`unpublished` on the overview and on a stopped agent's session): each worktree
  under `<target>/.parity/worktrees/` with commits no remote-tracking ref has, or uncommitted changes,
  reads "N commits locais não enviados (branch X)". It is read with `git --no-optional-locks status` and
  `git rev-list HEAD --not --remotes` (a pure read: it never takes the `index.lock` an agent's own
  `git add` needs), asynchronously and at most 8 worktrees at a time. A request never waits for git: it
  gets the last answer and, when it is older than 15 s, starts a refresh in the background (the first poll
  of a hub has nothing yet: the sessions view and the overview say so with `unpublishedReadAt: null`, and a
  consumer must read an empty `unpublished` next to a null as "not read yet", never as "all published"; the
  `SESSIONS` tool description says the same). A worktree that no longer exists is not
  listed, and neither is one whose branch has a merged PR (found through the gates) when it is clean and its HEAD is
  the PR's last head (`headRefOid`, cached with the PR): after a squash merge the work is on main, but a commit
  made since, an uncommitted file, or a merge the hub only knows from the hook (no head to compare) keeps it listed. An agent is matched to its worktree by the `worktree` recorded on its `agent-start` (a
  `worktree: <path>` line in the dispatch's first four lines, else the dispatcher's cwd inside
  `.parity/worktrees/`), exactly. Only for logs without it, by its card/component equal to the whole worktree
  name or the branch's last segment (a known role prefix `port|fix|fwup|perf|qa|review|hunt|feat|style` allowed: `header` is `port-header`, not `fix-header-2`, and `footer` is not `header-footer`).
  Shown on the agent only once it is no longer running. The main
  session has no `agent-start`, so the orchestrator is one entry built from the events that carry no
  `agent`; its list leaves out the live feed's bookkeeping types (`NOISE_TYPES`, which includes
`parity watch`'s once-a-minute `heartbeat`) before the 100-event cap and says how many it hid
(*+300 heartbeat ocultos*). With no subagent in flight the rail says *Nenhum subagente rodando
agora* and the run's state (the orchestrator itself may still be `rodando` below it); a log
  with no agent at all says *Nenhum agente rodou ainda* — two different screens. The right pane is
  a chat:
  - **The conversation** comes from `GET /api/sessions/chat?key=<entry>` (`src/hub/chat.ts`), which
    reads the session's Claude Code transcript: what the agent said, each tool call on one line
    (a dispatch reads `→ porter: <description>`), tool errors in red, and harness text (hook context,
    reminders) folded. It is polled every 4 s while the session runs.
  - **A call and its result are one line**, paired by the id they share (`callId`), never by position.
    It reads *ok*, *erro*, *aguardando resultado* (the session still runs), *sem resultado registrado* (it
    does not) or *Resultado sem a chamada*. Opening the line reads that one call in full with
    `&call=<callId>`: `{id, input, output, error}`, where `input: null` = the call is not in the transcript
    and `output: null` = no result is. The list itself carries no output other than an error's text.
  - **Pages.** The answer is the newest page: about 400 items, or 4 MB of the file. `older` is the cursor
    of the page before; send it back as `&before=<older>`. `null` = this page starts at the first line. The
    screen asks for it when the reader scrolls up, and keeps the line being read in its place. A
    cursor of another transcript is refused (`400`, and a tool error): the session went on in another file, so
    the screen offers to reload the newest page.
  - **Credentials are redacted before anything leaves the hub** (`src/hub/redact.ts`), in the list and in
    a call's input and output: known token shapes, private keys, `Authorization`, cookies, URL
    passwords, and what is assigned to a name such as `password`, `token` or `api_key`. A secret with neither
    a known shape nor such a name beside it is not recognised.
  - **Which file belongs to whom.** The orchestrator's file is the `transcript` on its latest
    `agent-start`, because PreToolUse runs in the dispatcher. A subagent's file is the one
    SubagentStop gave; failing that, `<session>/subagents/agent-<agentId>.jsonl`; failing that, and
    only while it is still running, the one unclaimed file that dir gained after the dispatch and
    before the session's next one. When two agents start together, nothing is shown until the hook
    names them. A dispatch that ended without becoming an agent (denied, failed) shows none. A
    subagent never gets the dispatcher's or another agent's file.
  - **Polling.** A failed refresh keeps the conversation on screen and says so; it is not replaced
    by an empty state.
  - **Three different screens.** Nothing running (or no agent ever), no conversation recorded, and could not
    read: the request failed, or the transcript the log names is gone or cannot be opened (`reason:
    "unreadable"`). `GET /api/sessions` answers 500 when the log cannot be read, not an empty list.
  - **What it will read.** The path comes from `events.jsonl`, never from the request, and is read
    only when it is a `.jsonl` under the Claude projects dir (`$CLAUDE_CONFIG_DIR/projects`).
  - **The layout** follows Conductor: what was said is prose (the owner's lines in a block), and
    each run of tool calls between two messages folds into one "N ferramentas" line, open only
    for the last group of a running session. "Rodando agora" lists every running session above
    the history, and each role's finished sessions fold to the latest 3.
  - **The composer** sits under the conversation, and says who will read the message before it is
    sent (`src/hub/session-ask.ts`):
    - **A running hub dispatch** reads it itself. The line goes to `inbox.jsonl` (`kind: "message"`,
      `to` = the dispatch id), and the dispatch's own `PostToolUse` hook hands it over after the
      agent's next tool call (`chat-delivered`, `via: "dispatch"`). The agent answers in its
      conversation. A runner's calls do not hand it over: the person is talking to the session
      they picked.
    - **An agent that ended, or the migration itself** (in V1 the loop is the hub's code: there is
      no orchestrator agent to read it) is answered by the **hub's chat**. `POST
      /api/sessions/ask {key, text}` writes the line, sends the chat one turn that names the
      session, its task and its steps file (`skills/general-chat`, parts `session-question`,
      `about-session` and `about-migration`), and records `hub-chat-asked {message, to, turn}`.
      The answer is shown under the question, read from the chat's own stream: the stream path is
      the hub's, never the event's. This is the admin's, like the chat itself, and it is refused
      before sending, with the reason and where to ask, when the chat is off, the token is
      missing, the hub serves several organizations, or the migration is remote.
    - **With a Claude Code orchestrator session** (`pane.json` exists), the plugin's hooks relay
      messages as before: mid-turn (`deliver-messages`), at the Stop hook, and with
      `/parity:resume` typed into an idle tmux session.

    Your messages appear in the conversation in time order, with what became of each:
    "entregue", "ainda não entregue", the hub chat's answer, or **"sem resposta"** when nobody
    will read it (a message left before this existed). "Perguntar ao chat do hub"
    (`{retry: <message id>}`) asks it again without a second copy. `TASK_ADD` and `parity task
    add --to` refuse a message nobody will read. A message never becomes a card and is not listed
    in Tarefas.
  - **The migration's own entry.** In a run the hub drives (`run-loop-start`) there is no orchestrator agent: the
    loop is the hub's code. Its entry (`key: "orchestrator"`, `loop: true`) is "A migração", with no raw phase
    for a task; its pane shows the step it is on and the setup steps with their state, in the overview's words
    (`setupSteps`), instead of a conversation (`reason: "loop"`). The screen opens on the agent running now, or
    else on the latest one, not on this entry.
  - **The task in a line.** The list and the header say what the agent does and on which component or page
    ("Porta · componente Header, página /", "Lê a loja atual: plataforma, código e jornada de compra"), not the
    start of its prompt; the prompt as recorded is one click away ("Ver o começo do pedido que o agente recebeu").
    An agent the screen has no verb for shows the first line of its prompt, never nothing.
  - **Time, said apart.** A session's line says how long it took and when it ended ("levou 20 s · terminou há 47
    min"; "rodando há 3 min" while it runs; "começou há …" when it never ended), never one bare number that reads
    as either.
  - **Errors and refusals are told apart.** A tool result that is a "no" (a tool the agent's policy does not
    grant, a helper it may not call, another rule, an approval answered no) or a file that does not exist is
    tagged `refusal` (`refusalOf` in `src/hub/chat.ts`) and counted as "tentativas sem efeito", not as an
    error: each reads as a sentence ("Tentou usar Bash, que este agente não tem; seguiu sem ele."), the raw text
    one click away. Only what really failed is red. A session whose stop says `ok: false` reads "falhou", with
    the stop's `reason` ("O que parou o trabalho"); one that ended well never does.
  - **The entry's own events** are in a column beside the conversation, newest first: matched by
    dispatch `id`/`agentId`, plus events naming the agent inside its run window. In the browser hub they read as in
    Atividade (below): plain words, the state writes left out.
  - **Inside an MCP host** the conversation is not available, because there is no tool behind the
    route.
- **Uso de LLM** leads, in the browser hub, with what a person on a Claude subscription asks
  (`cockpit/src/lib/usage-words.ts`, from `GET /api/cost?by=role`, the report "Custo e tempo" reads, so the two
  totals are the same number): the total, a floor when something has no price; what was paid apart, by key (the
  provider reported its cost); what is list price, for agents on a Claude account, said not to be a bill on a
  subscription; machine time, or that it is unknown; who used the most; the spending ceiling (below); and, signed in,
  the organization's credential that runs its migrations, as the settings say it, else each Claude account of the hub,
  Anthropic's own reading with its age when the hub has one, else the hub's estimate, said to be one, and always as
  the whole account's use, not this migration's share. Everything below sits under a closed "Detalhes técnicos".
- **Uso de LLM, technical** (`GET /api/usage`, `LLM_USAGE`, `summarizeUsage` in `src/llm/usage.ts`): the CLI's
  `llm-usage.jsonl` totals (tokens, cost, calls, errors, calls that reported no tokens), a bar per
  UTC day (last 30) and a per-feature table, plus a per-round table of the agent dispatches and an *Agentes* table (`GET /api/agents`, `parity agents`: runs, minutes
  and tokens per run, cost, models, first-attempt approval, rework; a dash is "not measured / not judged", never 0% or 100%). Dispatches are priced from the default table in `src/llm/prices.ts`, or `PARITY_PRICES`; models without a price are listed, partly priced runs show a floor. The top tiles are the CLI's own calls only; `/api/usage` also collects new dispatches (throttled per migration directory) and reports `uncollected`. A feature whose newest calls (3 or more) were all empty or failed gets a red banner, and
  the `llm-features` item in `parity readiness` fails. An empty ledger answers `calls: 0` with null totals and every tile
  reads "sem dados" — never a 0. The desktop Overview adds two KPI tiles — *Achados abertos* (open
  queue cards by severity, `RUN_OVERVIEW.counts.findings`; null, shown as "sem dados", when the
  queue never held a card) and *LLM (CLI)* (opens Uso de LLM) — and the daily token bars under the
  tile row. The Pages tile reads "—" without a plan instead of 0%.
- **Coverage (#810).** A *Cobertura* KPI tile: share of plan pages covered on both sides, the
  covered / partial / never / waived counts and the score of record with its run id beside it (the score only means
  something over what was compared). No inventory reads "—" / "nada comparado", distinct from 0%.
  Below the tiles (and on the phone's Overview, under the go-live checklist) *Cobertura: a próxima
  fila* lists the uncovered pages with why (one side, missing viewports, never), each opening that
  page's worksheet (Quadro › Páginas; deep link `#lens=pages&page=<path>`), the waived pages apart
  with their reason, and the site-index routes never compared. Its rows come from
  `GET /api/coverage` (the `parity coverage --json` shape); the overview keeps counts only.

- **Queue card and PR state.** A queue card (`/api/card?name=<id>`) carries an additive `queue` block:
  the PR (link, state, title, +/- lines, files, CI, merge SHA), the gates (`gates[<pr>]`), the
  problem (the reason verbatim, its source, the files it names), what was done (commits matched by
  card id or PR number, the agent's closing note, deferred bits), the route (planned steps ran or
  not, latest `route-check`) and the runs (duration, ok, last-request tokens). Component cards are
  unchanged. `prState` (`open | draft | merged | closed | unknown`) comes from `gh pr view` against
  `migration.json` `target.repo` / `target.dir`, cached 2 minutes per PR; merged and closed are
  cached for good. A `gh` failure or timeout never throws: it answers the last known state, else
  `unknown`. The board never waits on `gh` (a cold cache answers `unknown` and refreshes in the
  background); `/api/card` waits up to about 4.5 s. Badge colours: open blue, draft grey, merged
  purple, closed-unmerged red, unknown outline; the tooltip reads "PR #58 · merged 31m ago".
- **Side by side → task.** Press *Annotate* and click an element on either side. The click
  resolves to a plan component: the nearest `[data-section]` / `[data-manifest-key]` whose type
  the plan knows (`liveType`, or the name the manifest key spells), else the deepest ancestor a
  component selector matches; a click on the candidate that resolves to nothing tries the
  prod counterpart; outside every component the task simply has none. A note card opens right
  where the click landed: the side, the selector, how the counterpart was found (highlighted on
  the other side) and the component. Type what should change and *Create task*: the card closes
  at once, and the task (component, page, selector, side, viewport) goes to the inbox with one PNG
  of both sides taken by `POST /api/shot` (headless browser, only the prod and cand hosts, saved
  as `.parity/hub-shots/s-<id>.png` and referenced in the inbox line). A failed shot still files
  the task.
- **Heatmap** (Side by side toolbar, beside *Annotate*; #1244, after #857). It lays the newest measured visual diff
  of the page and device over the *Site novo* pane, with a transparency slider. It follows the pane's scroll and
  takes no click: the site and *Annotate* work under it. It is always a past measurement, and the line under the
  toolbar says which one: when it was measured, the run, how much of the page differed, and the candidate's commit
  (the same "Medido em … · site novo no commit …" line as Cenários). The commit is known for a reading the hub took
  (*Medir agora*, which records it for every kind since #1244); a `parity run` started elsewhere says "commit do site
  novo não conhecido". When the preview in the pane serves another commit, the screen says the heatmap is of an
  earlier version. A page the run did not compare says so instead of a percentage. No measurement for the page and
  device says "Nada foi medido", never an empty overlay. It lines up only at the device's own width: with a custom
  width (`w`) it is not drawn, and the line says why. Opened from a component's card, it says the heatmap is the
  whole page's: the hub keeps no measurement of one component with its run and commit. Off by default and not in
  the URL; not shown inside an MCP host (no network there).
  Behind it, `GET /api/heatmap?page=<path>&viewport=mobile|tablet|desktop[&cand=<url>]`: the newest run, by the
  report's timestamp, among the migration's runs (`<output>/runs`, `<dir>/runs`) and the hub's readings
  (`<dir>/readings/runs`), whose `visualDiff.results` has a `heatmapPath` for that page and viewport; another page
  or viewport is never borrowed. It answers the PNG with `x-parity-run`, `x-parity-run-at`, `x-parity-pct-diff` (a
  fraction), `x-parity-verdict`, `x-parity-commit` (when recorded) and `x-parity-commit-now` (the commit of the
  preview at `cand`, matched by origin against `.parity/previews.json`, never fetched), each URI-encoded. The file
  is read only from that run's own `screenshots/`, by the basename of the stored path, which must look like
  `heatmap-*-diff.png`; its real path (symlinks resolved) must stay inside that directory, up to 40 MB. A `page`
  that is not a plain path or an unknown `viewport` is a 400; nothing measured is a 404 `nothing was measured for
  <page> (<viewport>)`. Scoped like every migration route: another organization's migration answers as one that
  does not exist.
- **Design.** A migration with `.parity/design/source.fig` gets a **Design** pane in Side by side: a frame
  picker over the file's top-level frames and the frame drawn from the file itself. It is a third pane beside
  prod and the candidate; with no production URL it stands in for prod ("The hub has no production URL or
  design file to compare against." only shows when there is neither). Behind it, `GET /api/design/pages` and
  `GET /api/design/frame?node=<id>&scale=<0.25-4>` (a PNG, cached under `.parity/design/renders/` and keyed by
  the file's mtime; `node` must look like a node id, anything else is a 400; the scale is lowered so the
  longest side stays within 4096 px, and the one used is in `x-parity-scale`). The frame picker lists the
  frames inside Sections, not the Sections. Hub token only: they read.
  A component's card shows its design render when the plan says `reference.designNode`. Inside an MCP host
  (no fetch) use the `DESIGN_*` tools instead.
- **`/lite`** — the earlier mobile-first page (the MCP App's fallback when the cockpit build is absent): run header (phase, stage, round and fix budget, score
  and the last few scores, the latest saved run's verdict), `coverage` in the overview data (plan pages /
  site-index routes / components covered, partial and unseen, with the latest score beside them; see
  `parity coverage` in cli.md), a **RUN STOPPED / STALE**
  alert, agents running, live events (SSE; bookkeeping types hidden unless you tick
  "include noise"), `rounds/*.md`, the hunter's findings, the queue and QA cards,
  parked questions with an answer form (one of the options, or your own text), and owner tasks with their status.
- **`/mcp`** — Streamable HTTP MCP endpoint. Every `parity mcp` tool, plus `RUN_OVERVIEW`,
  `EVENTS_TAIL`, `ROUNDS`, `HUNT`, `CARDS`, `QUESTIONS`, `ANSWER_QUESTION`, `TASK_ADD`,
  `TASK_LIST`, and the cockpit's reads `PLAN_OVERVIEW`, `COMPONENTS`, `COMPONENT_CARD`,
  `HUB_CONTEXT`, `SESSIONS`, `LLM_USAGE`, and the read-only `DESIGN_PAGES|NODE|SEARCH|TEXTS|TOKENS|RENDER` (the latter returns image
  content; see [mcp.md](./mcp.md)). `RUN_OVERVIEW` is linked to the MCP App view `ui://parity/hub` (the React
  cockpit, one file), so a host that renders MCP Apps shows it inline; others just get the JSON.

## Cenários (`?v=scenarios`)

Each automated environment scenario ([scenarios.md](./scenarios.md)), production and the new site side by side under
the same condition. Read from `report.json` `scenarioRun` by `GET /api/scenarios[?run=<id>]` (`src/hub/scenarios.ts`),
over the migration's output **and** `.parity/readings/`: the newest scenario pass on record, whoever took it. The list
of passes (`runs`, newest first) says when each was measured, who asked, whether it was a test from this screen, the
go-live's own pass or a `parity run --scenario`, and the commit the new site served when the hub started that preview
(`previews.json`); otherwise it says the commit is not known.

- **Testar agora** (admins; the web app only): the scenarios to test (by default every automated one that a check
  judges; `keyboard` and `a11y-tree` have no check yet, start unticked, and asked by name read as `não deu para
  julgar`: "só a abertura da página foi verificada"; each row also has **Testar só este**) and the page (default:
  the current milestone's pages, five at most, one of each page kind before a second of any; the ones left out are
  said). It is a third kind of measure-now, `scenarios`: `parity run --only scenarios --scenario <ids> --pages
  <pages> --flows none --vitals-pages 0 --llm none --output <.parity>/readings --json -`,
  with production and the candidate from the migration's record, never from the request. Ids are checked against the
  registry on the server: an unknown or device-only id is refused (400). Refused as any measure-now is: a page its
  loop holds, a machine with no room, another measurement running. **Production is live**: a golden run skips the
  scenario pass (prod was never captured under a scenario), so the recording cannot serve it, and the screen says so.
  A pass whose captures are all unreadable ends `inconclusive`; the run's own verdict is not read (one scenario feeds
  two checks, under `MIN_JUDGED`).
- **Four states, per scenario, for the page chosen:** `igual` only when both sides were captured, readable and judged
  with no finding; `diferente` with the findings of the `scenarios` checks, in Portuguese; `não deu para julgar` for
  every hole (captured on one side, unreadable, left unjudged, only inconclusive findings), with the reason in plain
  Portuguese; `não rodado` for a scenario the pass did not ask for. Nothing of these reads as ok but `igual`. Clicking
  the pair opens it large. Labels are the registry's; the id is secondary text.
- **A pass the hub asked for whose report cannot be read**, or a test that failed before leaving one, stays the
  latest word, said as unreadable, with every scenario `não rodado` (a test a person stopped is not listed): an
  older pass that reads is never shown in its place. A torn report nobody asked for as a scenario pass is not listed.
- Images come from `GET /api/scenarios/shot?run=<id>&file=<name>`, which serves only a file that run's `scenarioRun`
  lists, in the output or the readings.
- **The limit, on the screen:** the in-app scenarios (Instagram, Facebook, WhatsApp) reproduce the app's user agent
  and tracking parameters, not the real app's webview. The real app is the Checklist's "No aparelho" section
  (`inapp-instagram-app`, a device-only scenario).
- **Before go-live** the hub runs every automated scenario a check judges once per round, as a go-live source (`scenarios` in
  `src/hub/go-live-sources.ts`), on the milestone's pages (with no milestone, the pages the plan closed), into
  `readings/`. **Five pages at most** (`SCENARIO_MAX_PAGES`), picked across the plan's page kinds, one of each kind
  before a second of any; the pages left out are named in the reading's reason, and do not hold the go-live. It reads
  the run its own command printed (`run --json -`), never a test asked on this screen meanwhile. Its findings become cards through `parity qa file --source scenarios`, on the plan page of their pair
  key, with a `verify` that reruns the one scenario on that page; a cell it could not judge, with nothing found,
  holds the go-live as `inconclusive`, like any source that could not judge.
- **Só no aparelho** lists the device-only scenarios (VoiceOver, iOS Low Power Mode, the Instagram app on a phone).
- **Checklist** (`?v=scenarios&tab=checklist`): the QA checklist (`GET /api/qa/checklist`,
  [qa-checklist.md](./qa-checklist.md)). It shows items by section with the automated suggestion,
  device items with a QR code, and evidence (`GET /api/qa/checklist/evidence?file=`, only files an
  item lists). Recording is a cockpit write; on the hub the tab is read-only.

## Several migrations

```bash
parity hub --dir acme=/work/acme/target/.parity --dir /work/store-b/target/.parity --token $T
parity hub --config ~/.config/parity/hub.json --token $T     # also the default when no --dir is given
```

```json
[
  { "id": "acme", "name": "Acme", "dir": "/work/acme/target/.parity", "candUrl": "http://localhost:4311" },
  { "id": "sandbox", "name": "Store B (sandbox)", "url": "https://hub.example.net", "token": "<that hub's token>" }
]
```

**Machine health.** Every screen's header shows the machine the run is on as one chip, and only when it limits the
run (#1075): the worst of RAM available, swap used / total, CPU (1-minute load / cores) and free disk, or "máquina sem
folga" when no agent fits (`slots` of `parity capacity`); the title carries all four measures and what to do. Drawn from
`GET /api/capacity`, which now also carries `inputs` (the six measures, `null` = unreadable), `terms` and
`params` (the same thresholds `decideCapacity` used), polled every 15 s and measured at most every 10 s.
Alerts (`tone-warn` / `tone-bad`, the tooltip says why and what to do): swap only when above the threshold
AND RAM is short (high swap with RAM to spare is neutral: stale pages); disk below the reserve plus one
agent (clean worktrees and `parity-output`); load above the cores (bad from twice); RAM below the reserve
plus one agent. An unreadable measure alone limits nothing a person can act on and shows no chip (it is `?` in the
chip's title, never ok). Home, wizard and chat show
the hub host's machine; inside a migration, that migration's (a remote one answers with its own, an older
hub with nothing).

**Archiving.** An old migration (stopped for weeks, owner answered or abandoned) can stay in the file
with `"archived": true`. The hub then neither lists it nor reads its `.parity/` (the home list reads
every listed migration on each poll), but counts it: the home says "N migrações arquivadas fora da lista"
with a link that adds `?archived=1`, and `parity hub --include-archived` lists them as ordinary
migrations. `/m/<id>` keeps working, so a bookmark does not break. An archived entry whose directory
is gone is dropped, not an error. The list's per-migration overview is also reused for 15 s while none
of its state files changed.

`/` becomes a grid of migration cards, urgent first (stopped, then waiting on the owner, then
unreachable, paused, waiting, running): site, a mini phase stepper, phase and round, fix
budget, score and trend, run state with the reason, last event age, open questions, open owner
tasks. A card opens `/m/<id>/`, the same screens scoped to that migration (`/m/<id>/api/…`,
`/m/<id>/events`, `/m/<id>/proxy`, `/m/<id>/lite`). With one migration nothing changes: it is
served at `/` and the home is skipped.

A **remote** entry is another hub. This hub reads it only through its authenticated API
(`/api/hub`, `/api/context`, `/events`, the scoped read routes) and forwards the two writes
(`TASK_ADD`, `ANSWER_QUESTION`) and `/api/shot`; the remote decides what they do and keeps its
own inbox. The remote's token stays in this process (and in the config file): browsers
authenticate to THIS hub and never see it, and the cookie and `Origin` of the browser are not
forwarded. An unreachable remote is a card, not a hole.

MCP: `MIGRATIONS_LIST`, and every other tool takes `migration` (optional when the hub serves
one; with several and no id the call fails naming the ids). `RUN_OVERVIEW` with no id returns
the list, which is what the MCP App's first view shows.

## New migration (`/new`)

One screen (the home's **+ Nova migração**, or **+ Nova** in a migration's bar; on a hub with no migration it is
`/` itself, for whoever may start one), top to bottom:

1. **Qual loja?** One field. When the organization configured [its own list of stores](#the-organizations-list-of-stores-1068),
   those stores show first, under **Da sua lista**, as soon as the field has focus, and narrow as the person types;
   a list that failed is said in one quiet line under the field and nothing else changes. Typing a name lists matches from the site directories; picking one, pasting an address
   or pressing Enter runs `detect` at once and shows one line (platform, commerce, account, who owns login and
   checkout, sitemap URLs) with its evidence behind **detalhes**. An answer that arrives after the person changed
   the store is dropped. A failed read says why and asks for the platform. Below it, the current store's repository:
   empty is `codeAccess: "none"`, said in the summary; deco Fresh to deco TanStack requires it. **Não tem loja no
   ar?** switches to a Figma file.
2. **Para onde?** One card per registered target; the target equal to the store's platform says so. For a store read
   as VTEX IO the recommended FastStore target (`recommendFastStoreTarget`) comes selected, with its reason under the
   cards. No question is asked for it: an empty repository field means no store access, and access to the VTEX admin
   that nobody stated is not assumed, so that is `faststore-deco-file`; whoever has the access picks FastStore v4 with
   one click. A person's pick is never changed by a later read, and a failed read, or another platform, selects and
   recommends nothing.
3. **Como?** Presets over existing options, never a mode of their own (`PRESETS` in `cockpit/src/lib/wizard.ts`):

   | Preset | `scope.navigation` | `scope.rendering` | `scope.markup` | `source.design.mode` |
   | --- | --- | --- | --- | --- |
   | Igual ao atual (default) | `as-source` | `as-source` | `as-source` | — |
   | Igual, só que mais rápido | `decide` | `free` | `free` | — |
   | Redesign pelo Figma | `as-source` | `as-source` | `free` | `redesign` (`new-site` with no live store) |
   | Só otimizar, sem migrar | `as-source` | `free` | `free` | — |

   An option changed by hand shows **personalizado (n)** on the card, and choosing the card again resets it.
   **Só otimizar, sem migrar** is also a kind (`optimize`, [below](#an-optimize-run-1069)): it hides **Para onde?** and
   **Onde fica o código?** (the stack and the repository are the site's own), and the kind, commerce, CMS content,
   catalog and repository-creation options. It is offered only with the current store's repository and on a stack a
   target puts a store on (deco TanStack, FastStore); otherwise the card is shown disabled with what it needs.
4. **Onde fica o código?** A new repository (default; `create-repo:<owner>/<name>` is authorised by that name,
   prefilled as `repo-setup.md`'s documented default and editable) or a branch of an existing one (`target.repo`
   and `target.branch`, default `parity/migration`).
5. **Todas as opções**, closed, with how many differ from the preset: scope (kind, brand, commerce, navigation,
   rendering, markup, stage, content, catalog, milestone, page order), pace and budget, autonomy, accounts, and
   **Salvar rascunho** (the hub token only; `~/.config/parity/drafts/<name>.intake.json`). The kind is derived from
   source, target and design (`deriveKind`) and shown as a word; setting it here wins.
6. A sticky bar: the run in one or two sentences, the whole contract behind **ver tudo**, and **Começar migração**
   (**Começar otimização** for an optimize run).
   When something is missing the button says what and takes the person to it.

When the hub already knows a run cannot start (launching is off; with sign-in, no Claude or GitHub account for the
organization: `blocked` in `GET /api/intake/capabilities`), the top of the page says so with the link that solves
it. The machine shows one chip, only when it has no room for an agent now.

**Começar migração** is `POST /api/intake/launch` with `start: true`, which composes the three calls the hub
already had, with their checks and records:

| Step | Needs | Does |
| --- | --- | --- |
| Launch | the hub token **and** the admin token (`--admin-token` / `PARITY_HUB_ADMIN_TOKEN`, sent as `x-parity-admin`, never equal to the hub token); with sign-in, an admin of the organization | `launchMigration`: clones and writes `intake.json` with `autonomy.confirmedBy` = the request's person (with sign-in their email; without it `hub admin token`), never a name in the body. The migration appears in the home at once and is appended to `~/.config/parity/hub.json`. The hub conducts it (`conductor: "hub"`), with or without sign-in; only `"conductor": "plugin"` in the body starts the tmux session and types `/parity:migrate` (see "Who conducts a launch") |
| Confirm | — | `confirmContract`, as `POST /api/contract/confirm` does, by the same person. With `conductor: "plugin"` the confirmation is the intake's `confirmedBy`, as that path always recorded it |
| Start | — | the run loop's start, the same function as `POST /api/loop/run/start`: with sign-in on the organization's accounts, without it on the machine's logins. With `conductor: "plugin"`, the session typed `/parity:migrate` |

The launch's own refusals (no admin token, an invalid intake, no Claude account) are a 4xx and create nothing. A step
after it that fails (a contract item still open, the worker, the session not taking the command) answers 200 with
`started: false`, `step` (`contract` or `run`), `error` and, for an account, `fix: "accounts"`: the migration exists,
and the page opens its overview with that note, carried in the address (`?inicio=&motivo=&falta=`) and dropped once
read. A second launch of the same store while the first runs is refused
(409, `code: "launching"`). Without `start`, the launch is as it was (`confirmAs` from the body, no confirmation, no
start).

Without sign-in the admin token is asked once, in the bar, when the page does not have it, and not at all in the browser
that opened [the one-time address](#the-admins-browser-on-this-machine). The page reads the one the
chat or the settings left in the tab, and never writes it anywhere: the compared sites' panes share the hub's origin. `--launch-root` sets where
migrations are created (default `~/migrations`).

### The organization's list of stores (#1068)

A hub owner often keeps the stores they work with somewhere else: a CRM, a pipeline, a spreadsheet behind an
endpoint. An admin of the organization points the hub at it in **Configurações** (in **Credenciais** with sign-in,
in **Hub** without it), and the form offers those stores before anything is typed. It is off until configured, one
per organization, and nothing changes for a hub without one: `GET /api/store-source/rows` answers
`{"configured": false}` and no other route answers differently.

| Shape | The hub calls |
| --- | --- |
| `json` | `GET <url>` with `authorization: Bearer <credential>`; the answer is a JSON list of `{name, url, platform?, status?, logo?}` |
| `mcp` | the server at `<url>` over streamable HTTP (`initialize`, then `tools/call` of `tool` with the fixed `args`), with the same header; the tool's `structuredContent`, or its first text block as JSON |

Either can carry a field map (`list`, `name`, `url`, `platform`, `status`, `logo`; `a.b` for a field inside another),
because every source names them its own way: `{"list": "results", "name": "title", "url": "site.domain"}`. Without
`list` the answer is the list itself, or the only list in it.

| Route | Who | Does |
| --- | --- | --- |
| `GET /api/store-source/rows` | anyone of the organization (without sign-in, the hub token) | the rows, from a copy kept 5 minutes per organization (a failure, 30 s): `{configured: true, rows, error?}` |
| `GET /api/store-source` | an admin of the organization (without sign-in, the admin token) | the configuration, with `hasCredential` and never the credential |
| `PUT /api/store-source` | the same | saves `{enabled, shape, url, tool?, args?, map?, credential?}`, all or nothing. No `credential` keeps the stored one only while the address keeps its origin; `credential: null` drops it |
| `DELETE /api/store-source` | the same | removes the configuration and the credential |
| `POST /api/store-source/test` | the same | reads the saved source now: `{found, dropped, sample}` or `{found: 0, error}` |

What the hub enforces, in `src/server/store-source.ts`:

- **The address.** `https` only. A private, loopback or link-local address, as written or as resolved, and a
  `.local` name are refused, except on a hub without sign-in that listens on loopback, where `http` to loopback is also
  accepted. A redirect is followed only to the same origin and only for a GET. The resolve-then-fetch check leaves the
  DNS-rebinding window that the notifier also has.
- **The call.** 6 s for the whole read, at most 2 MB of answer and 1000 rows.
- **The credential** is sealed in the organizations' credential box (`<accounts>/.orgs/<sha256 of the org>/.store-source.json`;
  without sign-in `<accounts>/.store-source.json`) and leaves the hub only in that header. Errors are a fixed sentence
  (`HTTP 500`, `não respondeu em 6 s`, `a resposta não tem uma lista de lojas`…), never the upstream's text, which could
  echo it.
- **The rows are data.** Each address becomes an origin (a row with no public address is dropped and counted); name,
  platform and state become one line without control or direction characters, bounded to 120 and 40 characters. A row
  the person picks fills the store exactly as a typed one does, and starts the same reading; nothing else of the list
  reaches a run or an agent's prompt. `logo` is kept only as an `https` address and is not drawn: the hub's page loads
  no image from another origin.
- **Isolation.** The organization is the session's, never a value in the request: another organization's member reads
  `{"configured": false}`, the same bytes as a hub with no list, and its admin sees an empty configuration.

### Who conducts a launch (#907)

A launch is conducted by the hub's run loop, with sign-in or without, and needs neither tmux nor the plugin's
checkout. Before 1.0 a launch without sign-in started the plugin in tmux instead. What that path does and the run
loop does not:

| The plugin in tmux | The hub's run loop |
| --- | --- |
| merges an approved PR itself (behind its merge guard) | merges only where the contract says (`autonomy.merge: hub`, see "Who merges"); otherwise it parks a question, and a person merges |
| lands a PR stack (`stack-review`) | by hand: it parks what a person does and where the run goes next. The `catalog` phase is a step of the run |
| signs in, checks out and runs the break-it probes with an agent | walks the login and checkout flows in the round's closing `parity run`; walks a card's `checkout-test` up to the cart itself (below); asks a person for the probes, and for a card's own login test. The benchmark is a step of the go-live |
| keeps running when the hub restarts (tmux holds it) | is paused by a restart, and goes on from its record when someone presses Continue |
| is a terminal a person can type into mid-run | is steered through the parked questions, the contract and the board |

Because of the first two rows, the plugin stays a choice made by name: `"conductor": "plugin"` in the launch's body,
or `parity migrate new`, which still starts the tmux session. A migration the plugin already conducts stays with it:
the hub refuses to start the run loop while its pane lives ("One conductor", below), and nothing here moves it.

### The run contract, then discovery

After launch, the first screen says "Tudo pronto para começar" with the contract in a few sentences and **Começar**,
which confirms it and starts the run. Its **Detalhes** list the contract item by item: source and target,
scope (stage, milestones, page order, routes, PR and fix mode, content, catalog, board), budget and autonomy (the mode first), each value with where it comes from
(recorded, from the form, documented default, not set), and what still needs the owner. The owner confirms
it once (`POST /api/contract/confirm`, see "What it can change"); until then the run does not go on by
itself. `decisions` stays `owner` unless the form delegated it.

`navigation` (`as-source` | `decide`) and `rendering` (`as-source` | `free`) come from the form's `scope` and default to
`as-source`: the target navigates and renders as the source does. They are recorded in `autonomy.contract` on the
confirmation; a contract confirmed without them reads as `as-source`. `markup` (`as-source` | `free`) has no default: absent, there is no rule about the HTML.
With `as-source`, the porter and the fixer are told to keep production's HTML structure (elements, nesting, order,
headings, the ids and classes scripts read) as an aim, never with a script, wrapper or odd code added only to match
(`skills/dispatch/SKILL.md`, part `keep-markup`). `target.branch` from the form is recorded in `target.branch`, where
repo-setup reads it.

With the contract confirmed, discovery (`runDiscovery` in `src/hub/discovery.ts`) dispatches `scout` with
the instructions in `skills/dispatch/SKILL.md` (part `discovery`) and checks its `PARITY_RESULT` in code:

- recorded only where nothing is: `source` (prod URL, kind, live kind, repo, `confirmed`, what was searched
  and the evidence), `source.snapshot` taken by git from the source checkout, once; `siteProfile`;
  `milestones` (the form's, or scout's for a content scope; a commerce scope keeps the default purchase
  journey); `routes.json` through its own writer, only when there is none; `provenance`;
- an empty or partial answer is `failed` with its reason (no result line, a missing field, a directory that
  does not exist or is a target, a search that looked nowhere, a content scope with no milestone), and
  nothing is written;
- with no code access (the form's `codeAccess: none`, or `live-only` answered to the source question), scout is told
  to search nothing (part `discovery-no-code`, not `discovery-find`). An empty `searched` is then a valid answer:
  it is recorded with `source.notSearched`, which says why (#1078);
- the source gate is the owner's: a repository found where the form said there is no code, or no source
  found where the form said nothing, or one only scout named, is parked as a hard stop (`discovery: source`) and
  the run waits, without a second scout while the question is open. The answer settles the next discovery: the
  absolute path of a checkout on this machine, or `live-only`. The production address is only ever the owner's.

Each run ends with a `discovery-end {status, reason?, recorded?, kept?, question?, dispatch}` event (`question`: the one a `waiting` discovery parked, which the run loop waits for). The run loop calls it in the `discovery` phase ([migrate.md](migrate.md#a-whole-migrations-loop-srchubrun-loopts)).

### The run's spending ceiling (`budget.maxUsd`)

Optional, one number in dollars for the whole run: the form's **Teto de gasto (US$)**, next to the rounds and the
agents (empty = **sem teto**, the default), the intake's `budget.maxUsd`, or by hand,
`parity state merge budget --json '{"maxUsd": 80}' --dir <the migration's .parity>`. The contract shows it as
`max-usd`; unset is no ceiling, and the run is exactly what it was without one.

What counts is the model's cost at list price, read from the usage ledger as `parity cost` reads it (a subscription is
not billed per token, so on one this is what the tokens would cost, not a bill). A dispatch nobody can price (no line
in the ledger, or a model with no price) counts at its own `maxBudgetUsd`, and so does each dispatch still running.
A cost no ceiling bounds either (an agent start from before the field was recorded) is said as unknown, and the total
as a floor; unknown is never read as zero. Machine time is not in it.

It is checked in code before each new agent starts (`src/hub/run-ceiling.ts`): in `dispatch()`, in the door a remote
worker's task goes through, before the go-live's perf-optimizer, and in the run router before any step. At the
ceiling nothing new starts, the agents already running finish, and the run parks one hard stop, `run: budget.maxUsd`,
that says what was spent and on what (by agent type). Answer it with a new ceiling (`80`, `$80`, `US$ 80,50`): the run
writes it to `budget.maxUsd` (a `run-ceiling-set` event) and goes on from where it stood. `stop` leaves it stopped
until the ceiling is raised by hand. A ceiling below what was already spent is accepted and simply parks the run.
Raised by hand meanwhile, the question is answered for you (`resumed`, by `run-ceiling`).

**"Gasto e teto"**, on the overview and on Uso de LLM (web app only, `GET /api/ceiling`, read every 30 s because it
parses the event log): what was spent against the ceiling, at list price ("pelo menos" when it is a floor), the
agents running and the ones with no price said apart, at their maximum, **sem teto** when there is none. A log or a
state that cannot be read is said so, never shown as zero or as no ceiling. Reading it applies no answer and closes
no question. **"Mudar o teto"** is the admin's (`POST /api/ceiling {maxUsd}`, the admin token or an admin signed in):
it takes what the question's answer takes, shows the old and the new value, and logs the same `run-ceiling-set` with
`by`, who changed it. A value above what is spent closes the open question; one below is accepted, and the screen says
the run will stop and ask. It does not start a paused run (Retomar does), and it does not remove the ceiling.

Only the owner moves it: answering a question is owner-only for an agent, the dispatch policy refuses
`parity state … maxUsd`, and `parity state` refuses any change of `budget.maxUsd` with `PARITY_AGENT` set. The
contract's `decisions: delegated` does not decide it either.

**How far over it can go.** Each agent is let in only while what was spent, plus every running dispatch at its
maximum, is under the ceiling; that check and the agent's start happen in one step, so agents started together do not
pass on one reading. The run can still end above the ceiling by: the maximum of the last agent let in (it fit under
the ceiling when it started, and may use all of its own); what an agent spends past its own maximum on its last call
(Claude Code checks its budget after each call); parity's own LLM calls, which are counted but not stopped; and a cost
nobody can price that no maximum bounds. Two hubs on one migration each see the other's agents only once their start
is in the log.

### Starting the run in the hub (#965 e)

The first screen's button (Começar, Retomar) and the header's Pausar run the migration's run loop (`src/hub/run-loop.ts`) in the hub's own process,
as a page loop is run there, so that its dispatches can check the seal of a person's yes:

- `POST /m/<id>/api/loop/run/start` (an admin signed in, or without sign-in the admin token in `x-parity-admin`;
  `403` saying how to turn it on when the hub has neither): `202 {started}`; `409` with
  the reason when the contract is not confirmed as autonomous (`contractGate`'s words), the run loop already runs
  (its lease), a plugin session conducts the migration (below), or the organization has no Claude or GitHub
  credential (with `fix: "accounts"`: the first screen offers to connect one); `404` for another organization's migration. With sign-in it runs on the organization's credentials
  (`orgAccounts.forLoop`) and takes a yes only as a person's seal. Without sign-in it runs as `parity loop run
  --run` does in a terminal: on the machine's logins, and a yes is the answer's line in `questions.jsonl`.
- `POST /m/<id>/api/loop/run/pause`: ends the running step as the page loop's stop does; the run's record says
  where the next start goes on. A run started outside the hub (`parity loop run --run`) is stopped there.
- `GET /m/<id>/api/loop/run`: `{state, reason, since, until?, questions, by?, plugin, refusal, inHub}`, read from
  the events the loop writes and its lease. `state`: `idle`, `running`, `limit` (the usage limit, `until` when it
  is tried again), `waiting` (a person: `questions` are the open ones, or the contract), `paused` (paused, stopped
  by an answer, or with no end on record: its process died or the hub restarted), `done`, `failed`.

A restart of the hub ends its run loops (a crash leaves no end on record): nothing is lost, the screen says it is
paused, and the next start goes on from the record. The hub does not start it again by itself.

**A hub killed (SIGKILL, a crash, power).** The next start takes the run over at once: the lease and each page's
lease name the holder's pid and start time, and on the same machine a dead holder is free without waiting for any
timeout. What the dead hub left running (its agents, its `parity` children, their browsers, a build) is found by a
random mark the hub puts in its environment and records in the lease, and ended (SIGTERM, then SIGKILL), never by
name; the `orphans-ended` event lists the pids, or says the system cannot tell (macOS does not show the environment
of the programs it ships: a `git` in flight ends by itself). A chat or a cockpit task outlives the hub and is not
touched. A recording of production swapped in
when it died is finished, or the old one put back. A line of a `.jsonl` cut by the kill is cut off at the next
write and read past meanwhile; `migration.json` and the plan are written through a rename, so a kill leaves the old
file whole. An agent it had running counts in `budget.maxUsd` at its own ceiling (unknown when none was recorded).
A second hub started on the same migration refuses, naming the first and its pid. A laptop that sleeps punishes
nothing: on its own machine a live holder keeps its leases whatever the clock says, and an agent of the loop that
started it is never taken for a dead one. A page loop that waits for another holder's lease says whose, and until
when (`claim-wait`).

**One conductor.** A migration launched for the plugin is conducted by a Claude Code session; the hub tells them
apart by their marks. The run loop holds `.parity/run-loop.lock` while its process lives. A plugin session holds no
lease, but its Stop hook writes `pane.json` with the tmux pane it lives in. The hub refuses to start while that pane
exists, unless it is back at a shell, or is the hub's own terminal with nothing but the hub in it or a mark from before the hub started; in the
plugin, the dispatch guard (`hooks/delegation-guard.mjs`) denies every dispatch of the main thread, and the autonomy
Stop hook lets the session stop, while the run loop's lease names a live process. A plugin session in its first turn or
outside tmux has no mark, and agents it already dispatched go on: end it before the hub starts.

**A 0.x plugin and a 1.x CLI (#907).** From 1.0 the CLI refuses to run for a 0.x plugin session, before doing
anything, with one sentence: finish the migration with the 0.x CLI (`npm i -g @decocms/parity@0`), end the session
and continue it in the hub, or remove the plugin when there is no migration; it links [moving-to-1.0.md](./moving-to-1.0.md). The CLI knows it from the plugin's own `.claude-plugin/plugin.json`, under the root named by
`CLAUDE_PLUGIN_ROOT` (what Claude Code gives the plugin's hooks and whatever they spawn) or `PARITY_PLUGIN_ROOT` (what
the plugin's SessionStart hook, `hooks/plugin-env.mjs`, writes for the commands its agents run through the Bash tool,
where Claude Code gives nothing). Not refused: a person in a terminal (neither variable), an agent the hub dispatches
(its environment is an allow-list that carries neither), and the hub's own Claude sessions (its chat and its tasks:
`PARITY_HUB_SESSION`), which load whatever plugin the machine has when the CLI came from npm. A 0.x CLI changes nothing. A plugin older than `plugin-env.mjs` is seen only through its hooks.

**Taking over a plugin's `.parity/`.** The run goes on from the recorded phase, with the plugin's plan, cards,
gates, decisions, questions and `source.snapshot` as they are (`tests/hub/run-takeover.test.ts` holds one fixture
per phase). What it cannot read stops it with the reason instead of starting over: a `migration.json` or plan cut
off mid-write ends the run `failed`; a line of `questions.jsonl` that does not parse ends it `failed` too (it may be
an open question); a record with no `phase` that went past discovery (a plan, a round, a phase change on the log)
parks `run: phase` instead of running discovery again. The gates the hub
records for a PR replace the plugin's, which judged an earlier version of it; only the count `qaCycles` is kept. An unmatched `agent-start` younger than three hours is a live
agent and is waited for; an older one is a dead session's, and its card is worked again on the PR it left.

### The inventory, first and beside the setup (#1066)

Once the contract is confirmed, the run's first step is `runInventory` (`src/hub/inventory-step.ts`): `parity
inventory` of production (`intake.json` `site.prodUrl`, else `source.prodUrl` or the plan's URL), in the route
scope, written to `.parity/inventory.json`. The run loop starts it and does **not** wait for it: discovery and
the target repository's setup (they need only the contract) run while it reads; in `reconcile` the setup runs
before the plan for that, and `repo-setup` does not repeat it. The `plan` step needs it, and so do triage and
porting (`porting`, `migrate-script`, `build-green` and the fix loop's phases): there the router waits for it
(`wait step [inventory]`). A run whose plan is made already waits for nothing new and is not planned again. A loop that ends waits for it first, so its end is on record.

- `complete` and `partial` go on; a partial one says which bound stopped it and how many requests it left, in its
  end and in `inventory.json`. A migration from a design with no production is `skipped`, said.
- `failed` (nothing read, the structure of most pages not recognised, no URL) is tried once more; a second failure
  parks `run: inventory` with the last reason when the run reaches the plan, triage or porting, never earlier: the
  setup does not need it. A failed try keeps the last good `inventory.json`.
- After a try that wrote `inventory.json`, the apps nothing could classify (#1067, `docs/cli.md`) go into ONE
  question for the store (`q-inventory-apps-<n>`, judgement), not one per app; a question already open is left
  as it is. Under `autonomy.decisions: "delegated"` they are decided `port` instead, each a `decision` event and
  a `state.decisions` entry with `delegated: true`. The end carries `apps: {asked? | open? | decided? | error?}`.
- Each try ends with `inventory-end {status, reason, routes?, templates?, sections?, attention?, left?, apps?}`
  (`inventory-start {prod}` before it reads), and the router's decisions about it are in the step ledger like
  any step's. It makes no model call.

`GET /m/<id>/api/inventory` (and the `INVENTORY` tool) returns `{inventory, progress, apps}`: the inventory as written,
`parity inventory --progress`'s figures (`docs/cli.md`) and each app with its decision (`state: read | not-read |
no-inventory`, `apps[]` with `decision`, `by`, `why`, `how`, `excludes`, and `undecided`). `inventory: null` = never run;
`progress.measured: false` = not measured. A template no plan page stands for is in `progress.uncovered`: the
plan must cover the inventory. So the `plan` step asks the capture (`--pages`) for one page of each template in
the route scope; one left with no page (it did not load) is in `plan-end`'s `uncovered: [{template, page}]`.

### The plan

With the source gate settled, `runPlan` (`src/hub/plan-step.ts`) runs `parity capture` of the routes in scope
into `.parity/migrate/` and merges its plan into `.parity/migration-plan.json`:

- the capture is called with what discovery recorded: `--source` and `--source-kind` for a repository,
  `--source-kind live-only --no-source-hunt` when the owner said there is no code, `--routes` when there is a
  `routes.json`, and `--target` for the target's starter theme. A Figma source, or a source gate not settled,
  is `failed` with its reason;
- the plan is merged, never overwritten: decisions, `claim` and `closed` survive, also on pages and rows the
  new capture no longer sees;
- a capture with no page in scope is `failed`, and nothing is written;
- killed, it is called again: the capture resumes its cached phases and the merge reads both plans again;
- on a store whose platform declares its sections (VTEX IO's block tree), the rows are those sections
  (`src/migrate/declared-plan.ts`, see `docs/migrate.md`), and each page records `sections` (every one, with what
  it is) and `coverage`;
- **the plan is judged before it goes through** (`src/migrate/plan-judge.ts`). A page in scope is thin when its
  rows hold under 80% of its visual declared sections, or under 75% of its height at any viewport read with
  geometry; a page read with nothing visible is thin too, a page never measured is not judged. Thin pages park a
  `plan-thin` question listing each page, its share and the sections missing, and the step ends `waiting`:
  "redo" rebuilds the plan from what is on disk (offered only when the recording or a capture that read the
  declared sections is there), "continue" lets those pages through (the outcome's `thin` lists them), "stop" keeps
  the run there. An answer covers only the pages it was asked about.

The lines come from one real store read both ways: the detector's plan held at best 67% of a page's sections and
72% of its height; the plan of its declared sections held every section and at least 79% of the height, apart from
one page where most of the height is in nothing the store declares.

Each run ends with a `plan-end {status, reason?, pages?, carried?, keptUncaptured?, uncovered?, thin?, redone?,
questionId?}` event.

**"O plano", on the overview** (web app only, beside "Medir agora"): the judgement of the plan on record
(`GET /api/plan?judgement`: the thin pages in scope, each with its share and what is missing, and whether an agent
works) and **"Refazer o plano"**, admin only. It shows what a redo would change first (`POST
/api/plan/redo/preview`: rows added, kept, taken out as `vanished`, folded into another, rows before and after, thin
pages before and after), then applies it (`POST /api/plan/redo`, the admin token). Both run `parity plan redo` as
their own process: it reads every recorded page (from twenty seconds to a minute on a real store) and the hub keeps
answering. Refused while an agent holds a page or the porting loop runs. Each applied redo logs `plan-redone {by,
from, added, kept, removed, folded, reopened, rows}`.

### Production, recorded once (#1078)

After the plan and before porting, `runGolden` (`src/hub/golden-step.ts`, still in `reconcile`) records production
of every page of the plan in scope, with the closing run's flows, into `.parity/golden/`: what the page gate, the
page's measurement, the prompts (`golden_dir`) and the round's verification compare with, so a fix loop does not
hit production again. There is no candidate yet, so it is `parity run --record` of production against itself, on a
report folder that is dropped; it takes twice the captures.

It starts in `reconcile` once the plan went through, and runs in the background, as the inventory does: the target
repository, the template, the conventions, the workflows, the transpiler and the scaffold go on beside it, since none
of them reads it. Porting and the green build go on beside it too: a porter builds from the plan's capture, and the
batch is merged on the reviewer, the build and the target's gates, none of which reads the recording. Porting starts
beside it only where a computer has room (the hub's own by `machineCapacity`, or a joined one with room for a porter);
otherwise it waits for the recording's end and the wait says so. While it records, a porter's self check is "not yet:
production is being recorded" (`selfCheck.measured: false`), never live production in its place, and no preview is
built for it. Leaving the green build (and any other phase: an optimize run's baseline, an upgrade in place, the page
phases) waits for its end, so no page's gate, QA, heatmap, card pack or verification runs before it is in. The
transpiler's install and the scaffold's build ask the hub's capacity before they start beside it; with no room they
wait for it to end, and the wait says so. A hub killed under it starts it again (its `run-step-start` is on record,
its end is not), then goes on porting from porting's own record. The overview says both at once: "Gravando a loja
atual há … e, ao mesmo tempo, escrevendo os componentes das páginas", and that no page is compared before it ends.

- `recorded` says when it was taken (`recordedAt`) and names the pages it does not hold (`missing`). A page the
  recording does not hold (`state.golden.pages`), or one added to the plan later, is measured on live production.
- First it asks `parity ab-detect` whether production renders the same to every visitor, on one whole page (the
  home). Under a test, one variant is recorded when a cookie names it (`--prod-cookie`); else the recording says that
  production varies. A person's own pin in `.parityrc.json` wins, and nothing is asked. An answer that could not be
  read is said (`inconclusive`), and none of them stops the recording. It is in `state.golden.ab {verdict, page,
  cookie?}`: the cookie's name, never its value.
- It is recorded without the tag manager (`--block-tags`): the new site loads it only on the real address, so what it
  injects would be on one side only. Before that, `parity consent-detect` looks for the one entry that holds the consent
  (`docs/cli.md`), and the recording starts with it given (`--consent`) when it is proven; else the banner is clicked on
  each load, as before. What it found is `golden/consent.json` (`found`, `where`, `name`, `accept`, `reject`, or the
  `reason` it was not found), for who ports the banner. A failure never fails the recording. Every comparison with the
  recording takes these rules from it, with no flag. A page measured on live production instead has its tags.
- Then the recording's two loads of each page are compared with each other, offline, by the visual check
  (`measureProdVaries`, `src/migrate/prod-varies.ts`): where production differs from itself (#908). It is written
  beside the recording as `golden/prod-varies.json`, one entry per page × viewport: `steady` (the two loads matched),
  `varies` (its regions, in px of the recording's full-page screenshot), `unsteady` (its two heights differ, or its
  regions add up to more than a third of the page: `TOLERANCES.visual.prodVariesMaxShare`) or `unchecked` (with why),
  plus when and how it was seen and which variant the recording kept. A page with no entry is `unchecked`, never
  `steady`. A failed measurement never stops the recording.
- The same file holds, per page × viewport, `events`: the names and keys both loads pushed to `dataLayer` on load. The
  porter's brief lists them ("The events production pushes"), one page per kind among the pages the component
  is on, every kind for a shared one (the header). A port that starts before the recording ends, and a recording made
  before this, have no list; the page loop's measurement (`datalayer-on-load`, behaviour group) still files what is
  missing when the recording holds the events. `actions` is the same for what a visitor does on the page
  (`{action, events}`; `product-click`, `variant`, `buy`, `cart`), told in the brief in words ("when the buy button is
  pressed") and measured by `datalayer-on-action`. A recording from before it has none until production is recorded again.
- And it holds `findings` (#1264): what the checks other than the visual one say of production's two loads, each page by
  itself and offline, with the requests they make answered from the recording. One entry is `{check, id, page,
  severity, summary, details?, kind}`; `kind` is `both` (one load compared with itself has it too: a page missing from
  the sitemap) or `differs` (only the second load has it: a console error, a layout shift, an ad host). Findings of a
  flow are not in it, and in the visual group neither is what only the second load lacks. `findingsUnchecked` names
  the checks (`<check> on <page>`) whose requests the recording does not hold. `[]` is measured with nothing found; no
  `findings` is not measured, and a kept recording is then measured again.
- A run against the recording sets aside the same finding on the same page: out of the score, and listed with the
  reason in the report (`prodVaries.findings`, `docs/reports.md`). What counts as the same: word for word, with the
  candidate's own address read as production's and no number normalised. Three can also be "no worse": a console error
  by its text and HTTP status (never "Failed to load resource", which names no resource), a web vital no larger than production's
  second load, and a list (third-party hosts, pages missing from the sitemap) that is part of production's. Anything
  else, and every critical finding, counts. Only the hub's step writes the file: an agent may not write in `golden/`.
- `kept`: there was a recording already, and it is measured as above when it never was. A store that changed since
  gets a new one with `parity run --record` and `parity golden replace`.
- `failed` (nothing recorded, no page answered) installs nothing; two in a row park `run: golden`. The setup and
  porting go on meanwhile (what is written stays), and leaving the green build waits on the answer.
- A try that a pause ended (a person's, or the hub stopping) is no failure, for this step and every other one the run
  loop starts: the loop writes `run-step-paused {step, attempt}` after the step's own end, the router does not count
  it toward two in a row (`paused` in its state), and the setup says "a 1ª foi pausada após 10 min".

A run already past the plan is not sent back for one. Event: `golden-end {status, reason, recordedAt?, pages?,
missing?, ab?}`; the reason ends with how many page views vary, are unsteady or were not checked.

**Looking at it while it records.** The overview has a block "Loja atual: N de M páginas gravadas" (web app only, and
the recording's own row in the setup links to it): a small picture per page, desktop or phone, in the order they
arrived, and the pages of the plan not recorded yet. A click opens the page: its picture, in bands loaded as they
scroll into view, and the sections the plan found on it (a header and its menu first, a footer last), each with its
picture from the plan's capture and "aparece em N páginas". After the recording it reads the installed one. A
try that stopped keeps no picture, and the block says so instead of "nothing recorded yet". It reads file names only
(`src/hub/recorded.ts`): `run --record` writes each page's production picture (`visual-<path>-<viewport>-prod.png`)
long before its `context.json`, and the installed recording keeps the names behind a counter. Pictures are made small
by a streaming PNG reader (`src/engine/png-scale.ts`: no full decode, a thumbnail stops at the rows it needs), one at a
time, and kept under `.parity/migrate/recorded-view/` for the recording in use. Read only, behind the migration's
access; a page, viewport or section is looked up in the plan and the listing, never used as a path:

| Route | What |
| --- | --- |
| `GET /m/<id>/api/recorded` | `{state: recording \| installed \| none, recordedAt, total, pages: [{path, kind, viewports, at}], waiting, noise?}` (`noise`: production against itself, from `prod-varies.json`; absent = not measured) |
| `GET /m/<id>/api/recorded/page?path=` | `{viewports: {desktop?, mobile?: {bands, width, height}}, sections: [{name, role, scope, pages, shot}], planned, known}` |
| `GET /m/<id>/api/recorded/shot?path=&vp=&part=` | A JPEG: `part=thumb`, or the index of a band of 1,200 rows |
| `GET /m/<id>/api/recorded/section?name=` | A JPEG of the section's picture in the plan's capture |

What reads it:
- the porter's, the fixer's and QA's brief get `production_varies:` (one line per page: each viewport's answer, the
  regions, when it was seen, the reference variant), and the part `production-varies` (or `production-unsteady`) of
  `skills/dispatch/SKILL.md` when a region varies;
- a `parity run --golden` sets aside another image or other text (or the same kind of difference production showed
  there) that lies wholly
  inside a region that varies
  (`applyProdVariance`, `src/diff/expected-divergence.ts`): inconclusive, outside the score, counted in
  `report.prodVaries`. A `missing` element, anything critical, a finding only partly inside, and every finding of an
  unsteady or unchecked page still count;
- the pages screen says per page "varia em N regiões", "instável", "não variou entre duas cargas" or "não verificado
  se varia";
- `heatmap --golden` (the porter's and fixer's own check, and the hub's deterministic check of a fix) moves a finding the same rule explains into the
  viewport's `prodVaries.setAside`, in the frame's px (a component's crop is moved by its box × dpr), and a viewport
  left with nothing else is `inconclusive`, never `identical`: it asks for no correction and approves nothing
  (`docs/cli.md`, `--golden`);
- `parity replay` of a `run --golden --record` recording sets aside what the run did: the recording keeps the
  golden's reading;
- the triager gets `production_varies:` too, and does not see what the run set aside among the issues it cards
  from (`setAsideOn`, `src/migrate/page-score.ts`, reads `report.prodVaries`; nothing is decided again): the part
  `measured-set-aside` says how many, and their ids are inside the measurement's untrusted frame. The router's count
  of issues no card names leaves them out as well.

### What opens on a click, recorded open (#908)

The recording holds each page as it loads, so a side menu, the minicart, the search panel, a mega menu, filters on
a phone, a size guide or a modal are in it CLOSED: an empty shell (often a portal on `<body>`, pushed off-screen),
no text, no link. A plan row made of that shell gives the porter nothing, and two closed shells compare as
identical. So the golden step also runs `parity open-states record` (`docs/cli.md`) into the recording, before it is
adopted; a `kept` recording that has no `open-states.json` gets only that file, without its pages being recorded
again. The reason of `golden-end` ends with how many openings were recorded open, or why they were not. A failure
never fails the step: every reader then says "open states not recorded", never "none".

Then, in the plan (`src/migrate/open-states-plan.ts`, placed again after every recording, plan step and redo):
- a row whose element IS the opened panel is that opening (`opens: [{id, as: "panel"}]`);
- a panel covering 40% of the viewport, or holding 20 links over its levels, is a row of its own (`<kind>-open`,
  on the pages its trigger is on);
- anything smaller is a `part` of the row that holds its trigger;
- a row whose element at load has no text, link or image is `closedEmpty` ("só aparece depois de abrir").

What reads it:
- the porter's capture (`briefs/port-<row>.json`) carries `openStates` beside the closed capture, and the brief
  says so in `open_states:`;
- the author's self check gets `parity open-states compare --only <row>` as a step (a row that is only an opening,
  with no element at load, is measured by it alone);
- QA is told to run it, and that a heatmap of a closed drawer approves nothing;
- the page's gate compares the openings of the gated pages' rows against `gate-open-states.json`: one that was the
  same as production's at the baseline and is not now is a regression (exit 1); one not ported yet is reported and
  blocks nothing;
- the overview's "O que abre com um clique" (web app only, `GET /api/plan?openings`): how many openings the store
  has, how many are recorded open, ported and compared; per opening its row, what production shows per viewport,
  the port's verdict in plain words (what differs, why it matters, what comes next), and the pictures "fechado",
  "aberto na loja" and "aberto no novo site" (`/api/plan/component/shot?open=<id>&vp=&side=prod|cand`). An admin
  records the openings of a running migration from there (`POST /api/plan/openings`).

### The target repository, and the branch mode

`runTargetRepo` (`src/hub/target-repo.ts`) adopts the target repository or creates it, and puts the migration
on its own branch of it. Every `git` and `gh` call runs with the environment its caller hands in: the
organization's credential, never the hub's own.

- **Adopt:** the repository named by the form (`target.repo`), or by the contract. The checkout's `origin` must
  be that repository; a checkout the launcher only `git init`ed gets it as its `origin`.
- **Create:** a hard stop. It runs only when the contract names the repository (`create-repo:<owner>/<name>`
  in `autonomy.authorized`) or a person answered its parked question with `create`; otherwise the question is
  parked once (`repo-setup: create-repo:<owner>/<name>`) and the run waits. Always private, with a README so
  it has a first commit. A repository whose existence cannot be read is `failed`, never created.
- **The branch mode:** the migration lands on `target.branch` (default `parity/migration`), cut from the
  default branch on origin. Every task branches from it and opens its PR to it, and the default branch is
  never written by the run. Agents still push only their own task branch, and `gh pr merge` stays denied.
- **Preflight** (`targetPreflight`, also callable on its own): refused when the branch the run writes to is
  the default branch and is not protected (classic protection, or a ruleset with a pull-request rule), or when
  that cannot be read. With no `target.branch` on record, the run writes to the default branch.
- **Actions off** (`target.actions: "disabled"`, checked after the write). On a repository the run created it is
  automatic. On one that already existed it turns off somebody's workflows, so the contract has to name it
  (`disable-actions:<owner>/<name>` in `autonomy.authorized`) or the run waits, before its first push, for the
  answer to `repo-setup: disable-actions:<owner>/<name>`: `disable` or `keep on`. When it cannot be switched
  off, on either kind of repository, the run waits on the same question and pushes nothing: switched off by hand
  (it reads the state again), or `keep on`. **`conventions.packageManager`** from the lockfile of the
  migration branch, else the `packageManager` field; two lockfiles are asked, none is left unrecorded.

Values already on record are kept. Not here yet: the template copy and the starter theme, and
`conventions.rules` / `conventions.gates`. Each run ends with a `target-repo-end {status, reason?, ...}` event.

### Who merges (#1078)

The form's option *O hub mergeia sozinho quando revisão, QA e testes passam* is on in every preset and writes
`autonomy.merge: "hub"` in the intake; off is `"person"`. The confirmation records it with where, as
`autonomy.contract.merge`: `{ by: "hub", repo, base }`. The repository is the form's, or the one the contract
authorises creating (`create-repo:<owner>/<name>`); the base is `target.branch` (default `parity/migration`).
Nothing is read off a PR to decide where. The run screen shows it in the contract, as the `merge` item. A contract
confirmed before this setting has no `merge` key, and a person merges, as before.

Every step that ends in a PR asks one function, `hubMerge` (`src/hub/auto-merge.ts`): a page loop's `merge` step,
porting's batch PR, and the steps on the migration branch (`template-bootstrap`, `workflows`, the transpiler, the
scaffold). An agent never merges: `gh pr merge` stays denied by the dispatch policy. The hub merges only when all
of this holds, and otherwise parks the question a person answers, with the reason in it:

- **Where.** The PR's repository and base branch, read from GitHub right before the merge, are exactly the
  contract's (repository names compare without case, as on GitHub). In an existing repository only the
  migration's own branch is merged into: its default branch (recorded by repo-setup, and as GitHub names it) and
  `target.productionBranch`, when recorded, are refused even when the contract names them. A repository is the
  migration's own only by a recorded fact: the hub created it (`target-repo-created`), or the person ticked *Este
  repositório existe só para esta migração* (`target.migrationOnly`). An existing repository with no branch named
  gets `parity/migration` from repo-setup.
- **What was judged.** The last verdicts of review (`reviewer`), QA (`qa`, or `deterministic` when it passed),
  the build and every other step of the card's route, `route-check` included, are `ok`, all on one commit. Each
  verdict names its commit: a command's `step-start {sha}`, a judge's `judge-head {sha}`. A missing, inconclusive or
  older verdict refuses. The steps on the migration branch have a build and no review or QA, so a PR of theirs is
  refused with that reason, and a person merges it.
- **Steps the hub writes itself, on the default branch.** When the contract's base is the default branch of a
  repository that is the migration's own (created by the hub, or ticked), what the hub wrote itself is published as
  onto a migration branch: a plain push, never forced, and a `hub-pushed {what, repo, branch, sha}` event; no PR.
  These are `template-bootstrap` (the template copy), `workflows` (its files; the deployer's one edit there is the
  KV namespace id, which code checks before the hub commits it), `content-decofiles` and the scaffold's own fixes.
  Where something else wrote the code, the step goes the PR way and a person merges it: the scaffold once its
  `builder` ran, the transpiler and the framework upgrade (third-party scripts nobody reviews). A push the branch's
  protection refuses also goes the PR way, and the question says the push was refused. An existing repository's
  default branch is never pushed to: a PR and a person, as before.
- **Porting's batch.** Where the contract lets the hub merge, porting dispatches the `reviewer` on the batch PR's
  head, once per head, with what the page loop gives a card's reviewer (PR, head, conventions, gates, pages). A
  refusal sends the components whose landed file (or name) it names back to their porters, pending, with the
  reviewer's words in their next brief; their landings move the head, and the new head is reviewed. The second
  refusal of a batch, a refusal that names none of its components, or two reviews with no verdict on one head go to
  a person at the merge question, with that reason. An approval that carries a blocker (a reviewer that could not
  read the diff) judged nothing. The batch merges on review + build + the target's gates (the build step runs every
  gate), all on that head. QA is not in it, and said: QA cannot judge a component before its page exists. The
  caller names the pages it leaves QA to (`qaFollowsOn`), `hub-merged` carries `qa: "QA follows on the page"` and
  `pages`, and each of those pages' loops dispatches `qa` on the page (scope `page`, the candidate's URL) before it
  can stop at target; a refusal, or two attempts with no verdict, park `page <p>: QA after porting`. Only this caller
  drops QA, and only with pages named: a page loop's card still needs it. With a person merging, no reviewer is
  dispatched.
- **The PR now.** It is open, its head is that commit, GitHub says it merges cleanly, and no check is red or still
  running. Zero checks is not green: then the hub's own build on that head is what it stood on, and the event says so.
  A conflict is refused like the rest: the page loop and porting have no path that fixes one. Right after a push
  GitHub has not worked out mergeability yet and the checks the push started (a preview deploy, a CI) are pending:
  the hub reads the PR again every 30 s, up to 5 min while mergeability is unknown and 30 min while a check is
  pending (provisional bounds, `WAIT`), then refuses with that reason and the time waited. Every read compares the
  head again, so a push meanwhile is a refusal. Check runs and commit statuses are read page by page; when GitHub
  counts more than were read (`total_count`), the read fails and the merge is refused.
- **The merge** is `PUT /repos/<repo>/pulls/<n>/merge` with `sha` = that commit (squash): GitHub refuses it if the
  head moved meanwhile. Anything it could not read or GitHub refused is a refusal.

Each outcome is an event: `hub-merged {pr, repo, base, sha, verdicts: [{step, id}], ci}` or `merge-refused {pr,
what, reason}`. After a merge the page loop syncs the queue from GitHub and goes on; the next task is cut from the
new `origin/<target.branch>`. Agents are given nothing new.

### A page's components, measured after the page

When the page loop's `measure` has a reading of its page, the hub also measures the page's components
(`src/hub/page-components.ts`): `parity plan audit --page <path>` on the same candidate, with production from the
recording when it holds the page. So Componentes and Páginas show a current result during the run, and not only after
the verification of a whole round.

- **Which.** The ported rows (`partial`, `done`) of the page, and the globals, that were never measured, or that changed
  after `verified.at`: a PR of the page was merged, a merged card names the component, or a writer worked on it. What a QA
  said of a pull request is not a measurement. One that was `inconclusive` is tried again only after a change. With
  none, no process starts and no event is written.
- **Cost.** It starts no component after 3 minutes, and is stopped at 5. The ones left are measured after the page's next
  measurement, or by the round's verification. It runs beside the page's next step, one page at a time for the
  migration; only the end of the page's loop waits for it.
- **Room.** It starts only when the machine has room for it and one more agent, and it is stopped when a page loop's agent
  waits for a full machine. A run that is paused or stopped stops it.
- **The same commit.** It measures the commit the page was measured at. When the hub's preview is gone, or moves to
  another commit meanwhile, it does not start, or stops, and keeps what it had read.
- **Facts only.** It writes `verified` in the plan and one event, `page-components {page, commit?, outcome, asked,
  identical, differs, inconclusive, left, seconds, reason?}`, with `outcome` `measured`, `skipped`, `stopped` or `failed`.
  The router reads neither: a component that differs by a pixel opens no round, moves no status and holds no page that is
  at its target.

### The verification at the end of a round

`runVerification` (`src/hub/round-verify.ts`) is the measured part of a round's verification, in code. Over
every page of the active milestone (or of the plan, with none) it runs:

- the closing `parity run` with the flows `purchase-journey,plp,pdp,search`, against the golden when there
  is one. A flow a capability turned off is left out and listed as `excluded` with its reason, never passed.
  The run is declared the round's measurement (`source-run {source: "measure", runId}`) only when it compared
  every page on both sides. On a hosted candidate with the perf capability on, a run that judged no perf check
  still fails the round on a page below target, with perf in `unmeasured`; when nothing else fails, the round is
  `inconclusive`, the run is not declared, and the next call runs again;
- `parity plan audit` on the components of those pages (`qa/plan-audit-round-<n>.json`);
- readiness scoped to the milestone, judged on the round's items (cards, flows, components, coverage); the
  go-live items (qa-sweep, drift, the site index...) wait for go-live;
- the perf regression: the closing run's `web-vitals-*`, `cache-coverage` and `network-summary-delta`
  findings, each marked new or not against the last declared closing run that judged perf. Each one on a plan page becomes a
  card through `parity qa file` (`--source verify`) and the queue, behind the triager's proof gate.

It ends in one `verify-end` event: `passed`; `failed` with the pages below target (`fell`), the failing
items and the cards; or `inconclusive` with what was not measured. Each step writes `verify-step`, so a
verification killed midway goes on from its record without measuring or filing again; a passed or failed
round is final, an inconclusive one is measured again on the next call. `nextAfterVerification` says what
the run does next: advance, a new round for the pages that fell or got cards, or ask a person (nothing
measured, nothing to work on, or the fix-round budget spent).

`verifyRound` (`src/hub/round-hunt.ts`) runs that, then the hunt and the round summary:

- `hunter` is dispatched once per round with the instructions in `skills/dispatch/SKILL.md` (part `hunt`),
  the audit file and a deadline of `autonomy.contract.huntMinutes` (default 30; it is stopped five minutes
  after). `0` turns the hunt off, and the summary lists it as deferred, never as zero findings. Its answer is
  checked in code: `clean` having tested nothing, `findings` with no draft, or its own `inconclusive` is
  `inconclusive`. Its drafts on a plan page are filed like the triager's (`parity qa file --source hunt`,
  then the queue); one on no plan page is listed, not filed. Killed after it started, it is not dispatched
  again in that round: what it wrote is filed. It ends in a `hunt-end` event, with two exceptions that leave
  none, so the next call takes the hunt up: a run stopped before the hunter was dispatched (the resume hunts),
  and drafts `parity qa file` could not file (`hunt-unfiled`; the next call files the same file again, the
  hunter is not dispatched twice, and the round is never `advance` until they are filed).
- One `round-summary` event per round, written from these records without a model: score and run, the
  sources that ran and what each found, the audit and hunt counts, the cards opened, what was deferred, the
  next step and a few plain sentences.

A round whose measurement is inconclusive is not hunted and gets no summary: the run loop tries it once more,
then asks a person (`run: verification`).

The run loop calls `verifyRound` itself (see [migrate.md](migrate.md), "A whole migration's loop"): when every
page of the active milestone is closed, and once more at the end over what is left. A verification counts as
ended only with its `verify-end`, its `hunt-end` and its `round-summary`; a try without them was killed, and
runs again from its record.

### Measuring on demand (#907)

What `/parity:validate` and `/parity:cache-gap` did in the plugin. On the migration's first screen, **Medir agora**
takes one page of the plan or the current milestone (`activeMilestone`), and one of two commands (a third kind,
`scenarios`, is asked from the Cenários screen: see [Cenários](#cenários-vscenarios)):

- **Nota de paridade**: the page loop's own measurement (`planStep`'s `measure`, `src/hub/page-loop-steps.ts`),
  `parity run --cand <candidate> --pages <pages> --flows none --vitals-pages 0 --llm none`, against the recording
  when it holds every page asked, against production otherwise. A milestone is one run over its pages.
- **Cache da candidata**: `parity cache probe --url <candidate> --urls <pages> --json`. Its `verdict.score` is not a
  parity score, so only its findings are shown.

Both take the candidate from the migration's record (`candidateOf`), never from the request, and add one flag,
`--output <.parity>/readings`. That folder is the whole guarantee that a reading stays a reading: the page router's
`reading`, the round's closing run (round verification takes the newest run that was not there before it started)
and the score of record all look in the migration's output and in `.parity/runs/`, and a run asked by hand there
while the loop measures would be taken for the loop's own. Nothing changes the plan, a card or a verdict; the record
is two events, `measure-now-start {id, kind, scope, pages, by}` and `measure-now-end {id, kind, by, outcome, score?,
findings?, runId?, reason?}`, with `by` the signed-in person or `admin`.

It does not race the run. It is refused, with the reason, when a page asked is held by its page loop (the plan's
lease, as `claim-wait` reads it: who holds it), when the machine has no room (`parity capacity`, the check the page
loop waits on), or when another measurement of the migration runs in this hub. A refusal is said, never queued.

The screen shows the last five: when, which command, the pages, who asked, then the score and the number of
findings, or **não julgou** (a verdict that is missing or inconclusive, a probe cut short by its request ceiling or by
a deploy mid-probe), **falhou** (no report), **parada**. A start the hub never ended (a restart) reads as stopped.
While one runs it says **Medindo…** and offers **Parar**. **relatório** opens the run's report, rendered from
`report.json` on first open, served sandboxed, with its images inside it, so its scripts reach neither the hub nor the network (`GET
/api/measure-now/report/<id>/report.html`; the file is found from the reading's own end event, never from the path).
The control is in the web app only; the MCP app has no admin to send.

### Owner tasks in a run the hub drives

**A page the plan lacks.** When a measurement shows a link of the header or the footer that opens in production and
answers 404 or 410 on the candidate, and no page of the plan is that path, the run loop adds it as `pending`
(`src/hub/missing-pages.ts`, event `plan-page-added`) and works it like any other; its link waits for it meanwhile. No
question is asked: the contract's scope is `routes.json`, and a path outside it is not added. A page already in the plan,
`skipped` included, is left as it is. Not added either: a product when the plan has a product page, a sign-in page with
the login off, a file. The card of the link, when there is one, stays.

A task sent from Tarefas, Lado a lado, `TASK_ADD` or `parity task add` is taken by the run loop at a round boundary:
every page of the round closed, before its verification, or between the go-live's steps (`owner-tasks`,
`src/hub/owner-tasks.ts`). No model is asked. A comment, a message and a budget line are not tasks. An optimize run has
no page loop and takes none.

- **Its page**: the task's `page`, else the first page of the plan with its `component`. With neither, or a page that is
  not in the plan, is skipped, out of scope or marked done by hand, the task is `deferred` with what to do. A page is
  never guessed.
- **Its card**: filed through `parity qa file` and the queue, with the task's id, `from: "owner"` and high severity. It
  goes before the other cards of the page, and the limit of cards per round does not hold it. The text in full, the
  selector, side, viewport and screenshot are in its finding. The cards open a round on their pages, and a closed page
  is reopened; the `round-start` names them in `tasks`.
- **Who says it is done**: the card has no route, so it takes the full chain (fixer, build, reviewer, QA, merge), and
  the reviewer and the QA agent are told to hold it to the request (`skills/dispatch`, `owner-request`). `deterministic`
  never closes it: a heatmap does not read the request. When QA cannot tell twice, the card asks the owner.
- **Its end**: the merge of its PR closes the card and the task (`parity queue sync`). When there was nothing to change,
  and QA agreed, the task is `done` with that reason.
- **Once**: each task's `task-status` is its record. A try killed between the card and that event finds the card on the
  queue. Two tries in a row that could not file ask a person (`run: owner-tasks`), and the tasks keep waiting.

### The go-live list in a run the hub drives

Before each decision the run loop brings the go-live list in line with what it knows of production (`inventory.json`):
the QA checklist's `cutover` items with who does each, what proves it and whether it holds go-live, and the tag manager
as a card of the run on the plan's home page. It is bookkeeping with no decision of its own. The go-live screen shows the
list under *Lista de go-live*, apart from the scores, in `/api/readiness`'s `goLiveList`. Rules and defaults: `docs/qa-checklist.md`, "The go-live list (hub)".

### Bringing the source's changes in mid-run (#907)

What `/parity:reconcile` did in the plugin. Beside **Medir agora**, with the same gate (an admin: the role, or the
admin token), **Trazer mudanças da origem** reads what the source repository shipped since the cut, or since the last
reconciliation, and turns it into cards that the next round's page loops port with the agents that port any card.

It is the go-live's `drift` source, called from a second place (`readDrift` in `src/hub/go-live-sources.ts`):
`parity drift --json`, each changed file mapped to the plan component built from it, a card per component on the page
it is on, one question for the files no component is built from (the same question key as the go-live's; mid-run
its phase is `run`, and it says the run goes on meanwhile), and `source.reconciledTo` moved only when every changed
file is accounted for. `source.snapshot` is never written. Each caller starts where the other left off, so the
reading before go-live files none of these commits again.

The ask is an event, `drift-ask {id, by}`, so it outlives the hub. It is consumed once:

- **No run loop goes**: the hub reads it at once.
- **A run loop goes** (in this hub or as `parity loop run --run`): the screen says it waits for the round's end. The
  run router reads it as a step of the run (`drift-now`) at a round boundary: every page of the round closed, before
  the round's verification, or between the go-live's steps. While a run goes it is the one writer of cards and of
  `migration.json`, so the ask never races it. The spending ceiling stops it as it stops every step.
- An ask left waiting when the run ended (it waits on an answer, or was paused) is read by the next run, or at once
  when an admin clicks again: a second click gives back the waiting ask, never a second one.

Both consumers read under `.parity/drift-now.lock` and look for the ask's end again under it. The record is
`drift-now-start {id}` and `drift-now-end {id, round, reading}`; a try stopped midway writes no end, so the ask is
read again. A try killed after filing leaves its findings in `.parity/qa/drift-now-<id>/`: the next try puts those
open cards back on its record, or their round would never open.

Cards open a round on their pages through the same path as the go-live sources' cards: a page that is `done` is
reopened first, and the round's `round-start` carries `drift: [<id>…]` so no ask opens a second one. A verification
that sends pages back at the same time shares the round.

The screen shows the last five asks: **lendo a origem…**; **aguardando o fim da rodada**; **pedido guardado** (no run
goes: click again to read now); **nada mudou na origem**; **N cards em <pages>**, and whether their round opened;
**não deu para saber: <why>** (exit 2 of `parity drift`: no base, a failed fetch, a rewritten history; never "nothing
changed"); a question that waits for the owner, by id. A live-only source has no commits: the control is not offered,
and one line says why. The control is in the web app only.

### Recording production again (#1236)

Production is recorded once, in the setup, and kept. When that recording is wrong (an older one holds a cookie banner
over the page, which the recorder now accepts) or the store changed under a long migration, an admin asks for a new one
beside **Trazer mudanças da origem**, with the same gate: **Gravar a loja atual de novo**. Before the click the block says
what it does and what it does not: the pages are recorded again beside the recording in use, which is replaced only when
the new one ends with at least the same pages; every page is then measured again; no component is ported again and no
decision is lost. It also says how long the last recording took, from its start and end on the log.

The ask is an event, `golden-again-ask {id, by}`, taken once exactly as the source drift's (`src/hub/golden-again.ts`):
at once by the hub when no run loop goes (a paused run included); with one, by the run router as a step of the run
(`golden-again`) at a round boundary, every page of the round closed or between the go-live's steps. At that boundary no
page's agent is at work, so none reads the recording while it is swapped: the run waits for the recording. While the
hub records, **Medir agora** and the run's start are refused for that migration, for the same reason. Both consumers
take the ask under `.parity/golden-again.lock`. The record is `golden-again-start {id}` and `golden-again-end {id,
status, reason, …}`; the setup's `golden-start`/`golden-end` are not written, so the setup's step neither fails nor
starts over.

The new recording is made in a scratch folder of its own and adopted by `replaceGolden` (two renames) only when it holds
a page and at least as many of the plan's pages as the one in use. A recording that fails, or holds fewer pages, leaves
the old one in place, and the screen says **a gravação anterior continua em uso** with the reason (the pages it lost are
named). A recording that replaces the old one stamps `state.golden.replacedAt`.

What depends on the recording, and how each follows it:

| Reader | Follows the new recording |
| --- | --- |
| Recorded openings (`open-states`) and production against itself (`prod-varies`) | By itself: both are recorded into the new folder before it is adopted, and move with it. |
| Porters' facts and their cache (`port-facts.ts`) | By itself: the cache key holds the recording's `context.json` time. |
| A joined computer's copy (#1157) | By itself: its identity (`goldenId`) is the folder's and its context's inode, both new. A task already running keeps its own read-only copy; the next task fetches the new one. A container on the hub gets it in its task. |
| The page gate, the closing run, the measurements (`--golden`) | By itself: they read `.parity/golden` at each run. |
| A page's reading and score | Not by itself: a reading taken before `replacedAt` carries `beforeRecording: true`. The overview says "medida na gravação anterior da loja"; a milestone shows the number as not measured, and never at target; the readiness score item is unknown until the page is measured again; a run that compared every page before it is not the milestone's "together" run. A page loop that starts on such a reading measures the page before it triages it. |
| Closed pages and plan rows | Kept. A replaced recording opens a round with no page (`round-start` carries `golden: [<id>]`), whose verification measures every page of the milestone against the new recording: a page below target is sent back, the others stay closed. |
| `liveKind`, plan decisions, `as-is`/`upgrade` | Untouched: they are of the source and of people, not of production's pictures. |

### What the loop records about parity itself (#606)

When a page loop or the run loop ends, the hub reads its own record (`events.jsonl`) and writes to
`feedback.jsonl`, through the code of `parity feedback record` (agent `hub`), what that record says about
parity. Nothing is filed: `parity feedback file` stays an explicit act. Each signal is written once per
cause (its evidence starts with a `hub-signal:<hash>` marker that a resume finds), points at the events it
was read from (event numbers, step, card, commit, dispatch, question), and never quotes a step's output or a
gate's reason: those carry the store's pages, so a reason is only compared, by its fingerprint.

| Signal | Trigger | Read from |
| --- | --- | --- |
| `gate` or `deterministic` refused every attempt at a card (2+, each a new commit after a writer) for the same reason | `false-positive` | `step-stop` |
| `gate` or `deterministic` gave a pass and a refusal on one commit and one set of cards | `nondeterminism` | `step-start.sha` + `step-stop` |
| a parity command the loop ran (`command: "parity"`) ended `failed` | `broken-command` | `step-stop` |
| `qa` or `reviewer` refused a change that every `gate`/`deterministic` run since its last write passed | `missed-defect` | `review-verdict` |
| an agent declared a `probeGap` | `missing-command` | `agent-stop` |
| a `judgement` question parked after the contract was confirmed with `decisions: "delegated"` | `waited-for-human` | `question-parked` |
| the same delegated decision (what and why) 3 times — our number, #606 gives none | `repeated-decision` | `decision` |

Not derived, because nothing on disk records it: a finding a fixer judged not a defect, a pair inconclusive
although both sides answered, a slow command (no per-command budget exists), spend without output, rework, and a
measurement that drifted on an unchanged candidate. Agents still report those with `parity feedback record`.
`parity loop page|run` print how many were recorded, and `page-loop-end` / `run-loop-end` carry `feedback`.

### What agents find out, for the others (#1073)

A page loop and the porting loop give each agent what others found on this store that fits its task, and read what it
found from the end of its report. A finding reaches the next agent at once, on this machine or in a container,
marked as not proven; it becomes a lesson only when the change was merged, measured at the target and passed QA. The
rules are in [`docs/lessons.md`](../../../docs/lessons.md). The other steps (scaffold, discovery, conventions,
content, round checks) neither give nor take.

| Event | What it says |
| --- | --- |
| `lesson-proposed` | a finding, with the dispatch, role and card it came from |
| `lessons-given` | the ids a dispatch got; `known`: those whose signature it had to solve |
| `lessons-used` | the ids the agent said it `used`, or found `wrong` |
| `lesson-withdrawn` | a finding taken out by a person or by a reversed change |
| `lesson-learned` | a finding the record proved, now a lesson |
| `lesson-outcome` | a merged card: closed at first pass or not, and what its writers were given and used |

### What one card's agents already read and measured (#1081)

The agents of one card (triager, fixer, reviewer, QA, and each retry) used to start from nothing: on one card of a
real run they read the same 45 files 150 times and fetched one production address 32 times. A page loop now adds
"What this card already has" to each dispatch of a card. Code builds it from what code recorded. No model writes it,
and it calls no model. The files are under `.parity/card-packs/<card>/`, so a container worker gets them with the brief:

| What | Who gets it | Where |
| --- | --- | --- |
| the PR's diff and changed files at the exact head being judged (GitHub's compare, from where the PR left the base) | reviewer, security, QA, and a fixer sent back | `<sha>/diff.patch`, read once per head |
| the hub's own `gate` and `heatmap` output of that head, with the step that measured it | QA, a fixer sent back | `<sha>/<step>-<id>.json` |
| production's page out of the golden recording, per viewport: `server` (what the server sent) and `dom` | everyone but reviewer and security | `prod-<recording>/<viewport>.{server,dom}.html` |
| the candidate's served HTML at that head, fetched once by QA's dispatch | QA, a fixer sent back | `<sha>/cand.server.html` |
| the paths (never contents) of the files earlier dispatches of the card opened, most opened first | everyone | from their steps ledgers |

- **Independence.** A judge gets facts: the diff, the files and code's measurements. The fixer's notes and its self
  check never go in. A writer sees beside a file the finding that names it, marked as an agent's claim, and a judge
  does not see it. QA still judges on its own and may measure again, and says which numbers are its own.
- **Bounds.** The added text stays under 6,000 characters. What does not fit goes to `pack-<agent>.txt`, and the
  text names it. Everything in it is wrapped as untrusted data. Paths of the hub's disk are taken out of the saved
  measurements, which would otherwise ship a run's folder to a container.
- **Lifetime.** What depends on the head is kept by head commit and never invalidated. A card's folder is dropped
  when the card is done.
- **Measured by** `parity tools`: per card, the files read and the pages fetched by more than one of its agents.

### Workflows and previews

`runWorkflows` (`src/hub/workflows.ts`) is the `workflows` phase, on the migration branch, which has to be the
target's own tree (the target adapter in `src/migrate/targets/` says what that is). What needs no judgement is
code, in one commit: a deploy workflow the target must not have is removed (`tanstack-deco`: `deploy.yml`,
`preview.yml`, `sync-secrets.yml`), and `wrangler.jsonc`'s `name` and `vars.DECO_SITE_NAME` become the site's
slug, with every other byte kept. The slug is `target.site`, or the one `create-site:<slug>` the contract
authorises; with neither the step fails, it never makes one up. It never enables Actions and never runs
`wrangler deploy`. The commit is pushed before `deployer` is dispatched, since the control plane builds what is
on GitHub.

Like `template-bootstrap`, both this step and the transpiler work in a worktree of `origin/<target.branch>`
(`src/hub/branch-tree.ts`), removed at the end, and leave the checkout alone. What they commit goes out in one
plain push, a fast-forward of the migration branch. When the migration branch is the default branch, it goes to
a branch of the step's own (`parity/workflows`, `parity/transpile`) with a PR into it, and the step waits on a
`<phase>: merge <branch>` question until a person merged it. Nothing reviewed or QA'd that PR, so the hub's own
merge refuses it (see "Who merges") and the question says why. When an earlier attempt left
that branch behind, the step waits on the PR open from it, or, with none open, replaces that one branch
(`--force-with-lease` on the commit just read); no other branch is ever forced. A killed step leaves a worktree to
delete, never a dirty checkout, and the next run starts over.

Hosting follows `target.hosting`: `end` records a decision and dispatches nothing; `start` dispatches
`deployer` (part `hosting` of `skills/dispatch/SKILL.md`) with `approved: false`, and again with
`approved: true` only when `autonomy.authorized` holds `create-site:<slug>` or the owner answered `approve`
to the create question. Absent, the create is always parked. Its `PARITY_RESULT` is read against the phase
file's table: `not_connected` and `no_org` park a credential question, `needs_approval`, `app_not_installed`
and `name_taken` a hard stop (`workflows: hosting`, or `workflows: create-site:<slug>`), `preflight_failed`
and `error` fail, and any other status fails. `hosted` records `target.productionUrl` once, and also as
`parity.preview` when the migration branch is the default branch (the control plane deploys that branch there, so it
is the candidate's own deploy) and no candidate is recorded. Otherwise the run router parks `run: candidate` before
the first page; its answer is the candidate's absolute http(s) URL, which the run loop records as `parity.preview`
(a `candidate-recorded` event), or `retry` once someone recorded it. Nothing derives the address from a host or a port.
On both paths an address on one of production's hosts (the plan's, `source.prodUrl` or the site index's, with or
without `www.`) is never recorded as the candidate: every page would be compared with itself. Each run ends with
a `workflows-end {status, reason?, removed?, identity?, commit?, hosting?, productionUrl?, dispatchIds}` event.

`findPreview({dir, pr})` reads the PR's comments for the `deco-hosting` bot's preview URL: `found`, or
`not-there` with what was read, never a pass (`preview-check` event).

### Previews the hub serves itself

When nothing deploys the target (the adapter's `preview.hostDeploys` is false: `faststore-deco-file`, or
`tanstack-deco` while the control plane does not host it), the hub serves its previews (`src/hub/preview-run.ts`).
A target whose host deploys each push keeps using that deploy, read from GitHub as before.

- **One commit each.** A preview is a production build (never a dev server: the checks answer `inconclusive` on a
  dev render) of one commit, in a worktree of its own (`worktrees/preview-<key>`), on a loopback port the kernel
  picked. `.parity/previews.json` records its key, URL, the commit it serves, pid and directory; its log is
  `.parity/jobs/preview-<key>.log`.
- **What runs** comes from the target adapter and the checkout's `package.json` scripts: `<pm> install`,
  `<pm> run build`, then `next start --port <p> --hostname 127.0.0.1` (faststore-deco-file) or
  `vite preview --port <p> --strictPort --host 127.0.0.1` (tanstack-deco). A script the adapter does not
  recognise is a reason, never another command.
- **Two kinds.** The migration branch's preview is the candidate pages are measured on: recorded as
  `parity.preview` with `parity.previewSha` and `previewBy: "hub"` (a URL a person recorded is kept), served
  instead of asking `run: candidate` (and before it, by the nav-strategy step, whose cards name it), and rebuilt when the branch's head moves (after a merge). A task's preview
  (`task:<branch>`) is reserved for a porter or fixer as `cand_url`, served by its own `parity preview up` after each
  commit, and reused by the gate, the deterministic step, `checkout-test` and QA of the same commit; a later head rebuilds it on
  the same URL, never a second server. It is stopped when the task ends or parks.
- **Untrusted code.** Install, build and server run with the command environment of the target's own build step
  (an empty `HOME`, none of the hub's tokens), the server in its own process group. A server is stopped only when
  its recorded pid is alive AND runs in its recorded directory (`/proc` on Linux, `lsof` on macOS), never by name
  or port. The run loop closes every preview on record when it takes the run's lease (a dead holder's left-overs)
  and before it lets the lease go.
- **Bounded.** At most `budget.maxPreviews` (default 4) at once, and beside another task's only when `parity capacity` admits one more;
  readiness has a 120 s deadline. A refused start says why where the preview was needed.
- **A failed build or start** is the author's finding: the gate, deterministic, `checkout-test` or QA step of that commit ends
  `changes` with the log's end, as a failed deploy does.

Not covered yet: on a container worker the agent runs where the hub's registry and clone are not, so its
`parity preview up` finds no reserved key and its self check reports "not measured"; the gate, deterministic and QA
steps still get the hub's preview of the pushed head. macOS's `lsof` path is written, not exercised by the tests.

### The `checkout-test` step

The hub runs `parity buy` (`docs/cli.md`) on the PR's preview and on the migration's candidate, never on production.
A card of a product page walks that page; any other card walks its page's shelf, and the plan's first product page
when the page has no shelf.

- **ok**: the PR adds the SKU to the cart as the base does, on both viewports. The step's reason says that the
  checkout itself was not walked: a preview does not serve one.
- **changes**: the base adds to the cart and the PR, tried twice, does not. The fixer gets the viewport, the step
  and the element.
- **Anything else asks a person, once per commit**, with what was seen in the question: no buy button, out of
  stock, the base fails as well, a page that did not load, the two sides add in different ways or different SKUs, an
  error only the PR throws, no preview, no candidate. Their answer is the step's verdict, as before.

### The author's self check (#1078 gap 6)

A porter and a fixer measure their own component before handing over. The brief carries `cand_url` (the task's
preview), `preview_key` and `golden_dir`, and a `## Self check` section with the commands filled in by code
(`src/hub/self-check.ts`): `parity preview up`, then `parity heatmap --golden … --selector …` on the component
(mobile and desktop; prod cut from the recording, so only the candidate loads) and `parity probe … --console --text`
on each page it is on (up to six). Only where the component calls for it: `locate` (which element is it on each
side), `states` (the capture saw hover, focus or motion on it), `overlay` (it holds a minicart or search trigger),
`inventory` (it is on a listing or product page) and, for a porter, `bench` (no page of the candidate renders it
yet). `pair` is not offered: it reads production live, and `locate --golden` answers the same question from the
recording.

At most two corrections, then the author hands over with `selfCheck` in its `PARITY_RESULT` (`measured`,
`verdict`, `corrections`, `remaining`, `pages`). No preview, no recording or no selector: "not measured", never a
pass. It approves nothing: QA judges again on its own. The fixer starts from the finding that sent it back: the
deterministic step's reason is now the heatmap's findings and placement, not the JSON's tail.

The hub stores it with the work: `selfCheck` on the porter's `port-end` event, and a `self-check` event after each
fixer (`{id, agent, cards, page, round, component, on, measured, why?, corrections?, verdict?, remaining?, pages?}`).
With the existing `port-start`/`port-end` times, `agent-start`/`agent-stop`, the `llm-usage.jsonl` lines (tokens
by `dispatchId`) and the review and QA verdicts, minutes and tokens to approval, rounds and corrections are computed
per component.

**The A/B switch:** `"selfCheck": false` in `migration.json` turns it off for porters and fixers (no task preview,
and the brief says not to run it), so the same components can be ported both ways. The hub reads it; no form offers
it. QA, the gate and the deterministic step run either way.

### Typed tools for who ports and who fixes (#1225, pilot)

Off unless `"agentTools": true` is in `migration.json`; no form offers it. On, every second porter and fixer that has a
preview of its own gets three tools in place of the command lines it would write, and the other half works by the shell:

| Tool | Does | Takes |
| --- | --- | --- |
| `mcp__base__PROBE` | `parity probe --select` on production and on the task's preview | a page of the task, 1 to 5 elements, viewports |
| `mcp__visual__HEATMAP` | `parity heatmap` of the component (or the page) against the recording | a page of the task, the component's root, viewports |
| `mcp__base__DELIVER` | checks that all is committed and holds no secret's name, pushes the task's branch; for a fixer, opens its pull request or answers the open one | a title and a body (fixer), nothing (porter: the hub opens the batch's) |

The first word of an answer is the command's own (`same`, `different`, `could not judge`, `error`); then what differs,
the target in force (HEATMAP) and the file with everything, which is removed when the dispatch ends. `refused:` is
something the tool does not do. The code is the CLI's: each measurement is a process of this same `parity`.

**Which half** is the component's place in the plan plus its attempt (the page's, plus round and attempt, for a fixer):
neighbours differ, and a second attempt is in the other group. `agent-start` carries it (`tools: "mcp" | "shell"`; absent
= not in the pilot), and `parity tools` shows both side by side per role: dispatches, and per dispatch calls, refusals,
minutes and cost. Under 10 finished dispatches in either group, or any figure nobody could read, it says "not enough
data to compare", and it never names a winner.

**These run outside the agent's shell**, in the hub's process or the worker's, so an agent gives no address, folder,
flag or branch. Measurements run without the hub's credentials, started and writing in a folder made for that call. DELIVER
never gives git the settings of a repository the agent can write: it reads the commits through a bare repository of its own,
so a hook, filter, credential helper, ssh command or `insteadOf` planted there is never read, and it pushes the very
commit it checked. It never forces, and refuses the migration's branch, `main`, `master`, a worktree on another branch, and
a file with a secret's name in the worktree or in any commit.

**What stays in the shell:** `parity preview up`, because it builds and runs the agent's code, and that must stay where the
agent's sandbox is; and the commit, whose pre-commit hook is the target's own code.

**On a joined computer** PROBE and HEATMAP work as here. DELIVER is off there: that task's `origin` is a folder whose hooks
would run outside the sandbox, so the agent is told to push by the shell. Its tool calls stay on that computer, so they
are left out of the means, which print how many dispatches each was read for.

### The picture at the end of each task

When a `porter` or a `fixer` ends with a commit, the hub itself (not the agent) photographs the component on the new
site at that commit, mobile and desktop, before the task's preview stops (`src/hub/component-shot.ts`). The preview
is the task's own, reused when the agent already serves that commit, else built there (`ensurePreview`); a run whose
previews are deployed elsewhere is photographed on the commit's deploy. Production's side is cut from the recording
by the plan's selector; with no recording yet, the card shows the capture's picture and says so. Live production is
never loaded for it.

Which element: the agent names it in its `PARITY_RESULT` (`"component": {"selector", "page"}`; the page may be the
bench route). When absent or it matches nothing, production's selector, then `parity locate`'s finder by the
component's name (one element, never the first of several); still nothing, the whole page, with `target: "page"` and
`why: "not-found"`, never shown as the component.

Each attempt keeps its pictures: `<dir>/hub-shots/c-<dispatch>-<attempt>-<side>-<viewport>.jpg` (JPEG, one pixel per
CSS pixel, at most 2,400 px tall) and one `component-shot` event per side and viewport
(`{id, agent, component, attempt?, sha?, page, viewport, side, target?, from?, file?, why?, detail?}`, `id` = the
dispatch). A side with no picture says why in a code the web app words: `no-commit`, `no-branch`, `no-disk`,
`no-room`, `no-preview`, `build-failed`, `timeout`, `page-failed`, `no-recording`, `not-in-recording`, `no-selector`,
`error`. It waits at most about three minutes, build included, and failing to photograph never fails the task.

The board's card shows "Site atual" and "Site novo" (side by side on a phone's picture, one above the other on a
computer's), a Celular/Computador switch, when it was taken, by which agent and attempt, click to enlarge, and every
earlier attempt. With no picture, one sentence says why. The agent's session shows the same pair. "Fotografar agora"
(`POST /api/component-shot {component}`, **admin token**) takes it for a component that landed before this existed,
on the branch it is on now (the open batch's, else the migration's), answered at once with a `component-shot-start`
event. The pictures stay in `.parity`, served by `/hub-shots/c-*.jpg` behind the same gate and name check as the
saved shots. The MCP App loads no image and shows the card as before.

### Ver e testar: the component alive

A picture cannot say whether the menu opens or the newsletter takes an e-mail. On Componentes and on the board's card,
a component with something built (`done`, `partial`, or measured) has one action, "Ver e testar". It opens a
full-screen view of the new site running at the component's commit, interactive, beside the current store's
(`src/hub/component-live.ts`, `cockpit/src/components/hub-live.tsx`):

- widths Celular 390, Tablet 768, Computador 1440 and Livre (a number), each a frame of exactly that many CSS pixels
  scaled to fit; "Só o novo", "Lado a lado", "Sobrepor" (the new site over the current one, with an opacity bar) and "Heatmap" (one
  subtracted from the other by the browser, live: red differs, black is equal; a carousel on another slide is red too);
  Recarregar, "Abrir em outra aba" and, for an admin, Desligar.
- Which commit: the batch's branch when the component landed there, else its own port branch while it exists, else
  the migration's branch, at that branch's head on the remote.
- How it is mounted: when the target answers the bench route (`/__parity/bench`, `skills/knowledge/parity/bench-harness.md`)
  for this component, fed the props the port saved for it in the checkout's CMS blocks (`.deco/blocks/*.json`, the
  first section whose `__resolveType` names it), it is shown alone, with a Sozinho / Na página switch. Otherwise, and
  never with empty props, it is opened on the first page the plan has it on, walked down to the plan's selector and
  outlined, and the screen says which of the two it is and why. The deco Next template (`faststore-deco-file`) ships no
  bench route, so there it is the page.
- The current store's side is the hub's proxy of production (interactive), placed by the same selector, or the
  recorded picture from the card (`component-shot`, "Gravação"); the screen says which one it is.

It is one preview per migration (`previews.json` key `live`, kind `live`), built by `ensurePreview`. On the migration's
branch, the page loop's own preview at the same commit is used as is and never stopped from here. Starting it takes
an install and a build: the screen shows the step (separating the commit, installing, building, starting the server),
the time so far and how long the last one took, and the person may close it meanwhile. Two people on the same commit
share it; another commit is refused with who is looking at what, until that person leaves. The same person asking
again gets the newer commit. It stays up while a screen
polls `GET /api/live?looking=1` and five minutes after the last one, then stops by itself; stopping the hub stops it
too. The run loop's stop of left-over previews skips it, so it works while the run is paused.

Lado a lado uses the same server for a whole page: when nothing serves the migration's branch, or only a task's preview
is up, it says so and offers "Subir o site novo para ver" (`POST /api/live/start {"site": true}`). The picker names
that preview "site da migração" and opens it before any task's; a page none of whose components was ported says that it
does not exist on the new site yet.

It asks `parity capacity` like the agents' previews. With no room it says so and starts nothing; "Abrir quando houver
espaço" makes it wait and start when there is. It never takes an agent's place: an agent's preview that finds no
room (or the `budget.maxPreviews` limit reached) stops it, records `component-live {state:"stopped", why:"agent-needed"}`,
and the person's screen says an agent needed the room.

"Está certo" / "Tem um problema" sit at the bottom. A problem, with its comment, becomes what a comment on the card
becomes: a `kind: "comment"` line in `inbox.jsonl` for the component (`side: "cand"`, `viewport: "<width>px"`, the
plan's selector and page), its text ending with the width and the commit it was seen at. "Está certo" is recorded
only; neither approves anything in the QA's place. Both are a `component-live-said` event and a line in the card's
history.

Security: the preview runs code an agent wrote. It is framed only through the panes' own origin (`/api/pane`, signed
in or with the local admin's `*.localhost` address; see "The side by side with sign-in"), in a sandboxed iframe with
no top navigation and no referrer, so its scripts never share a window with the hub's session. A hub with neither (a
typed admin token) says so and does not frame it. `scrollTo` travels through the pane's grant to the proxy, which
walks the page to the selector. Starting, stopping and saying are admin-only; reading is for whoever sees the run. The
proxy allows the hub's own previews on record (`previews.json`, with a pid) beside production and the candidate.

### The transpiler

`runTranspile` (`src/hub/transpile.ts`) runs the pair's mechanical transpiler, where the target adapter
declares one (today `deco-fresh` → `tanstack-deco`: `deco-migrate` of the `@decocms/blocks-cli` pinned in
`BLOCKS_CLI_VERSION`, then `bun install` and `bun run generate`; the lockfile is committed with the tree), once, on the
migration branch. A pair without one ends `none` with `next: "porting"`. The tree it rewrites is the source at
the migration's cut: a branch with no code yet (a README, a licence, git files) first gets `git archive` of
`source.snapshot.sha` from `source.repo` as its own commit, never the working tree, the history or any
`.env*`. It refuses: a run already recorded, a plan with ported rows (`partial`, `done`, `vanished`
components; `code`, `done` pages), a branch that is already the target's tree, a branch that has other code,
and `target.dir` being the source repository. The command runs without `DECO_CONTROL_PLANE_TOKEN`, `DECO_ORG`,
`DECO_CONTROL_PLANE_URL` and `SUPABASE_ACCESS_TOKEN`, so it never creates the site nor writes its analytics
settings. `deco-migrate` names the site after its directory when `deno.json` has no `name`, so the worktree is
named after the site's slug (`target.site`, or the one `create-site:<slug>` the contract authorises), and with
none the step fails. Its output must be the target's tree, change something and carry no
`node_modules/`; it is one commit, pushed with the source's. Each run ends with a
`transpile-end {status, pair, reason?, transpiler?, commit?, produced?, findings?, next?, questionId?}` event; `waiting`
means its output is in a PR into the default branch, and the run after the merge ends `transpiled`. A non-zero
exit fails the step, except the one a command's entry declares as findings left for a person (`deco-migrate`'s 2:
its smoke test failed after it wrote the tree and `MIGRATION_REPORT.md`), and only with the target's tree and that
report there. That run goes on, records a `transpile-findings {command, exit, report, said}` event, and carries
the same `findings` on its end and in its commit message: it is `transpiled`, never a clean one.

### The content phase

`runContent` (`src/hub/content.ts`) runs the phase `content` (`phases/content.md`), between `build-green` and
`catalog`: the content a deco source keeps in its decofiles goes into the target's CMS through `cms-writer`, one
page per dispatch. It ends with a `content-end {status, reason?, written?, failed?, declined?, unsourced?, questionId?,
resetAt?}` event:

- `skipped` when `cms-content` is off (the intake's `scope.cmsContent: false`, or the capability) or the target keeps
  its content in the repository. Which targets have a separate CMS is the `cms` field of their entry in
  `src/migrate/targets/` (today only `faststore-v4`, with `vtex-cms`).
- `unsourced` when there is no source repository, or no page in scope has a decofile in `source-project.json`. The
  pages stay `code` and the run goes on; it is never `written`.
- Before any write: the contract authorises it by name (`cms-write` in `autonomy.authorized`), or the step parks one
  question (`content: cms-write`, answer `write` or `skip`). A missing `vtex-cms` credential, or a `parity cms whoami`
  that says a person must log in, parks one question (`content: cms login`) for the whole step.
- Then, once per migration: `parity cms export --branch main` recorded as `cms.snapshot`, and one branch recorded as
  `cms.branchId` (found by name when a run died before recording it, never `main`). Each page is a
  `content-dispatch` then a `content-page {page, status, reason, entry?, commit?, question?}` event. A page is
  `written` only when `parity cms status --branch` lists its entry as new or changed and the entry pulled from the
  branch is the page's: its slug is the page's path (a trailing slash, case and other locales aside) and it has the
  source's sections, as many of each (four shelves in the source and one in the entry is `has 1 of 4 Shelf`); otherwise
  it is `failed`, left `code` with the reason, and sent again once at most. A section counts as missing, or short, only
  when the target's `cms/faststore/pages/` declares one of that name for the content type and no mapping moved it; a
  section moved whole into one the target declares has to be in the entry under its new name. An entry with no section
  fails only when one of the source's sections is declared there, or the declaration cannot be read: a page whose
  sections all live outside it (a header in the global entry) is `written`. What could not be compared is in the
  event's `unchecked`: always the rendering, because `push` can check that only for published content (`rendered:
  null` on a branch), and the sections past the source's first 40 when its composition was cut. A written page keeps
  its status: the page loop's measurement closes it.
- A field split, renamed or dropped: with `decisions: delegated`, `cms-writer` writes the conservative mapping and each
  is a `decision` event with `delegated: true`; with `owner`, that page parks `content: mapping <page>` (answer
  `write` or `leave`) and the others go on, also when the agent wrote the mapping without waiting: the page is `held`,
  and the question says it is on the branch already, or, after an approved create, that the new entry is on `main`,
  empty, and how to delete it. A `leave` records the page `declined` with the entry it left. The step then ends
  `waiting` on it.
- A page with no entry in the CMS: `cms-writer` creates nothing and answers `no entry`, the page is `held`, and after
  the last page the step parks one question that lists them all (`content: create the missing entries`, answer `create`
  or `leave`). The CLI creates by copying an entry, and the copy is on `main` at once, empty and with no route, whatever
  `--branch` says. After a `create`, each page listed is sent again and may run `parity cms create` for its own slug.
- `limited`: the account's usage limit. The run router waits for the reset (or probes after 30 minutes), as it does
  for porting; it is never counted as a failure.

On a live VTEX IO store into `faststore-deco-file` (no source repository), the step writes the decofiles itself from
the capture's block tree (`src/hub/content-decofiles.ts`), naming the template's section keys
(`site/sections/BannerCarousel.tsx`, `ProductShelf`, `ProductDetails`, ...). Porting decides those keys first, from
the same code, so the porters register what the pages will name (#1078). At porting's start, `section-keys.ts`
writes onto each plan row the keys its content will use (`sectionKeys`), and records a `section-keys {rows, added,
unmapped, folded, props}` event. A porter is told the key to register (`register_as`), its file (`target_file`), and
the props the decofiles carry (`content_props`). Rows that are one key (a `hero` and a `banner` that are both the
carousel) are ported once, by the first one in porting order, and the others are `done` when it lands. A key some
page names that no row stands for, and that the target does not register, becomes a row of its own. A row that no key
maps keeps its own name (`sectionKeys: []`) and is an open item in `content-open.json`. Any other target or source is
left as it was.

When no row has `sectionKeys` (the live site's kind was not recorded, or is not VTEX IO), the components are in the
target under their own names and the step composes the pages from them instead (`src/hub/content-compose.ts`, described
in [migrate.md](migrate.md)).

Porters run in parallel on this target too: each registers its key in `.deco/index.ts` and `src/sdk/deco/sections.ts`
and runs `generate`, so any two touch the same three files. The hub lands both by code, keeping both sides' entries
and making `.deco/schema.gen.json` again on the merged tree before the gates judge it (see "Two ports on one registry"
in [migrate.md](migrate.md)); only a real conflict sends a port back.

Where each part of a page comes from, with no CMS and no repository: the texts, images and links are the props of each
block of the page's tree as production served it (`blocks.json`), in the tree's order, which is the order the inventory
reads the page's sections in. The header and the footer are read from the slots IO puts them in
(`$before_header.full`, `$after_footer`), once for the store. A row of the page that gives no section and holds nothing
this step can place is an item of `content-open.json` with its tree path and its app, never a silent gap; each slice's
run adds its pages' items to what earlier runs recorded about theirs. A porter's `app:` line names the app a row comes
from even when the capture named the row by its role: the CSS handles of its captured markup say which app drew it.

The step publishes nothing itself, but what keeps `cms-writer` off `main` is the tools, not the credential. The
organization's `VTEX_CMS_TOKEN` is account-wide, it is in the agent's environment, and nothing ties it to the branch. The
CLI refuses `main` without `--allow-main`; the agent is told never to pass it; and the dispatch policy holds a command
that would write live content, a `cms create --yes` nobody approved included, for the owner's approval (`cms-publish`).
The policy reads the text of shell commands: a script the agent writes to a file and then runs is not read.

### The framework-upgrade phase

`runFrameworkUpgrade` (`src/hub/framework-upgrade.ts`) runs the phase `framework-upgrade`
(`phases/framework-upgrade.md`): a deco TanStack site moved from `@decocms/blocks` 7 to 8 by the script
`decocms/blocks` ships. The run goes there after `repo-setup` when `state.kind` is `framework-upgrade`, and after
the first `build-green` of a deco TanStack target (one with a `frameworkMajor` in the registry); any other target goes
on to `content` with no question. The registry's major does not decide the fork: `tanstack-deco` declares 8, and the
deco-fresh transpiler emits a `@decocms/blocks` 7 tree. After an upgrade the run goes back to `build-green`, whose
gates then run on 8, and from there to `content`: an upgrade that went through is never run again. It ends with a
`framework-upgrade-end {status, reason?, builtMajor?, scriptRef?, commit?, cards?, deferred?, questionId?}` event:

- The major the migration branch's `package.json` declares for `@decocms/blocks` is recorded as
  `framework.builtMajor`. `skipped` when it is 8 or more (the run goes straight to `content`), or when the target is
  not a deco TanStack one. A major it cannot read (no `package.json`, no such dependency, a range with no digit such as
  `latest`) parks the question `framework-upgrade: major` and ends `waiting`: "upgrade" runs the script, "skip" goes on.
- On the migration branch, as the transpiler: the packages pinned in `DECO_V8_VERSIONS` as one commit (the v7
  `@decocms/apps-*` stay), then the script's output, unedited, as another; pushed together, or a PR into the default
  branch that a person merges (`waiting`). Its commands get no credential.
- The script is `decocms/blocks` at `blocks-v<installed @decocms/blocks version>`; `framework.scriptRef` (`tag@sha`)
  is recorded before it runs, and a resume that finds the tag moved fails instead of running another script.
  `--vtex-invoke` is the contract's `upgrade-vtex-invoke` (default `v8`).
- `upgraded`: the report is saved as `framework-upgrade-report.md`, and each item of its "Left to do (N)" is a queue
  card (`from: framework-upgrade`) with the phase file's route, in the page loop's step names: `fixer` + `build` for
  packages and scripts (`builder` is no page-loop writer), `porter` + `reviewer` for page setup, + `security` for
  invoke, `fixer` for the rest; every route carries `gate` and `deterministic`. Each card names a page of the plan,
  so that page's loop works it: the page its route file or URL path names, or the page that shows the component it
  names, else the plan's first page (a catch-all route serves every page, so it names none). A report whose count is
  not the number of items it lists fails the step, and nothing is pushed.
- `deferred` names what the step leaves: the v8 build gate is `build-green`'s, which the run goes back to; the TanStack versions (`parity deps`)
  and, with `upgrade-content: hosted`, the switch to hosted content (it needs the site token) are cards, the latter
  with a `decision` event (content stays bundled).
- Once per migration: an upgrade on record is never run again; a branch that already has `@decocms/compat-v7` (the
  PR merged) reads the saved report instead.

### An optimize run (#1069)

Kind `optimize` migrates nothing: a site (or a starter template) already on a supported stack is made faster in its
own repository. The intake has `source.repo` and the same `target.repo` (the schema refuses anything else); the work
lands on `target.branch`, `parity/optimize` by default (the contract's `target-branch`), cut from the default branch by
`repo-setup` with its usual checks, and goes back only through pull requests. The confirmation records
`state.kind: "optimize"`, which the router forks on. The contract item `optimize-pages` says what the baseline
measures: one page per template, between 3 and 8, phone and desktop, the perf optimization's 3 runs. The item
`optimize-budget` says where the rounds stop: Lighthouse performance 90 on every measured page and viewport, 5 rounds,
240 minutes, $20 (provisional, `OPTIMIZE_BUDGET` in `src/hub/optimize.ts`; `budget.optimize` in the state overrides
each number).

The phases: discovery, reconcile (the inventory beside it, the plan, production recorded once), `repo-setup`, then:

| Phase | Steps | What it does |
| --- | --- | --- |
| `baseline` | `conventions`, `baseline` | the repository's rules, then `runBaseline` (`src/hub/optimize.ts`): one example per inventory template, the most read first, filled up to the floor with more examples of the biggest ones, capped at the ceiling; one `parity vitals` run with Lighthouse on both viewports and production on both sides. Per page and viewport: Lighthouse performance, LCP, CLS, TBT (the long tasks' blocking time), transferred and JavaScript bytes, the gap between the two sides (the page's noise), and browser memory (`memory`, from `parity vitals --memory`: the JS heap after a forced garbage collection, DOM nodes and listeners, and their growth after leaving and coming back, each a median and spread over its own loads). A page with no Lighthouse score is listed in `notMeasured`, never a zero; nothing measured is `failed` |
| `optimization` | `perf-optimization`, once per round | the go-live's perf optimization (`go-live-perf.ts`) with these seams: one cause per round, the costliest opportunity no earlier round tried; the pages are the baseline's, and so are the opportunities until a round is kept; "before" is the candidate when one is recorded, else production, and after a kept round that round's deploy, measured again; each viewport is judged on its own (`<page> (<viewport>)`); and a gain beyond the noise is kept only when a `parity run` of the PR's deploy against the page before the RUN finds no critical or high difference (`visualChange`), else `changed`. Two tries of one round that ended nothing ask a person. See [the rounds](#the-rounds-of-an-optimize-run) |
| `final-measure` | `final-measure` | `runFinalMeasure`: production against the deploy of the last kept round (it holds every kept round before it) in one run, the same pages and viewports; nothing kept is `unchanged`, with the last round's reason (or the stop's, when no round ran), and times nothing. The record carries the `stop` and `rounds: {ended, kept}` |

Then `done`. The phase change out of `repo-setup` carries `notNeeded`: every phase that builds a new store
(template-bootstrap, workflows, transpile, migrate-script, porting, build-green, framework-upgrade, content, catalog),
nav-strategy, triage and go-live, each with why; the `phase-change` event keeps it, and the stepper shows them skipped.
Ends: `baseline-end {status: measured|failed, pages, viewports, runs, runId, vitalsDir, readings, spread, notMeasured}`,
`final-measure-end {status: measured|unchanged|failed, pr, url, runId, before, after, notMeasured, stop, rounds}`;
`perf-opt-end` gains `changed`, `after.url` and `visual`, and in an optimize run `round`, `cause`, `from` (the kept
deploy the round started from) and `costUsd`; `perf-opt-step` gains `round`. The repository's GitHub Actions question of `repo-setup` is asked as for any
existing repository: on a live site, the answer is usually "keep on".

#### The rounds of an optimize run

The phase `optimization` runs in the rounds the run loop already has (`step: round`, `round-start`, `state.round`);
there is no second loop. Each round's `perf-opt-step` and `perf-opt-end` carry its `round`, so a round never reads
another's steps (the first slice's records, with none, are round 0). After a round ends, the router decides, in this
order:

1. **A round that measured nothing** (`unmeasured`: no Lighthouse score on both sides, a deploy that failed) stops
   the rounds as `inconclusive`. It is none of the facts below and is said as such.
2. **A stop that is a fact**, written with its numbers on the phase change to `final-measure` (`stop: {kind, reason,
   numbers}`, `OptimizeStop`):
   - `target`: the lowest Lighthouse performance over the page-viewports measured (the last kept round's after, else
     the baseline) reaches the target, and every one of them has a score: with one in `notMeasured` the target is not
     known to be reached, and the rounds go on. The count is over the baseline's pages: one a kept round left out
     counts too, and so does one measured before that came back empty from the last kept round (its old score is of
     the page before the change; the next round measures it again). When all that is missing is pages the baseline
     could not measure on any viewport, no round will measure them: the run stops as `inconclusive`, with their names.
     A baseline at the target starts no round at all.
   - `exhausted`: the round found no cause left that no earlier round tried (`nothing` with no `cause`).
   - `no-gain`: the last two rounds both kept nothing (flat, worse, changed, an empty commit or a failed agent).
   - `rounds`, `time`, `money`: the budget's rounds ran; its minutes passed since the phase began (a wait for a merge
     counts); the rounds' agents cost its dollars (a dispatch the worker did not price counts at the agent's ceiling,
     `AGENT_LIMITS`, as porting counts one).
3. **Otherwise a kept round waits for its merge.** The next round is cut from the run's branch, so it builds on the
   last kept one only after that PR is merged there. The hub does not merge it (its own merge, `auto-merge.ts`, stands
   on a review, a QA and a build this step does not run): it parks `run: optimize merge r<N>`, answered `merged` or
   `stop` (`stop` is `kind: owner`). A round that kept nothing has nothing to merge.
4. Then the next round (`step: round`, on the baseline's pages).

No cause twice: a round dispatches only the costliest opportunity whose `id` no earlier round of the run dispatched,
kept or not. Earlier rounds' causes, with how each ended and what the hub measured, go into the agent's data as a
`tried` block. Each round has its own branch (`parity/perf-optimization`, then `-r1`, `-r2`…).

**Memory (#1069).** Every `parity vitals` of an optimize run (baseline, each round's before and after, the final
measurement) passes `--memory` (docs/cli.md, `parity vitals --memory`), and the page's `memory` rides next to its
score. Each page loads at least 5 more times per viewport and is left 4 times in each load, production included, so
the store's analytics may count those as page views. Memory is a cause and a guard, under the same rules as the score:

- A page-viewport whose memory grew beyond its noise after leaving and coming back is the cause `memory-leak` (one per
  run, like any cause id), ranked with Lighthouse's opportunities by bytes (its heap growth). The agent is told what a
  leak on a route change looks like.
- A `memory-leak` round is kept only when memory fell beyond the noise on some page-viewport and rose on none
  (`compareMemory`: the bands median ± spread do not overlap, and beyond `MEMORY_FLOOR`), the score fell on no page beyond its own
  noise, and the visual check passes. Memory moving inside the noise is `flat`; a side with no memory reading is
  `unmeasured`, never a gain.
- A score round whose memory rose beyond the noise is `worse`, not kept. When memory was not read on both sides (a
  run recorded before this, or every page inconclusive), a score round is judged on its score alone, as before, and
  its reason says memory was not judged.
- `perf-opt-end`'s `after` gains `memory` (`{"<page> (<viewport>)": {before, after}}`); the round card shows the heap
  in MB before and after next to the score. A run with none recorded goes on and draws as before.
- The stop `target` is still the Lighthouse score only: a leak on a site already at the target starts no round.

**The worker's memory is not measured.** Nothing local reads it: a Cloudflare Worker's memory is reported only by
Cloudflare (the dashboard's and the GraphQL analytics' memory by `scriptName`, with the account's token), `wrangler
dev` runs workerd without a per-request memory figure, and `wrangler tail` carries none. Measuring it would take the
account's analytics API (credentials the hub does not hold for a client's account) and a load against a deploy, or an
instrumented local workerd: neither exists in parity or the targets' tooling today.

"Before" for the score is where the last kept round left the page (its PR's deploy); the visual check always compares
with the page before the run, so small changes can't add up across rounds without anyone seeing them.

The overview draws each round as a round card (`roundSummaries` from the round's `perf-opt-end`: cause, outcome, PR,
each page and viewport before and after, the mean as the card's score and change), and why the rounds stopped above
them (`optimizeStop`).

Not in this slice (next): memory in the worker (see above), a scheduled run over the starter templates, and
PageSpeed's remote API as the ruler (`parity vitals --psi`).

### The client-notes phase

`runClientNotes` (`src/hub/client-notes.ts`) runs the phase `client-notes` (`phases/reconcile.md`, "client-notes"):
the comments the client left on the page cards of the Studio board, read with `parity plan notes --json`. Then the run
goes to `repo-setup`.

**When it is reached today:** a run the hub started never gets here. `reconcile` goes straight to `repo-setup`, and no
step of the hub puts pages on the board (only `parity plan board --board studio` writes `boardItemId`). It runs only
when the hub takes over a migration whose `phase` is already `client-notes`, and reads notes only if the plugin (or a
person) pushed its page cards before.

It ends with a `client-notes-end {status, reason, cards?, notes?, asked?, known?, posted?,
questionId?}` event:

- `skipped` when the contract's `board` is not `studio`, or no page of the plan has a card (`boardItemId`); no read
  is tried.
- `waiting` on one `hard-stop` question (`client-notes: studio`) when Studio refuses the read: "retry" reads again,
  "skip" skips the phase.
- `read`: each new note parks one `judgement` question for the owner, the note in its own field. Even under a delegated
  contract: `as-is` and `upgrade` are the owner's, and a delegation does not cover a client's request. The step
  changes no plan row and does not wait on these questions. A note whose question exists (blocks `client-notes: note
  <comment id> <hash of its text>`) is never asked again; a note edited since the last question about it is asked once
  more, and the question says it changed. No open note is said with the count of cards read; an output it cannot parse
  fails.
- Nothing is posted on the client's board (`posted: false`, and the reason says the acknowledgement was not posted):
  a person replies on the card.
- The note's text is only in the local question's `untrusted_client_note` (cut at 4000 characters, and `question`
  says so), never in `question`: the chat bot and the webhook do not send it, and it is in no event, reason or
  feedback record. The owner reads it, named as the client's words, with the question in the cockpit, the MCP App, the
  `/lite` page and `parity question list`. An agent gets it only under that name.

### The catalog phase

`runCatalog` (`src/hub/catalog.ts`) runs the phase `catalog` (`phases/catalog.md`), after `content` and before
`nav-strategy`: the product catalog moved to the target's commerce backend with `parity catalog`, in the target repo
(`.parity/catalog/<run>/`). It runs in sequence, as every step: the run waits for the load, which is a child process
of the step, stopped by its signal. Running it beside porting is a later optimisation. It ends with a `catalog-end
{status, reason, run?, differences?, questionId?, resetAt?}` event:

- `skipped` when `catalog` is off (the capability, or the intake's `scope.catalog: false`), no `target.commerce` is
  recorded, both sides run on one platform, or `parity catalog` has no source or target module for the pair. The
  source's platform is `source.commerce`, else read from `source.kind` (`vtex-io`, `faststore` are VTEX); a deco
  source is not guessed, and one `hard-stop` question (`catalog: source commerce`) asks it.
- Code runs every phase with a clear result: `extract`, `transform`, `plan`, `load --yes`, `verify`.
  `catalog-migrator` is dispatched once, with no shell and no store credential, to propose the mapping flags
  (`--from-color-spec`, `--from-size-spec`, `--from-group-spec`, `--from-style-ref-length`, `--to-max-images`) from
  the POC's files. A numeric flag's value must be a bare number of up to 4 digits and a spec flag's a non-empty name,
  or the mapping fails. A delegated contract logs each line as a `decision` event (`delegated: true`); otherwise one
  `judgement` question (`catalog: mapping <run>`) asks the owner: "apply" or "defaults".
- Nothing is written before the dry plan is recorded (`catalog-plan {run, hash, counts}`) and approved:
  `catalog-load:<run>` or `catalog-load:all` in `autonomy.authorized`, or "load" on the `hard-stop` question that
  shows the plan's creates, updates, skips and deletes. The question is keyed by the plan's hash (`catalog: load
  <run> <hash>`), so a plan that changed is asked again; the hash on disk is checked again before the write. The
  question says what cannot be undone: `parity catalog rollback` deletes only the records the load creates, and its
  updates and deletions are final, said first when there are any.
- A load that started is never planned again: the next try runs `load --resume` from its manifest. One writer per
  store is the catalog's own lock. The load may take up to 6 hours, the lock's TTL. A resumed load that fails again
  (a record the store keeps refusing), or a plan that changed after its load started, is one `hard-stop` question
  (`catalog: load stuck <run> #<n>`) with what the load wrote so far: "retry" resumes, "replan" starts a new run with
  the same mapping (what was written plans as skip, and the new plan is asked for approval again), "skip" ends
  `skipped` with the partial count. Only the owner answers "replan" or "skip".
- `verify` with `--storefront <candidate>` when one is recorded. A verify that read nothing back fails. Differences
  (records that differ, PDPs not 200) are one `hard-stop` question with their count: "accept" ends `loaded` with
  `differences` set, "retry" verifies again. A clean verify sets `catalog.verified`.
- A missing or refused store credential is one `hard-stop` question (`catalog: credential`) for the step. The
  credential's values are taken out of every reason, event and question.
- Not done yet: the delta sync until cutover, and feeding `redirects.json` into `pagePairs`.

### A Figma file as the source

**Design (Figma file)** is on the Site step (for a migration with no live site) and on Kind and code. Pick a
`.fig` (Figma: File > Save local copy): the browser streams it to the hub (`POST /api/intake/design`) with a
progress bar, the hub indexes it and the wizard lists the pages and frames it found. Pick the frames to
migrate (none = all) and say whether it is a new site or a redesign; both go into `source.design` of the
intake, and `prodUrl` is optional while a design is staged. "Also publish to the remote figma-file" is
offered when the hub host has `PARITY_FIGMA_MCP_TOKEN`; the hosted id goes into `source.design.remote`.

```
POST /api/intake/design?name=<slug>[&publish=1]
content-type: application/octet-stream      x-parity-admin: <admin token>      body = the .fig
-> { path, name, size, pages: [{ id, name, frames: [{ id, name, type, width, height }] }], published, publishError? }
```

Same gate as launching: the hub token **and** the admin token (403 without it, and uploading is off when no
admin token is configured). The body is never buffered: it streams to its own `<drafts>/<slug>.fig.<uuid>.part` (two uploads under
one slug never share a stream) and becomes `<slug>-<sha256:12>.fig` only after the first bytes are a zip or fig-kiwi (415 otherwise), the size stays under the cap
(413; `PARITY_HUB_MAX_DESIGN_MB`, default 2048, counted as bytes arrive, not as declared) and the file indexes
with at least one frame (422 otherwise, nothing left behind). The name carries the content hash, so the
`path` an upload returns (and the wizard keeps in the intake) holds that upload's bytes until launch: a
later upload under the same name is another file, never a replacement, and the same bytes twice are one
file. A bad upload never touches an earlier good one. Parts untouched for an hour (a crashed upload) are deleted when the hub starts. `Origin` is checked like every other route.
`publish=1` that cannot publish still keeps the upload and says why in `publishError`. Launching moves the
staged file into the new migration's `.parity/design/source.fig`.

Site search has two providers. **Fleet** (the deco sites the operator can see) is on only when the
hub host has `PARITY_FLEET_URL` and `PARITY_FLEET_TOKEN` (an MCP endpoint of the control plane,
tool `SITE_FLEET_LIST`); otherwise the wizard says it is off. **Web** is a guess: a typed URL or
hostname is normalised; a brand name probes `www.<brand>.com.br` and `www.<brand>.com` and offers
the hosts that answer with the page title, labelled as a guess.

## General chat (`/chat`)

The hub's own conversation, which belongs to no migration. Inside a migration, **Conversar** (top of the sidebar) and **Chat** (header) open a drawer on the right, over whatever screen is open. The drawer has two tabs:

- **Orquestrador**: this migration's orchestrator, the same conversation as in Sessões.
- **Hub**: this assistant.

`/chat` is the same assistant as a page, linked from the home grid. Use it for what you would otherwise open a terminal on the hub machine for:

- how all the migrations are going;
- a setup step;
- a task for one migration;
- a message for a running Claude Code orchestrator (it runs `parity task add --dir <dir> --to orchestrator`, which is refused when there is none);
- a question about one session or the migration, sent from Sessões (see "The composer" above).

How it works:

- **One Claude Code session for the hub.** Each message is one `claude -p` turn on that session (`--session-id` the first time, `--resume` after), so context carries across messages and hub restarts.
- **What it is told.** Every turn appends the hub's local migrations (name, id, `.parity` dir) and how to read their state to the system prompt.
- **Where it runs.** It runs in `$HOME` with the plugin loaded, at `PARITY_CHAT_MODEL` (default `PARITY_ORCHESTRATOR_MODEL`, then Opus).
- **Where it is stored.** Your message and the turn's stream-json go to `~/.config/parity/chat/stream.jsonl` (`chatDir` in the hub options), in order. The screen renders that file the way Sessões renders a transcript.

**Sending needs the admin token.** The session runs with bypassed permissions on the hub's machine, so it is a shell. Without `--admin-token`, the chat is read-only and says how to turn it on. Reading needs only the hub token.

One turn runs at a time: a message sent while it is answering gets 409.

## When the run needs you

A parked question stops the work it names until someone answers it, and on a live run they sat
for rounds with nobody aware. So the hub tells you in two places:

- **In the hub.** Every screen shows a bar ("2 perguntas esperando você", with a **Responder**
  button) and the tab title carries the count, `(2) parity`. **Avisar no navegador** turns on a
  browser notification for each new one.
- **Outside it.** `--notify-url <webhook>` (or `PARITY_HUB_NOTIFY_URL`) posts each NEW open
  question, and each run that goes `stopped`, to an incoming webhook. The body has `text`
  (Slack, Google Chat, Mattermost) and `content` (Discord). `--public-url` (or
  `PARITY_HUB_PUBLIC_URL`) adds a link to the migration. What was sent is kept in
  `~/.config/parity/notified.json`, so a restart does not resend. A post that fails is retried
  on the next minute's poll.

```bash
parity hub --dir lookbook=~/migrations/lookbook/target/.parity --notify-url "$SLACK_WEBHOOK" --public-url https://hub.example.com
```

### How a question reads (#908)

The run writes each question in English, for the routers, the CLI and the agents that read it back; that sentence
is the record and stays as it was written. The hub says it in Portuguese, the same words on the overview, the
question list, the chat bot, the alert webhook and the browser notification:

- **what stopped**, with the step by its screen name ("Gravação da loja atual parou"), and **why** in one sentence
  ("Falhou 2 vezes seguidas. Da última vez, o processo do parity caiu sem dizer por quê.");
- **what to do**, or "Não é nada do seu lado" when an answer is all it takes. A cause that is parity's own (out of
  memory, a crash with no message, our own tool's timeout) is said as such, with "Uma atualização do parity
  costuma resolver";
- **each answer by what it does**: "Tentar de novo", "Parar a migração", "Refazer a partir da loja no ar", with
  one line on what it causes. The value sent is still the option (`retry`, `stop`, `from-capture`). A fixed option
  answers in one click; "Parar a migração" asks to confirm. Free text comes first where it is the real answer (the
  new site's URL, the source's path, a new ceiling), and is one link away elsewhere;
- **Detalhes técnicos**: the question as written, its id and what it blocks.

Every writer of `questions.jsonl` names the question's shape (`code`, additive on the line) and, where it has them,
`cause: {step, count, reason}`. `QUESTIONS` returns the words beside each question (`words`), so the MCP App and an
agent in the chat get them too. A line written before `code` is read by what it blocks; a shape with no words is
shown as written. `src/hub/question-words.ts` has one entry per shape, and `tests/hub/question-words.test.ts`
counts them against the park sites in the source. A setup step that failed says on its line whether the run tries it
again ("o processo do parity caiu; vai tentar de novo") or waits for an answer.

### The parity bot in deco.chat

A deco.chat **channel bot** is the two-way version of the webhook: each migration gets one thread in
the team's room, the bot posts there, and a reply answers.

**Connecting it** is one tab on the settings page, **deco.chat** (`/settings#chat`), in the order it has
to be done. The tab opens with where the bot stands (**Conectado**, **Não testado**, **Incompleto** with
the step that is missing, or **Com erro** with the room's last refusal in words), then:

1. **Sala.** Paste the room's link (`https://<host>/b/<room>`). The hub derives `chatUrl` (the origin)
   and `chatRoom` (the id) from it (`PUT /api/hub-settings/chat-room {link}`, admin token) and the page
   says which room it understood. Only `https` links are taken: the bot token travels to that host.
2. **Instalar o bot.** The address to paste in deco.chat's "Adicionar bot", `<publicUrl>/api/chat/bot`
   (any `/m/<id>/` prefix works too: the route is hub-wide), with a copy button and the suggested name
   `parity`. If `publicUrl` is not set it is asked for here, prefilled with the page's origin unless that
   is loopback. If the hub sits behind Cloudflare Access, that path needs a bypass policy: deco.chat
   cannot present a login, the signature is its credential.
3. **Colar o que o deco.chat mostrou.** `chatBotId`, `chatBotToken`, `chatSigningSecret`. deco.chat shows
   the token and the secret once; they are write-only here.
4. **Testar.** `POST /api/hub-settings/test-chat` posts one line in a test thread (fixed `client_id` per
   day, so pressing it twice posts once). A refusal comes back in words (401 wrong token, 403 no
   permission in the room, 404 bot not installed in this room, no answer = wrong address or deco.chat
   down) and the outcome is kept in `chat-bot.json` as `lastCheck`. That proves **hub → deco.chat** only;
   for the other direction the page asks the owner to click "Testar" on the bot in the room, and shows
   when the hub last received a correctly signed delivery (`lastInboundAt`).
5. **Quem marcar.** Per migration, the `@handle`s the bot mentions (`migration.json` → `chat.mention`;
   the thread it opened is kept in `chat.thread`). With sign-in, an admin of the organization sets this
   for its own migrations; steps 1–4 are the operator's. `chat.allow` lists, beyond `mention`, who may
   `retomar` the run (`PUT /api/hub-chat/<id>` with `{allow: [handle]}`, or edit `migration.json`).

"Conectado" needs steps 1–3 filled **and** a passing test **and** no refusal newer than that test.
Anything unknown (no test yet, an older hub) reads "Não testado", never connected. Changing the room,
the bot id, the token, the secret or `publicUrl` forgets `lastCheck` and the last refusal and lifts the
ten-minute backoff, so the new values are tried at once. A value that came by flag or env shows as
read-only with where it came from.

Changing the **room** starts over in the new one: each migration opens a new thread there and its open
questions are posted again (a reply in the old room finds nothing). With several organizations on one hub
the tab says **Desligado**: the room is one for the whole hub, so nothing is posted to it.

- **Out.** The first alert of a migration posts "Migração <name>" in the room's main line and opens
  the thread from it. A new open question, an approval (a `hard-stop` question) and a stop go in the
  thread, mentioning the people. Everything one migration has to say in one poll is **one numbered
  post**: deco.chat pauses a thread after six agent lines in a row, and a bot counts as one. A 409 or
  a 429 (`Retry-After`) is waited out and nothing is marked sent; a migration posts at most 12 times an
  hour. An answer given in the hub or the CLI adds one "Respondida por X via hub" line under it.
- **In.** `POST /api/chat/bot` (also under `/m/<id>/`) is outside the hub token: the signature
  (`X-Deco-Signature`, `v1=` HMAC of `v1:<timestamp>:<body>`), a timestamp within 5 minutes and an unseen
  `event_id` of the signed body (a delivery-id header that disagrees is a 401) are the credential. The answer is a 200 first; the ack (`doing`, `done`) and the
  reply line come after, and a failed ack never undoes a recorded answer. Any member of the room may
  answer; the person's display name is recorded as `by`, `via` is `chat`.
- **What a reply can say.** The text is untrusted data and never reaches an agent: only the number or
  the exact text of one of the question's `options`, or, on a `hard-stop` without options, `aprovar` /
  `negar: <motivo>` (stored as `aprovado` / `negado`; the reason goes to `note`, capped). In a numbered
  post, one line per question: `1: aprovar`, `2: opção B`. Anything else gets "responda pelo hub" and
  changes nothing, as does a reply to a line that is not a question. Only a person's line answers.
- A reply to a line of a migration this hub does not hold (a remote one) gets a 200 and nothing else; a reply to one of the bot's own non-question lines (a note, the opener) is ignored, except inside a migration's thread (next section).

#### Talking to a migration

A line to the bot **inside a migration's thread** (a mention, or a reply to any line of the bot's that
is not a question) belongs to that migration. A mention **in the room's main line** that names a
migration by id or name ("@parity acme como está?") belongs to it too and is answered in *its*
thread, which is opened ("Migração <name>") when it does not exist yet. A main-line mention that names
none gets one line listing the migrations and how to address one, and writes nothing. A reply to a
question line still answers the question. What the person said is one of:

- **Status** (`status`, `como está`, `como tá`; the whole line, so "status do checkout não funciona"
  is not one): answered at once, no LLM, from the files: run state, plan rows by status, open
  questions, last event, the score of record, plus the hub link. A field with no data is left out or
  says "sem dados", never a zero. The account in use is not shown: the hub's pool records leases per
  machine, not per migration.
- **`retomar` / `resume`**: does what the hub already does for a stopped session, `wakeSession` (types
  `/parity:resume` into the idle tmux pane; a run paused on a usage limit also resumes by itself).
  Only handles in `chat.mention` or `chat.allow` may; the decision uses the event's `from.handle` and
  never the display name (anyone can type a name). An event without a handle, or a handle not listed,
  gets "Só @a, @b podem retomar" and nothing is woken.
- **Anything else** goes to the agent: one `inbox.jsonl` line `{kind: "message", to: "orchestrator",
  via: "chat", from: "owner", untrusted_by: <display name>, text, chatMessage: <line id>}` (a message,
  never a card). The orchestrator reads it wrapped as untrusted data to *answer*, and replies with
  `parity chat say "<answer>" --reply-to <chatMessage>`. The bot acks the line `doing` and replies at
  once ("Recebi — o agente responde aqui quando terminar o passo atual"), or says the run is
  paused / stopped / done and how to resume. A bare "valeu" / "ok" is ignored.
- **When the hub drives the run** (no Claude Code session), `retomar` starts it as the button on the overview does,
  with the same refusals, said in the thread. Free text is not stored: nobody would read it, and the reply says so
  and links the hub (#1256).
- **A new migration** cannot be started from the chat: the reply points to the hub wizard.

`parity chat say <text> [--reply-to <messageId>] [--hub <url>] [--token <hubToken>]` posts through the
hub's `POST /api/chat/say` (behind the hub token; `PARITY_HUB_URL`, default `http://127.0.0.1:4400`, and
`PARITY_HUB_TOKEN`). The bot token never leaves the hub. Each event gets one post (the thread pause
rule above), and the existing per-delivery dedupe means a retried delivery writes one inbox line.
- A thread a person closes (or that comes back 410) is replaced: the next post opens "Migração <name> (2)". A long list is split into parts under 14 KB; a final 4xx backs off for ten minutes and shows on the settings page. One question never takes more than 3 KB of a post (at most 20 options are listed), so a single question can always be sent. What a person types in the chat (`by`, `note`) is shown to agents only as `untrusted_by` / `untrusted_note`.
- A migration this hub does not hold is ignored with a 200. The bot's own memory
  (`~/.config/parity/chat-bot.json`, including `lastCheck` and `lastInboundAt`) is per hub.

## Settings (`/settings`)

The hub's runtime variables are editable from the cockpit, so a secret does not have to sit on the
command line (visible in `ps` to every user of the host) and the alerts do not need a restart.
They live in `~/.config/parity/hub-settings.json`, written with mode 0600 through a temp file and a
rename (a reader never sees half a file).

**Precedence, for every key: CLI flag > environment variable > settings file > nothing.** A key the
process was *given* (flag or env) is read-only on the page and shows where it came from: the file can
never override what the process was started with, or the page would show a value the hub is not using.

| Key | Flag / env | Applies |
| --- | --- | --- |
| `notifyUrl` (the alert webhook) | `--notify-url` / `PARITY_HUB_NOTIFY_URL` | live: the notifier reads it on every poll |
| `publicUrl` | `--public-url` / `PARITY_HUB_PUBLIC_URL` | live (the link in each alert) |
| `prodUrl`, `candUrl` (defaults for the side-by-side panes) | `--prod`, `--cand` | at the next start, for migrations that do not set their own |
| `chatUrl`, `chatRoom`, `chatBotId`, `chatBotToken`, `chatSigningSecret` (the deco.chat bot) | env only: `PARITY_HUB_CHAT_URL`, `_ROOM`, `_BOT_ID`, `_BOT_TOKEN`, `_SIGNING_SECRET` | live |
| `machinePrices` (price per kind of worker, JSON: see `parity cost` in `cli.md`) | env only: `PARITY_MACHINE_PRICES` | live: `GET /api/cost` and `COST` read it on each call |
| `token` | `--token` / `PARITY_HUB_TOKEN` | live |
| `adminToken` | `--admin-token` / `PARITY_HUB_ADMIN_TOKEN` | live |

**Secrets are write-only.** `token`, `adminToken`, `chatBotToken`, `chatSigningSecret` and `notifyUrl` (a webhook URL is a credential) come
back from `GET /api/hub-settings` as `{set: true, source: "flag" | "env" | "file"}`, never as a value; no
event, response, error or log line carries one (a failed webhook post is logged with its URL
redacted). The page shows "definido (via env)" and a field to replace it.

**Who can do what.** Reading takes the normal hub token (or Cloudflare Access). Every write, and the
"Testar" message, takes the admin token (`x-parity-admin`), the same check as launching, and is never
accepted through Access alone. A hub with no admin token has read-only settings, except in
[the admin's browser on this machine](#the-admins-browser-on-this-machine); to turn writes on give
it one by env var or by hand in the file (0600). Rotating `token` or `adminToken` from the page needs the
current admin token, the new one must differ from the other (and be 8+ characters, no spaces), and a hub
that listens beyond loopback cannot be left without a token. A rotated token takes effect on the next
request: the browser that rotated it keeps its session, every other open session needs the new one.
Setting an empty value or an invalid URL is an error shown on the page, never a silent no-op ("Remover"
is the way to unset a key).

**Alerts.** Next to `notifyUrl`, "Testar" sends one message through the same post the notifier uses. The
attention bar (open questions) links here while no webhook is set.

## Claude accounts (`/settings`, "Contas do Claude")

The hub keeps the Claude accounts the sandboxes use: the pool is no longer only files on each machine.
Each account is a label plus a long-lived OAuth token (from `claude setup-token`), a **type** (`pro`,
`max5x`, `max20x`, `team`, `api`, `other`) and optional rules. Everything is edited on the settings page
(Configurações): add, edit, park ("Pausar"), unpark, remove with a confirmation. Reads need the hub token,
every write the admin token (403 without it); a hub with no admin token shows the section read-only.

The page has three tabs: **Contas do Claude**, **Máquinas** and **Hub** (the runtime variables); with sign-in a
fourth, **Credenciais** (below). Editing
is unlocked once per browser tab with the admin token, from the lock in the header. Each account row shows
only non-secret facts: name, state, plan, how it was added (`login`, `token`, `API key`, `importada`),
when and on which machine it was last handed out ("usada há 12 min em sandbox-2", from the lease log),
its caps, and, for an imported credential, its expiry. Window, roles, models and the usage estimate sit
behind the row's disclosure.

### Four ways to add an account

"Adicionar conta" opens one dialog with four tabs:

1. **Login.** The hub runs `claude setup-token` on its own computer, under a PTY relay (a few lines of
   `python3`, stdlib `pty`: the CLI is an Ink TUI that refuses to run without a terminal, and on macOS
   `script` refuses a piped stdin). The page shows the sign-in link; you open it, sign in, paste the code
   back, and the hub writes the printed token straight to the pool. The token never crosses the HTTP
   API. Routes: `POST /api/hub-accounts/login` (`{label, type}`, checks the name before anyone signs in) →
   `{login: {id, url}}`; `POST /api/hub-accounts/login/<id>` (`{code}`) → the new view;
   `DELETE /api/hub-accounts/login/<id>` cancels. One sign-in at a time; it expires after 10 minutes.
   Needs `python3` and the Claude Code CLI on the hub's computer.
2. **Token.** Paste a token from `claude setup-token` run anywhere (`source: "token"`).
3. **API key.** Paste an `sk-ant-api…` key (`source: "apiKey"`); the plan is forced to `api`. A key pasted
   as a token, or a token pasted as a key, is refused. When leased, an API key goes into
   `ANTHROPIC_API_KEY` and an OAuth token into `CLAUDE_CODE_OAUTH_TOKEN` (`credentialEnv`), the other one
   unset, so an inherited value cannot win.
4. **Deste computador.** `POST /api/hub-accounts/import` copies the access token the hub computer's own
   Claude Code is logged in with (macOS Keychain `Claude Code-credentials`, otherwise
   `~/.claude/.credentials.json`). Only the access token is taken: refreshing from here would rotate the
   refresh token and log that Claude Code out. So it lasts hours, its `expiresAt` is shown, and past it the
   account is never chosen (`expired`). Use Login for a pool account.

### One machine (the setup today)

The hub and the sandbox run on the same computer.

1. Start the hub as usual (`parity hub ... --admin-token ...`) and open Configurações.
2. Add the accounts ("Adicionar conta": name, type, token). The token field is a password input, cleared
   after sending, and the token is never shown again.
3. Press **"Usar nesta máquina"**. The hub registers a machine called `local` and writes its credential to
   `~/.config/parity/machine-token` (mode 0600). Nothing is copied by hand.
4. Point the hooks and the CLI at the hub: `export PARITY_HUB_URL=http://127.0.0.1:<hub port>`.
   With a loopback hub and no `PARITY_MACHINE_TOKEN`, they read the credential file by themselves
   (`PARITY_CONFIG_DIR` or `PARITY_MACHINE_TOKEN_FILE` move it).

Loopback is not trusted: a lease still needs that machine credential, and pressing the button again
rotates it (the old one stops working). Unset `PARITY_HUB_URL` and nothing changes: the usage-limit hooks
keep using the local pool (`PARITY_CLAUDE_TOKEN_DIR`) exactly as before.

### Which account is used (the eligibility rules)

An account can be used for a request when ALL of these hold: it is not parked; it is not limited now (a
limit one machine observed counts for all); it is inside its time window; its roles allow the requested
role (empty = any); its models allow the requested model tier (empty = any). Then:

1. **Rotation by limit (the default).** The hub keeps handing out the active account until it reports a
   limit, then moves to the next eligible one in name order and keeps that one. With no metadata at all
   this is exactly what `on-limit` / `resume-when-ready` already did.
2. **Margin.** `marginPct` (settings page; 0 = off): an account whose estimated use is within that margin
   of its allowance is used only when no other account is eligible.
3. **Windows.** `{days, from, to, tz}`: days 0 (Sunday) to 6, `[from, to)` in an IANA timezone. A window
   with `from` later than `to` is overnight and belongs to the day it starts (Mon 22:00 to 06:00 covers
   Tue 05:59).
4. **Roles and models.** Roles are free names: `orchestrator`, an agent role, or `other` (what parity's
   own LLM calls use). Models are tiers: `haiku`, `sonnet`, `opus`. A model restriction is never met by an
   unknown model.
5. **Caps.** `cap5h` and `capWeek` (1-100, default 100 = no cap) are the share of the estimated 5h and
   weekly allowance an account may spend before it leaves rotation (`cap-5h` / `cap-week`). They judge
   the estimate below, so they can only stop an account early. A capped account comes back when its usage
   rolls out of the window; the hub rechecks every 15 minutes.
6. **Nobody eligible.** The lease is refused (503) with the earliest time an account is back
   (`earliestAt`) or, when waiting cannot help (all parked, nothing allowed for that role), without one. A
   limited account is never handed out to make a call work.

The selection is one pure function (`selectAccount`, `src/agent-runtime/accounts.mjs`), unit-tested with an
injected clock.

### What is exact and what is an estimate

Exact: parked, the observed limits and their reset times, who leased what. **Estimated, and partial**: usage
and "time to limit". Anthropic does not expose the quota of a setup-token account, and parity measures only
**its own LLM calls**: the usage a machine reports is what the Agent SDK provider (the CLI's calls) spent,
summed over the last 5 hours and 7 days per account across machines (input + output + cache writes). It does
**not** include the orchestrator session the resumer starts or its subagents, which are most of what an
account spends, and nothing is invented for them. So the percentage, the margin and the time to limit
(which assumes the last hour's rate continues) tend to under-report; the reliable signal is the observed
limit. For that reason `marginPct` is off (0) by default. The nominal allowances are a relative scale
(Max 5x = 5 Pro, Max 20x = 20 Pro), not Anthropic's numbers: edit `allowances` in `.accounts.json` (or
`PUT /api/hub-accounts`) to calibrate; `null` = no estimate (`api`, `other`). The page says all of this.

Replacing an account's token, or removing and re-adding a label, starts it clean: its recorded limit, trips
and (on removal) usage rows are dropped, so a fixed account re-enters rotation at once.

### Where the role routing stops

A token is chosen where PARITY starts a process: the orchestrator session the usage-limit resumer
(`resume-when-ready`) launches, and the parity CLI's own LLM calls (the Claude Agent SDK provider, role
`other`). A subagent spawned INSIDE a Claude Code session uses that session's account and cannot be
re-routed, so "this agent role only on that account" is not enforceable for them. Also: Claude Code strips
`CLAUDE_CODE_OAUTH_TOKEN` from the environment of the commands its agents run, which is why the SDK provider
passes the leased token to its own child explicitly instead of relying on an inherited variable. Which
account the session that hit the limit was using is known only if whoever started it exported
`PARITY_CLAUDE_ACCOUNT=<label>` (the resumer does it for the sessions it resumes); without it the hub is not
told which account to take out of rotation.

### What is stored, and where

In the hub's state dir (`~/.config/parity/claude-accounts/`), all files mode 0600, written through a temp
file and renamed:

| File | Content |
| --- | --- |
| `<label>` | the token: one whitespace-free line (the layout `PARITY_CLAUDE_TOKEN_DIR` uses) |
| `active` | symlink to the label the shared rotation currently prefers |
| `.accounts.json` | metadata, no secrets (below) |
| `.limits.json` | observed limits: `{limited: {label: ISO}, trips, switches}` |
| `.machines.json` | per machine `{id, name, hash, createdAt, lastSeen, revokedAt}`: SHA-256 of the credential's secret, never the credential |
| `.usage.jsonl` | usage reported per account and machine (kept 8 days) |
| `.audit.jsonl` | machine, label, role, time of every lease and change; never a token |

`.accounts.json`:

```json
{
  "version": 1,
  "marginPct": 0,
  "allowances": { "pro": { "fiveHour": 1000000, "week": 10000000 }, "team": null },
  "accounts": {
    "acct-a": {
      "type": "max5x",
      "parked": false,
      "window": { "days": [1, 2, 3, 4, 5], "from": "09:00", "to": "18:00", "tz": "America/Sao_Paulo" },
      "roles": ["orchestrator"],
      "models": ["haiku"]
    }
  }
}
```

Anything malformed in a hand edit loses that field, never the pool. A token is write-only: no route returns
it except the lease below, and no message, log or event carries one.

### More machines later

Each extra sandbox is registered under "Máquinas" ("Registrar outra máquina", a name): the hub shows the
credential **once** (`pmt_<id>.<secret>`) and keeps only its hash. On that machine set `PARITY_HUB_URL`
(https, or http to loopback only: the client refuses anything else before sending) and
`PARITY_MACHINE_TOKEN`. The table shows last seen; "Revogar" cuts one machine off at once. No discovery,
tunnels or TLS termination are built in: reach the hub the way "Reach the hub from anywhere" describes.

**Machine scope.** A machine can be limited to some accounts and some roles (`PUT /api/hub-accounts/machines/<id>`
`{labels, roles}`, or "Escopo" on the page; empty = all, the default). The hub enforces it on the lease: a role
the machine may not ask for is a 403, and only its accounts are considered. `report` is accepted only for an
account that machine leased in the last 7 days (403 otherwise), so one credential cannot take every account out
of rotation. This is scope, not a hard boundary: the credential file is readable by every process of that user
and the environment is passed to children, so any code running as that user can use it; role and model
restrictions on an account are routing rules for honest callers. Mode bits and the `active` symlink are POSIX
behaviour; Windows is not supported for the hub's state dir.

API for a machine (its credential as `Authorization: Bearer pmt_...`, not the hub token; 401 when missing,
wrong or revoked; leases are limited to 30 per machine per minute, then 429):

* `POST /api/claude-accounts/lease` `{role, model}` -> `{label, token, planType}`, or 503 with
  `{error, earliestAt, reasons}`.
* `POST /api/claude-accounts/report` `{label, event: "limited" | "ok" | "failed", resetAt?, usage?, model?}` (only for an account that machine leased).
  `limited` takes the account out of rotation on every machine (a longer block already there is kept);
  `failed` trips it (dead or revoked token); `ok` carries usage for the meter.

Client side (hooks and CLI): with the hub configured, `on-limit` reports the limit, `resume-when-ready`
leases an account for the resumed orchestrator, and the SDK provider leases one per call and reports usage.
The leased token goes to the child's **environment only** (never argv, never a file, never an event). If the
hub is unreachable the client **fails closed** with a clear message (`account-lease-failed` event; the SDK
provider records the reason and skips the call): no cached token on disk, no silent fallback, except the
local pool when `PARITY_CLAUDE_TOKEN_DIR` is also configured.

**Threat note.** A leased token sits in that machine's process environment for as long as the call runs. If
a machine is compromised: revoke it under Máquinas, and rotate the account's token (`claude setup-token`,
then "Editar" with the new token). A machine credential only reaches the lease and report routes, never the
settings or the accounts screen.

## Time, milestones and machine capacity

The Overview carries two panels and one sentence (all read-only, all also MCP tools so the MCP App shows them):

- **Tempo da migração** (`GET /api/time`, `TIME`): wall time, effective time, and stopped time by reason, a timeline bar with the
  halts greyed and labelled, "sem paradas teria levado X" (= effective time) and hours per round. An open halt (`runState.halts`,
  with `resetAt` for a usage limit) is a banner: "parado agora: <motivo> ha Xmin". A stop nobody recorded shows as "sem registro"
  and is never counted as work.
- **Marcos** (`GET /api/milestones`, `MILESTONES`): one tile per milestone with the component %, pages the plan could not resolve,
  readiness scoped to the milestone (`parity readiness --milestone`), open cards, flows, an "ativo" badge and an **estimate range**.
  In standalone QA the milestones come from `qa.json` first (`parity qa milestone`), and the readiness counts gain `excluded`
  (additive: items the profile or the capability registry turned off, outside `total`, shown as "N fora da conta").
  A milestone with a `target` also shows "X/N páginas ≥ meta (Y%)" with a bar and every page's own score and groups ("falta um run com as N juntas" while no single run compared them all; below-target pages first;
  a page nobody measured reads "não medida", never green). The same numbers are `attainment` in the route / tool and in
  `parity milestones --json` (see `cli.md`, "parity milestones").
  The estimate is remaining work (components not started, differing or unmeasured, plus open cards with no component) times the
  median / p90 work time per agent kind measured in THIS migration by `parity time`, in batches of `slots`, plus the median
  per-round overhead (`rounds[].activeMs - agentWallMs`). Fewer than 10 timed agent runs: "sem dados suficientes: N de 10", never a
  number. A kind with fewer than 3 runs borrows the pooled figure and says so. Ceiling: one migration's own history
  (`src/hub/estimate.ts`).
- **Cost** (`GET /api/cost[?by=page|card|phase|role|worker|step]`, `COST`): model plus machine, measured and estimated apart, the
  same JSON as `parity cost --json`. Machine seconds are priced with the settings page's `machinePrices`; none set = the time
  and `price: "not set"`, never 0. With sign-in and several organizations the hub-wide price reaches no migration, like the
  other hub-wide values. Server side only: no panel draws it yet.
- **Ferramentas dos agentes** (`GET /api/tools`; `GET /api/tools/all` adds up every migration the request may see,
  only the active organization's with sign-in): the parity commands the agents called (by role, failed, refused, hub
  steps), what they did by hand (scripts reading production, scripts measuring, scripts whose code was not read,
  curl/wget; a file written with `cat > src/…` is the agent writing code and is not counted there), where the text
  they read came from (a `--help` read on its own line), the commands they were told to use and left with the reason,
  the commands nobody called only once enough runs back it (50 tasks and 2 migrations), and what was found late. Each
  line opens on its newest calls (each task's newest first): the agent, the component, the time, the command's first
  three lines with secrets redacted, and "ver na sessão", which opens that call in Sessões
  (`?v=sessions&session=<task>&call=<call>`). The same JSON as `parity tools --json` plus those `samples`, which the
  CLI's report never carries. Drawn on the dashboard's Uso screen only: no MCP tool yet, so the MCP App does not show
  it, and its words and classes stay out of the MCP App's bundle (`mcp.css`).
- **Capacity** (`GET /api/capacity`, `CAPACITY`; unscoped in the wizard): "esta maquina aguenta N agentes em paralelo (limitado por
  RAM/CPU)", from `decideCapacity` by the computer's mode and maximum ("Workers that join"). It is a reading of this machine right now: 0 slots
  while agents are already loading it is a true answer, and the estimate then assumes one at a time.

## Where a task runs: the local and the container worker

**Linux: what the agent's shell cannot do, and who does it.** On Linux the env scrub (below) runs each command of an
agent in bubblewrap: `.git/worktrees` and `node_modules/.bin` are read-only, and a process the command left behind ends
with it. So the local worker installs the packages before it starts an agent that writes
(`conventions.packageManager`), and the agent's `parity preview up` asks the hub's process to build and serve its
commit (`src/hub/preview-ask.ts`, `PARITY_PREVIEW_ASK`), for its own task's preview only. It is the same on macOS, so
there is one way. The command waits up to `--wait` seconds for a place, outside every lock; the hub's own steps ask
without it and keep their own wait. A task whose preview runs keeps its place when it refreshes it. The empty files bubblewrap leaves in the worktree (`package-lock.json`, `.yarnrc`, `.env`) are
removed when the agent ends. A lock file names its process namespace: a pid of another one is not read as dead.

A loop (the page loop, porting, the go-live's perf optimization; from the hub or from `parity loop page|run --run`) hands
each task to a worker: an agent dispatch, or the target's own code (an install, a build, a gate). Which worker is a
setting of the machine, read by every process that starts a loop:

| Env | Default | What it does |
| --- | --- | --- |
| `PARITY_WORKER` | `local` | `local`: git worktrees of the target's clone, in this process (as before). `container`: one container of the worker image per task. |
| `PARITY_WORKER_IMAGE` | none | The exact tag or digest of the image built from `packages/parity/Dockerfile.worker`. Required with `container`. |
| `PARITY_WORKER_DOCKER` | `docker` | The docker CLI, or a compatible one. |
| `PARITY_WORKER_MEMORY`, `PARITY_WORKER_CPUS` | `8g`, `2` | The container's limits. The checkout and `node_modules` live in its memory (`/app` is a tmpfs), so they count too. |
| `PARITY_WORKER_SUBNETS` | none (Docker's pools) | An IPv4 range this machine does not use (e.g. `10.231.0.0/16`). Each task's network then takes a free /28 of it. Docker's default pools give each network a /16 or a /20 and run out after about 30 networks on a busy machine. |

It is the machine's because whether Docker and the image are there is the operator's fact: the run contract travels
with a migration another hub may conduct, and an option of one command would miss the hub's own loops.

**A refusal, never a fallback.** With `container`, the loop stops before anything is dispatched, with the reason, when:
the image setting is missing, Docker does not answer, this machine does not have the image, the Claude credential is
not an API key, or a container of the image cannot reach the hub's model relay. `parity loop run --run` exits 2; the
hub's page-loop and run-loop routes answer 409. Nothing falls back to `local`.
The last check is a probe: a network and a container set up as a task's, which call a relay on that network. It
fails when a firewall drops what comes from Docker's networks, when Docker has no subnet left, or when Docker's
networks are not this machine's (Docker Desktop, below).

**The model relay: the key stays in the hub (#967 e).** The agent reads pages nobody vetted, so its shell must hold
nothing worth stealing. On the machine, Claude Code's env scrub (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, set by every
dispatch) hides the credential from that shell. On Linux the scrub needs bubblewrap and a user namespace, and a
container without capabilities gives neither. So the key does not go into the container:

- For each agent task the hub starts a relay (`src/hub/model-relay.ts`, Node's `http` and `fetch`) on the gateway
  address of that task's network, never on `0.0.0.0`. It takes connections from that network's subnet only. The
  container gets `ANTHROPIC_BASE_URL` (the relay) and `ANTHROPIC_AUTH_TOKEN` (a random token for this task), on stdin
  like the rest. Behind the relay the dispatch does not set the scrub; it has nothing to hide there. Every dispatch
  outside a container still sets it.
- The relay passes on `POST /v1/messages` and `POST /v1/messages/count_tokens` (Claude Code's gateway routes) and
  answers Claude Code's `HEAD /api/hello` warm-up itself. Any other method or path is a 404 and never leaves the
  machine. It checks the token in constant time and drops every credential header the client sent. It passes on
  only a list of known headers (`anthropic-version` and `anthropic-beta` verbatim) and sets the key itself. It sends
  to the host the hub holds (`ANTHROPIC_BASE_URL` of the credential, or `api.anthropic.com`), never to one taken from
  the request, and follows no redirect. It streams the answer, and a client that hangs up aborts the upstream call.
  It logs nothing. An upstream error is passed on with the key taken out of it. The `anthropic-organization-id`
  response header is not passed on.
- A token dies when its task ends, when its lease is lost, and in any case after `TASK_MAX_MS` (4 h). Each relay
  holds only its own task's token.
- **API keys only.** An organization's credential is already an API key. The machine's own `ANTHROPIC_API_KEY` works
  too. A subscription login (`CLAUDE_CODE_OAUTH_TOKEN`) or a bearer token (`ANTHROPIC_AUTH_TOKEN`) refuses the loop.
  Claude Code's gateway documentation allows a subscription through a gateway only when the client holds the login
  and the gateway passes its `Authorization` on, which would put the login in the container. A relay that added the
  login's headers itself would be posing as Claude Code.
- **What a token may spend (#1025's review).** The scrub is off in a container, so the token is in every process
  the agent starts: its shell, an install script, a gate. The dispatch's `maxBudgetUsd` is kept by a process that
  shell sits next to, so the relay holds each grant to its task by itself:
  - **Models.** A `POST /v1/messages` passes only for the agent's `model:`, its runner's (when it has the `Agent`
    tool), and `haiku`, which Claude Code calls for its own background work (session titles, among others). An
    alias (`sonnet`) stands for its family, since Claude Code resolves it to an id; an id passes at any date. Any
    other model, or a `model` not shaped like an API id (`claude-` and at most 80 of `a-z0-9.-`), is a 403 that names
    it, and nothing reaches the API. An agent with no `model:` is refused a container. `count_tokens` costs nothing and
    is not checked.
  - **`max_tokens`** is clamped to 64,000, and a thinking budget under it; one that is not a number is a 403. What
    goes upstream is always the request as the relay parsed and checked it, re-serialised: a repeated key reaches the
    API as the one that was checked. A request over 32 MB is a 413, as it arrives and as the relay writes it again
    (`1e20` is 4 bytes in and 21 out): the Messages API takes 32 MB on every platform but Anthropic's own, where it
    takes 128 MB ([its request size limits](https://platform.claude.com/docs/en/api/overview)).
  - **How long a request may stop the hub.** The relay parses a model call on the hub's one thread, and the cost is
    in the count of values, not in the bytes: 32 MB of `{},` stopped it 3.1 s and 60 MB 8.5 s, where 32 MB of text
    takes 0.1 s. So the `{`, `[` and `,` outside strings are counted first, without building anything, and a request
    with more than a million is a 413 before it is parsed. On a 12-core machine the longest stall measured is 0.24 s
    for one request at that limit and 0.32 s for the four a grant's 128 MB can hold at once. That is the known limit;
    a shell holding the token can still cause that stall once per request, even with a model the grant refuses.
  - **What one grant may hold in the hub.** Each request takes one of its grant's 16 slots before its body is read,
    `count_tokens` too, so a 17th request open at once is a 429 that says to try again, before a byte of it is held.
    The bodies a grant's open requests hold are capped at 128 MB together, each counted as it arrives and then as it
    goes out, until the API answers; past it, a 429 too.
  - **Spend.** The relay reads `usage` from a JSON answer, and from `message_start` and `message_delta` in a stream,
    on the side: each chunk goes on before it is read, and a chunk it cannot read never holds the answer. It prices
    by `src/llm/prices.ts`, over and never under: a model with no price, or a prompt past its table's rates, at the
    dearest rate there; a cache write with no split as 1-hour. A call whose usage it could not read (a stream cut, a
    body it could not parse) is charged its bound: every byte of the request as an input token and all of
    `max_tokens` out; a stream cut before its `message_delta`, all of `max_tokens` out. The grant's ceiling is
    `2 × maxBudgetUsd + $2`: the dispatch checks its own budget after each call, so in a normal run it stops first.
    Past the ceiling every call is a 403 (`x-should-retry: false`) whose text says the grant ended, which the dispatch
    reports as a failure, not as the account's usage limit.
  - **What it metered** goes to one `model-relay-usage` event when the task ends (`id` is the dispatch's, with
    `agent`, `calls`, `usd`, `maxUsd`, tokens by model, `bounded`, `unpriced`, `refused`, `spentOut`). The budgets
    still read the dispatch's own usage line, so nothing is counted twice; a relay figure well over that line's, for
    the same `id`, is spend that went past the dispatch.

**What a container gets.** The image is the hub's own build (`docker build -t parity-worker:<tag> -f
packages/parity/Dockerfile.worker .`): a container whose parity is another version fails its task and says so.

- The task, on stdin, to the hidden `parity worker-task` command the image already has. An agent's credentials (its
  GitHub token, its tools, and the relay's address and token in place of the model's key) are in that one line:
  never in the docker command line, a `-e` value `docker inspect` would show, an image layer, a file on the host or
  a log. The machine's own Claude login stays on the machine: with neither an organization credential nor an
  `ANTHROPIC_API_KEY`, an agent task fails before a container starts.
- An `argv` task (the target's own code) gets no credential at all. The commits it reads come as a git bundle the hub
  makes from its clone, so it never needs to reach GitHub.
- No mount: not the home, not the docker socket, not `.parity/`. A read-only root with an empty `/app`, `/tmp` and
  home, as a sandbox runs it; no capability, `no-new-privileges`, a process limit.
- What an agent's brief names goes in with it (`container-brief.ts`). A brief is built with the hub's paths. Each path
  it names under `.parity/` or `parity-output/` is sent, and so is each path those files name in turn (a porter's
  capture names its run). A path in the source repository is read at `source.snapshot.sha`, sent as a `git archive`
  (no history, no `.env*`, nobody's uncommitted edits). The brief is rewritten to where both land. What the agent was
  asked to write into `.parity/` comes back to the path the hub named: the triager's `issues_path` and the card
  reviewer's `review_path`. Some briefs are **refused before a container starts**, and the task fails with the reason:
  one that names any other file of this machine or climbs out of those folders (`..`, a link), one that names the
  source when no cut is recorded, and one whose files are over 64 MB (a porter whose capture is a large run). The
  golden recording goes in whole as a tar of its own, up to 512 MB; past that the brief goes without it, and the
  agent reads production itself.
- Every agent also gets the migration's `gate-baseline.json`, which no brief names: a fixer gates each commit
  against it, and without it stops unpushed (`needs: gate-baseline`). A baseline it accepts in there
  (`--update-baseline`) is not given back.
- An agent's own events (`agent-start`, `agent-stop`, `review-verdict`, `steps-lost`, under its task's id) and its
  dispatch's usage line come back with the result and are appended to `.parity/`. The filter keeps out other tasks',
  other kinds' and other agents' lines. **It does not tell this task's real lines from forged ones.** The code in
  the container (the agent's shell, the target's code, a gate's commands on the branch) runs as the same user as the
  dispatch, and can read the task's id and write a `review-verdict` under it. What is stopped: a second verdict or a
  second result fails the task, and none of its events is kept; a verdict from a gate that did not end as done, or
  from a container that did not exit 0, is not kept; and only the dispatch's last usage line counts. What is not
  stopped: a process that a gate's command leaves running can rewrite the real verdict (or that usage line) before it
  is read, so any gate that runs the branch's code can be made to approve. Running the agent's
  tools as a second user that cannot write `.parity/` would stop it, and the image's one user, with no capability,
  cannot switch. The local worker is no better: there the same code can write the hub's own `.parity/`. Its step
  ledger stays in the container, and a command gives back only its output.
- What the hub reads back is capped: 32 MB per line of the container's stdout (past it the line is dropped and the
  task fails), 4 MB per file it gives back (more fails the task). Docker keeps no log of it (`--log-driver none`).
- Each task has its own bridge network, created with it, removed after it, and labelled like its container. On
  Docker's shared bridge one task's container reached another's; on its own network it reaches no other task's
  container, and another task's relay cuts its connection. An install, git and an agent still reach the internet,
  and whatever this machine's network offers. The hub's own server listens on loopback, which a container cannot
  reach. A port of this machine bound to every address is reachable from a task's network, as from the old bridge.
- **Docker Desktop (macOS, Windows) is not supported yet, and was not tested.** Its networks live in a VM, so their
  gateway is not an address of this machine, and the hub cannot listen there. The probe refuses the loop with that
  reason. Docker Desktop reaches the host through `host.docker.internal`, which arrives at the host's loopback with
  no subnet to tell one task from another. Supporting it needs another way to tie a connection to its task.
- The run's own steps (discovery, conventions, navigation, the deployer, the transpiler) and the hub's `parity`
  commands still run on the machine: only what goes through a worker is in a container.
- An approval is never taken in a container: the seal lives in the hub's memory, so an action that needs one is
  refused there. A loop that needs approvals runs with the local worker.
- A paused session cannot be resumed: it lived in the container. The next try starts from the pushed WIP.

**The lease.** The container prints a heartbeat; a stop (`signal`) or a container that stops beating gets `docker
stop` (30 s to save and push its WIP, then killed) and is removed, and its relay token dies at once. Each container
and network is labelled with its migration on this machine and the hub process that started it. A loop that starts
removes the ones whose process is gone (containers first, then networks, and the probe's networks of a hub that
died probing), and nothing else.

**A killed hub's containers stop by themselves.** Its relays die with it, so an agent in there can no longer call
the model, and its dispatch ends on the errors. Each container also has a deadline (`TASK_MAX_MS`, 4 h): the entry
stops the task then as `docker stop` would, and its process ends two minutes later whatever still runs.

### One machine, several organizations

With sign-in on, each task runs on its own organization's credentials (above), and what it writes stays in its
migration's `.parity/` and worktrees. What a task of one organization can reach of another's on this machine:

- **The local worker** keeps the obvious paths apart: the target's commands get an empty HOME and the migration's own
  package cache, and an organization's agents, whichever step starts them, install into that same cache
  (`.parity/worktrees/.cache`), not the user's. Their yarn 1 cache is the worktree's own (`yarn-<worktree>`, or the
  dispatch's scratch outside the worker's worktrees): two yarn 1 installs into one cache break each other, and an
  agent's takes no lock. Without sign-in an agent keeps the user's cache, as before. **None of this is a wall.** Every agent, install
  script and gate runs as the hub's OS user, which can open another organization's clone, `.parity/`, cache, scratch
  folder, the shared Playwright browsers and the machine's logins by their path, and reach their candidate servers on
  loopback. When more than one organization has migrations on this machine and the worker is `local`, the hub says so
  at start-up and in `sharedMachine` of `GET /api/hub-settings` (to the operator). It still runs: refusing, or making
  the container worker the default, is the owner's call.
- **The container worker** is the answer: a task sees only what it was handed, on a network of its own; another
  task's relay cuts its connection, and its token works for one task. What it still reaches is a port of this machine
  bound to every address (above): keep candidate servers and other services on loopback, or drop what comes from
  Docker's networks in the host's firewall.

## Workers that join (`parity worker join`, #1071)

A worker on another computer, or in a container, joins a running migration and takes tasks beside the hub's own
worker. It is added and removed while the migration runs.

```sh
# on the hub: Máquinas → "Registrar outra máquina" gives a credential once (pmt_…)
# on the worker, a computer of the same home network:
export PARITY_MACHINE_TOKEN=pmt_…        # never on the command line: `ps` shows it
parity worker join --hub http://192.168.1.20:4400 --migration acme --private-http
```

**The worker dials in; the hub never reaches out.** It makes only outgoing connections, so a laptop behind a home
router, a container and a sandbox are the same case. A hub that listens on loopback only is reached through a tunnel the hub's computer opens to the other one, which then
calls its own loopback (no `--private-http`):

```sh
# on the hub's computer, kept open:
ssh -N -R 4477:127.0.0.1:4477 second-computer
# on the second computer, with the same parity version as the hub and a Claude login of its own:
PARITY_MACHINE_TOKEN=pmt_… parity worker join --hub http://127.0.0.1:4477 --migration acme --own-account
```

The doors, each behind the machine credential:

| Route | What |
| --- | --- |
| `POST /m/<id>/api/worker/join` | What it has: name, memory, cores, whether it has a browser, the roles it takes, tasks at once, its parity version, and (additive) `packageManagers` on its PATH and whether Claude Code's `sandbox` starts there (Linux: bubblewrap and socat). Answers `{worker, leaseMs}`. Another parity version is a 409: the task line is the hub's internal types. |
| `POST /m/<id>/api/worker/poll` | `{worker, waitMs, room}`. `room` is what it measures now (`cores`, `load1`, `availableGB`, `totalGB`, `swapUsedGB`, `swapTotalGB`, `freeDiskGB`), as at join, and the hub judges it by that computer's mode; `{full: true}` at once when it has no room for one more. Held open up to 25 s. A task comes as bytes (the same line and bundles a container gets on stdin) with its lease in `x-parity-lease`; nothing is a 204; `{leave: true}` when the screen removed it; 410 when the hub forgot it (a restart), and it joins again. |
| `POST /m/<id>/api/worker/renew` | `{worker, lease}`. A 410 means the lease ended: the worker stops the task. |
| `POST /m/<id>/api/worker/deliver` | `{worker, lease, output}`: the result, the agent's own lines, and its commits as a bundle. 409 for an answer under a lease that ended. |
| `POST /m/<id>/api/worker/leave` | Whatever it still holds goes back to the queue. |
| `POST /m/<id>/api/worker/golden` | `{worker, golden}`: production's recording, a tar streamed from the hub's disk, when `golden` is still the identity the hub's recording has (409 when it was replaced since, 404 when there is none). Only for a worker of this migration, on the credential it joined with: any other is a 410. |
| `* /api/worker/relay/<lease>/…` | The model relay of one lease, for its agent. |

**Who gets in.** A machine credential has an organization (`org` when the operator creates it; with sign-in, the one the
person is in when the request names none, as the screen's does), or none: the operator's. It joins only a migration of that same organization; one with none joins only a migration with none, which
is every migration of a hub without sign-in. A credential that is missing, wrong, revoked, expired
(`expiresInDays` when it is created) or another organization's, and a migration that does not exist, all get the same
401 bytes. Every body has a cap: 16 KB to join, 4 KB to poll, renew, leave and ask for the recording, and the answer's (two given-back files of
4 MB, the result's text, and the commits) to deliver. The worker's command adds, under that refusal, the usual causes (revoked, expired, another organization,
a `--migration` the hub does not have) and the way out: register the computer again on Configurações > Máquinas.

**What it is handed, and what it is not.** Exactly what a container gets (`taskInput`, `runWorkerTask`), with two
differences: the recording is named, not sent (below), and the code comes as a git bundle for an agent too, and goes
back the same way. The worker reaches no GitHub,
and no GitHub token goes out, the hub's least of all. What the agent pushes lands in a bare repository of its task; its
branch comes back as a bundle, which the hub fetches as from a stranger's repository (no hooks, no config, that one
ref into a ref of its own) and pushes itself, never to the base branch, never forced. The organization's tools (CMS,
commerce) go as they go to a container. The model's key never goes: the agent gets `ANTHROPIC_BASE_URL` pointing at the
hub's own address (`/api/worker/relay/<lease>`) and a token for its task, which the relay checks and holds to its
task's models and money, as for a container. That needs an API key. On a subscription login the hub lends the account
with the task, or the worker uses its own (both below), and otherwise an agent task stays with the hub's own worker. The worker keeps that token in memory and in the agent's environment: parity writes it to no file. It takes
this machine's own Claude, GitHub and hub credentials out of its environment before any task starts.

**When none comes.** Only porting, a page's loop and the perf optimization hand tasks out (the callers of `bindWorker`);
the setup and every other step run on the hub's computer. While only such steps are open under a live run loop, read
from the log and not from the phase (`hubOnlyNow`, `src/hub/hub-only.ts`, `hubOnly` in `GET /m/<id>/api/workers`), the
overview's "Computadores desta migração" says of an idle joined computer "sem tarefa agora: a preparação roda no
computador do hub; recebe agentes quando a migração das páginas começar", and of the hub's own what it works on. The
join commands on Configurações > Máquinas name the migration that is running.

**Where a task goes.** Every loop's worker (`bindWorker`) is the hub's own (local or container) with the joined ones
beside it. A task goes to the computer with more room, among the hub's own and the joined workers of its migration that
take its role and, when it needs one, have a browser; a tie goes to the joined one.
An agent with a shell or a Playwright tool needs a browser (it can run `parity`), and so does a command that names a
browser or parity. Otherwise, or when no worker is joined, or when the task cannot be handed over (no API key, a brief
that names files a container would not get), it runs on the hub's own worker, and `worker-kept-here` says why for the
last case. A computer is sent no task that needs a tool it said it lacks: a writer, or a command that names it, needs the
migration's `conventions.packageManager`; an agent on a login the hub lends or on that computer's own needs the sandbox
(one through the relay holds no credential, and runs without it). One that said nothing (an older worker) is routed as
before. What each lacks shows on the computers' screen (`lacks` in the view), and a task that only a tool kept from a
joined computer runs on the hub's, with a `worker-kept-here` that names the tool. A task waiting for a busy worker goes to the hub's own when the last worker that could take it leaves, or
when the hub's machine has room before any of them does. The checks of a ported component wait for no
computer: with every joined one busy they run on the hub's own.

| | Joined computer | Hub |
| --- | --- | --- |
| porter, fixer, builder, perf-optimizer and the other writers | yes: code, captures, recording (`golden`), source at its cut. Each builds its branch's preview there, on the same loopback URL, and it is stopped with the task | yes |
| reviewer | yes | yes |
| qa, triager, card-reviewer | only when a host deploys the previews | when the hub serves them: their brief names a page of the hub's own loopback |
| the target's install, build and gates on a commit | yes: the code is all they read | yes |
| `parity` commands the hub runs (measure, gate, heatmap, probe, capture, go-live), previews, git merges and pushes, GitHub | no: they read and write `.parity/`, its runs and its recording | always |

**Production's recording, once per computer.** A container on the hub's own machine gets the recording (`golden`)
inside its task, as a tar held in memory, up to 512 MB. A joined computer does not: a large store's recording passes
that, and sending it with every task would mean hundreds of MB through a tunnel each time. A joined task names the
recording by an identity instead, read from two `stat`s of the hub's `.parity/golden` (a new recording is a new folder,
so it changes), and the worker keeps one copy on its disk for as long as it is joined (`src/hub/golden-copy.ts`):

- It downloads only when it does not hold the hub's current one. Two tasks that start together wait for one download.
  The hub streams `tar` from disk into the answer, so neither side holds the recording whole in memory.
- A download lands under a temporary name and becomes the copy only when `tar` ended well and the files and bytes it
  wrote are the ones the hub announced. A download that was cut is removed, never used.
- The copy is read-only (files 0444, folders 0555), and each task's `.parity/golden` is a link to it. The agent runs as
  the worker's user, so a deliberate `chmod` could still undo that; what it stops is every ordinary write, `rm -rf`
  and `--record` into it. A run copies the files it uses out of it, writable.
- When the recording cannot be had, the task does what a container's task does when the recording is over its cap: its
  brief loses the `golden_dir:` line and its agent reads live production. A brief that needs the recording elsewhere
  fails instead. Either way `worker-golden-missing` in the migration's log says which task, on which computer, and why;
  `worker-golden-sent` records each download the hub served.
- An older copy is removed once no task uses it; every copy is removed when the worker leaves.

Byte-equal images of one recording (a page unchanged between two passes, a flow's step on a page of the list) are
stored once, as hard links under each name (a copy where the disk has none), so every `visualProbes` key keeps its own
path.

**Each computer is a sandbox of its own.** One more agent starts when any computer that can take it has room: it runs
fewer than its maximum, and what it has free now fits one more. So a full laptop no longer holds a run that a second computer
could carry, and the most at once is the sum. An agent that has started and has no computer yet counts against the
room it will take. What the run may spend stays one number for the whole run, whichever computer spends it: porting's
dollars, turns and dispatches, `budget.tokens` and the run's dollar ceiling are asked before every start, and what is
in flight counts at its whole ceiling. With none joined, the hub's own limits are all there is, as before. Previews
the hub serves and "Medir agora" still ask the hub's own machine: that is where they run.

**A mode and a maximum per computer** (`src/hub/machines.ts`), set by the operator in Configurações → Máquinas and
kept in the hub's settings (`machineModes`, never in a migration). A change holds from the next task on, with no
restart; what runs goes on.

| Mode | Default for | Keeps free |
| --- | --- | --- |
| Uso compartilhado (`shared`) | the computer the hub runs on | 3.5 GB and 2 cores: the reserve of `parity capacity` and one agent's share of each. On the laptop its constants were measured on (~5 GB available) that is one agent, where three slowed everything |
| Só para migrações (`dedicated`) | a joined computer | 2 GB: the reserve of `parity capacity`, what keeps it from swapping |

Both keep 3 GB of disk. The number comes from what is free as each task starts, so a shared computer takes no new
work while its person uses more, and an idle one under load takes none; an idle one that is only for migrations
always takes one. The most at once is, in this order:

1. the maximum set by hand on the screen (1 to 16); a joined one's own `--parallel` holds too, the lower of the two;
2. for the hub's own computer only, `budget.maxParallel` of the migration, until a person sets that computer's mode;
3. the computer's size: what would fit with nothing else on it (12 cores and 15 GB: 6, or 5 when shared).

The hub's own maximum is one for all its migrations (a migration's budget is its own), and each may always run one. A
joined computer's is one for every migration it joined with the same credential and name. A reading the worker could
not make (`null`) is never room: that computer runs one at a time.

**On the screens.** Máquinas shows every computer: what it has and has free, how many tasks it runs, how many more fit
and the rule or the resource that holds the number, its mode and its maximum; registering another one gives the two
commands to type on it, and the page says when it connected. A migration's first screen lists the computers that work
for it with what each does. The header is the sum ("2 máquinas · RAM 15 GB livres de 31 GB · CPU 30% de 22 núcleos ·
disco 250 GB livres"), its title has each one, and its colour is the best one's: a full computer beside a free one
holds nothing. One that missed its calls for half a lease (45 s) is out of the sum and said ("1 de 2 máquinas"), until
it joins again. `GET /api/capacity` carries it: `limits` (`mode`, `setBy`, `max`, `rule`), `running`, `others`.

Measured on one shared 12-core machine, both as processes of it, 6 ports of 3 s with a fake agent: 8.9 s on the hub
alone at 3 at once, 4.4 s with a second one at 3 (`tests/hub/two-machines.drive.test.ts`).

**An account of the hub's, lent with the task.** The accounts stay on the hub. When the organization named with
`--subscription-org` runs on a subscription, each agent task sent to a machine registered for that organization carries
the login it runs on, chosen as for an agent here: by its share, its hours and its limit
([accounts](#claude-credentials-per-organization)). The worker keeps it in memory for that task, gives it to the
agent's process only, scrubbed from the agent's shell, and writes it to no file. It is the login itself, not a token of
the relay: whoever controls that machine can read it, so register only machines you trust, and revoke the account at
Anthropic if one is lost. At its usage limit the account rests for every machine and the task starts again on the next
one. No other organization's login is ever lent, and a worker of a version before this takes none.

**Its own account (`--own-account`).** A worker may say at join that it runs agents on the Claude login of its own
computer. The hub receives that it does, nothing of the login, and no name for the account beyond the worker's
`--name`. On the worker the login is read as a local worker reads it (`ANTHROPIC_*` and `CLAUDE_CODE_OAUTH_TOKEN` of
its environment, else the login Claude Code keeps on that computer), taken out of the process's environment like the
rest, kept in memory and handed to the agent's own process only, for a task the hub sent for it. Parity writes it to
no file and no log. A command task never sees it: its environment is `commandEnv`, with a HOME of its own. Without the
offer, or with it refused, a task sent for the worker's own account fails there: it never falls back to whatever login
the computer has.

- *Who may.* A migration with no organization (every migration of a hub without sign-in), and a migration of the one
  organization the operator named with `--subscription-org`, the same that may add a subscription to the hub, when the
  machine credential is that organization's too. A subscription login is one person's and serves no other
  organization's work: for any other organization's migration the
  hub refuses the offer at join (the answer's `ownAccount: {accepted: false, reason}`, which the worker prints, and
  `ownAccountRefused` on `worker-joined`) and the worker joins as one without. The board decides this, not the worker.
- *Which wins.* The relay, whenever the hub's credential can go through it: that is the account the migration was set
  up on, metered by the relay against the task's models and money. Then an account the hub lends. A worker's own account
  serves only an agent neither can carry. A worker that brought its account takes relay tasks like any other then.
- *Its limit.* The worker's account hits its usage limit: the task ends `limited` there, as it does locally, and the
  hub keeps that worker off agent tasks until the reset it reported (five hours when it said none;
  `worker-account-limited`, and the screen says until when). The loops pause a whole run on `limited`, so the hub does
  not hand that result to them: the task goes to another worker with its own account, or to the hub's own, and the run
  goes on. A per-task budget or turns limit is the task's, not the account's, and ends as it does locally.
- *Money.* The per-task ceiling is the dispatch's own (`maxBudgetUsd`), enforced on the worker as a local worker
  enforces it; no relay meters it. Its cost comes back on the task's result and usage line with `worker` and
  `workerKind`, so the loops' ceilings count it as they count the hub's. `worker-task` carries `account: "worker"` or
  `"hub"`.
- *The screen* says per joined computer "usa a conta dela" or "usa a conta do hub".

**Leases.** A task taken is held by one worker under a random lease. The worker renews it every quarter of `leaseMs`
(90 s). One that stops renewing loses it, and the task ends `lost`, the outcome the loops already hand over again. An
answer under a lease that ended is refused, changes nothing (no event, no push) and is written as a
`worker-answer-refused` event. The board is in the hub's memory: a restart forgets the joined workers, and each one
joins again on its next call. A worker whose hub or tunnel is away keeps asking, every 30 s at most, and holds a finished
task's answer for as long as its lease could still live.

**What it records.** `worker-joined` and `worker-left` (with why), `worker-task-start` and `worker-task` per task, and
the task's span with `worker: joined-<id>`, `workerKind: joined` and the size it said, so `parity cost` and
`parity time` compare workers. The agent's own lines that come back carry `worker` and `workerKind` too, and so does its
usage line. So do its wait in the queue and its own checkout, install and command spans ("Adding a container", "Its
times in the record").

**On the worker.** As many tasks at once as its mode and its maximum allow (above), or at most `--parallel <n>` (up to
16); it measures itself again before each. Each task runs in a folder of its own under `--root` (a new temp folder by default), removed
after it; the root is removed at the end when it made it. Ctrl-C once: no more tasks, it finishes the current one,
answers and leaves. Twice (or SIGTERM): it gives the tasks back at once, so the hub hands them on, and leaves.

**The address.** https, or plain http to loopback. Plain http to a private network address (10/8, 172.16/12,
192.168/16, IPv6 `fc00::/7`) only with `--private-http`, which says that network is trusted: the credential and the
code cross it in clear. A name over plain http is refused, because what it resolves to is not known.

**The screen.** "Outros computadores ajudando", on a migration's first screen, lists each joined computer, its size,
what it is doing and for how long, and the tasks waiting for one. An admin takes one out after its task, or now (its
task goes back to the queue). `GET /m/<id>/api/workers`, `POST /m/<id>/api/workers/remove` `{worker, when: "after" |
"now"}`.

### Adding a container

The worker image (`Dockerfile.worker`) runs the same command, unchanged, on any host that reaches the hub. Its entry
runs whatever command it is given, so `parity worker join` is the container's main process and `docker stop` reaches
it directly:

```sh
docker run -d --name worker-1 --memory 2g --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /app:exec,mode=0755,uid=1000,gid=1000 --tmpfs /tmp:exec,mode=0755,uid=1000,gid=1000 \
  --tmpfs /home/sandbox:exec,mode=0755,uid=1000,gid=1000 \
  -v /srv/parity/machine-token:/run/secrets/parity-machine-token:ro \
  parity-worker:<version> \
  parity worker join --hub https://hub.example.com --migration acme \
    --credential-file /run/secrets/parity-machine-token --name worker-1
```

- *The credential is a file, never `-e`.* `docker inspect` prints a container's variables to whoever reaches the
  daemon, so `PARITY_MACHINE_TOKEN` is for a computer, not a container. The file must be readable by the image's user
  (uid 1000).
- *Its own account (`--own-account`)* is Claude Code's login file, mounted where the image's Claude Code looks
  (`/home/sandbox/.claude/.credentials.json`, `CLAUDE_CONFIG_DIR`), for the same reason. Mounted read-only, the login
  cannot be refreshed in place, so it lasts as long as its access token. A file is readable by every process of the
  user, a command task's included: a computer has the same exposure with the login Claude Code keeps on its disk.
- *The address.* The container's loopback is its own: the hub is reached at an https name, or at a private address
  with `--private-http`. A hub that listens outside loopback needs its token (`PARITY_HUB_TOKEN`); the worker's doors
  take the machine credential, not that token. The container publishes no port.
- *The version* of the image must be the hub's (a 409 at join otherwise): build it from the hub's checkout.
- *Stopping.* `docker stop` (SIGTERM) gives the task back at once and the container exits 0; it waits up to 5 s for
  the hub to take it, inside Docker's 10 s grace. `docker kill` (SIGKILL) gives it back when the lease runs out, and
  a container frozen past its lease (`docker pause`) answers late and is refused.
- *Proved* by `tests/hub/worker-join.docker.test.ts`, with a hub in the test's process and two to four containers of a
  network of its own; CI runs it after the image's smoke test. `PARITY_JOIN_MEASURE=1` adds the same six tasks of 3 s
  on one, two and three containers. One run on a shared 12-core machine: wall 20.1 s, 10.8 s and 7.5 s, against 18, 9
  and 6 s of work, each task holding its worker 0.3 to 0.4 s beyond its command (the bundle in, the checkout, the
  commits back). The measure reads each task's wait in the queue from the record (`wait:worker`), not from its own
  clock: on the same machine, an average of 8.0 s, 3.2 s and 1.6 s on one, two and three containers.
- *Its times in the record.* The hub writes each task's wait for a worker, from the offer to its start (`wait:worker`,
  with what held it when it knows: every worker `busy`, or the free ones with `no-browser`, `no-role`, `no-account`;
  read as the task is offered). It keeps the checkout, install and command spans the worker's answer carries, under the
  task and the worker, believing only what it can check: a known kind, a duration that is a number and not negative, at
  most 16, never a name or a result in the worker's own words. That machine's clock orders nothing: the spans are laid
  end to end from the moment the task was taken, each cut to what is left of the time the hub saw, so none falls
  outside the task's span; what it did not keep is counted on `worker-task` (`spans`, `spansRefused`). `parity cost`
  and the "Custo e tempo" panel say the wait apart from the work, per worker; a log written before reads "not
  recorded", never zero.

**Not in this slice, and where each attaches.** Reviews dispatched by the files they touch, so ones that do not overlap
run in parallel: a field of `WorkerTask` the loops set, read by the board's `fits`. Choosing a worker that already has
the dependencies: the worker says which lockfile hashes it holds at `join`, and `poll` prefers the offer whose hash it
has. A sandbox on the control plane: the container above, started by the platform, once #920's platform questions
are answered. One, two and four workers measured on the same work: the drive test's queue, with a real agent, on the same
store.

## What it can change

Two appends, one screenshot and (behind the admin token) a launch or a design upload, nothing else:

| Action | Writes | Format |
| --- | --- | --- |
| owner task (page form, `TASK_ADD`) | `<dir>/inbox.jsonl` | `{"id":"t-<ulid>","ts","text","from":"owner","via":"web\|mcp"}` plus optional `component`, `page`, `selector`, `side`, `viewport`, `screenshot` (`hub-shots/<name>.png` only) |
| screenshot for a task (`POST /api/shot`) | `<dir>/hub-shots/s-<id>.png` | a PNG, prod and cand side by side |
| a component's picture, now (`POST /api/component-shot`, **admin token**) | `<dir>/hub-shots/c-<id>-*.jpg` + `component-shot-start` and `component-shot` events | body `{"component"}`: a component the plan has (404 otherwise), one at a time (409); see "The picture at the end of each task" |
| open a component alive (`POST /api/live/start`, **admin token**) | `previews.json` (key `live`) + `component-live` events | body `{"component", "wait"?}`, or `{"site": true}` for the migration's branch whole: 202 with the state, 404 for a component the plan lacks, 409 `busy` (someone looks at another commit) or `no-branch`; `POST /api/live/stop` stops it; see "Ver e testar" |
| say what is wrong with it (`POST /api/live/say`, **admin token**) | `<dir>/inbox.jsonl` (a problem only) + a `component-live-said` event | body `{"component", "verdict": "ok"\|"problem", "text"?, "width"?, "sha"?, "page"?}`; a problem needs text and is the card's `kind: "comment"` line |
| upload a Figma file (`POST /api/intake/design`, **admin token**) | `<drafts>/<slug>-<sha256:12>.fig` | the raw `.fig`, streamed, capped |
| answer a parked question (`ANSWER_QUESTION`) | `<dir>/questions.jsonl` + a `question-answered` event | the line `/parity:decide` writes: `{"id","ts","status":"answered","answer","by":"user"}`, with the signed-in person as `by`; `revision` (from `QUESTIONS`) refuses the answer when the question changed, and an approval requires it. With sign-in, an approval is answered only by a signed-in admin, and the line carries the hub's `seal` (see Aprovações). The reply carries `goOn: true` when the answer means "go on" (`retry`, `done`, `merged`, `seen`, `advance`, `spa`, `reload`), the run ended on a person and no other blocking question is open: the web app then starts the run by the same route and checks as "Retomar", for someone who may |

| raise the fix-round budget (`POST /api/budget`, **admin token**) | `budget.fixRounds` in `<dir>/migration.json`, at once, with a `state-set` event; `<dir>/inbox.jsonl` + a `budget-request` event, as the record | `{"id","ts","text","from":"owner","via":"hub","kind":"budget","fixRounds":<new total>,"reason"?}`; the total must exceed the current one |
| edit the route allow-list (`PUT /api/routes`, **admin token**) | `<dir>/routes.json` (atomic) + a `routes-changed` event | `{"allow":[…],"deny":[…],"updatedBy":"hub","updatedAt"}`; an empty or malformed `allow` is a 400 and nothing is written. `GET /api/routes` (hub token) returns `none\|valid\|invalid` plus an in/out preview of plan pages and already-seen routes, and `canEdit`: whether this hub would take the save (signed in: you are an admin; otherwise it has an `--admin-token`, which the page sends only with the save), false through another hub; `POST /api/routes/preview` previews a draft and writes nothing. The cockpit's "Rotas do escopo" section edits it; semantics in [scope.md](scope.md) |
| confirm the run contract (`POST /api/contract/confirm`, **admin token**; signed in: an owner or admin of the organization) | `<dir>/migration.json` (`autonomy`, and `stage`, `budget`, `qa.fixMode`, `intake`, and `target.platform`, `target.repo` as `owner/name`, `target.commerce`, `target.hosting` where state had none) + `state-set` and `contract-confirmed {by, mode, revision, decisions}` events | body `{"revision"}` from `GET /api/contract`, which shows source, scope, budget and autonomy (`mode` included: a recorded one wins over the intake's) with where each value comes from (`state`, `intake`, `default`, `unset`; a null PR limit that is not `unset` is "no limit"), `canConfirm` (false through another hub) and `open`: what still needs the owner. Refused (409) when the contract, or anything in the intake, changed since it was shown, when an item is open (no intake, an invalid one, a source nobody settled), or when it is already confirmed; a value already in state is kept. `autonomy.decisions` is `owner` unless the intake said `delegated`. Until it is confirmed (`autonomy.mode: autonomous` + `confirmedAt`) the run does not go on by itself. An agent cannot confirm it: the dispatch policy refuses `parity state … autonomy` and this route, and `parity state` writes no `autonomy` with `PARITY_AGENT` set. The cockpit's "Contrato da execução" section shows and confirms it |
| measure now (`POST /api/measure-now` `{kind: "parity"\|"cache"\|"scenarios", scope: "page"\|"milestone", page?, scenarios?}`, **admin token**; signed in: an admin; `POST /api/measure-now/stop`) | `<dir>/readings/runs/<run>/` + `measure-now-start` and `measure-now-end` events | a run in its own folder, read by nothing that scores (see "Measuring on demand"); refused (409) with the reason when a page asked is held by its loop, the machine has no room, another measurement runs, or the record has no candidate. `GET /api/measure-now` (anyone the hub lets in) returns `{asks, canAsk}`. A migration on this machine only. No CLI verb and no MCP tool |
| bring the source's changes in (`POST /api/drift-now`, **admin token**; signed in: an admin) | `drift-ask`, `drift-now-start`, `drift-now-end` events; cards through `parity qa file`; `source.reconciledTo` | read at once with no run loop going; with one, `202 {asked, waiting: true}` and its router reads it at the round's end (see "Bringing the source's changes in mid-run"); refused (409) on a live-only source or while a reading runs. `GET /api/drift-now` (anyone the hub lets in) returns `{asks, canAsk, liveOnly, run}`. A migration on this machine only. No CLI verb and no MCP tool |
| record production again (`POST /api/golden-again`, **admin token**; signed in: an admin) | `golden-again-ask`, `golden-again-start`, `golden-again-end` events; `.parity/golden` and `state.golden` (with `replacedAt`) when the new one replaces it | recorded at once with no run loop going; with one, `202 {asked, waiting: true}` and its router records it at the round's end (see "Recording production again"); refused (409) while no recording exists yet or one is being made. `GET /api/golden-again` returns `{asks, recordedAt, last, shots, canAsk, held, run}`; `shots` is `{done, total}`, one picture per page and device, while a recording is being made, else null. A migration on this machine only. No CLI verb (`parity golden replace` installs a recording made by hand) |
| turn a capability on or off (`PUT /api/capabilities`, **admin token**) | `<dir>/capabilities.json` (atomic) + a `capabilities-changed {by: "hub", from, to}` event | body `{"enabled":{"perf":false},"reason":"…"}`: only what changes, and a reason to turn anything off. `GET /api/capabilities` (hub token, MCP `CAPABILITIES`) returns `none\|valid\|invalid` with each state and its source (a default's reason also as a `reasonCode`: `login-test-none`, `cms-content-off`, `content-site`), and over HTTP `canEdit` (false through another hub: a remote migration is read-only there); `POST /api/capabilities/preview` answers `{stops, starts}` for the same body and writes nothing. An invalid file is a 409 on both: the hub never replaces it. The cockpit's "Capacidades da migração" section edits it; semantics in [capabilities.md](capabilities.md) |

The budget is the owner's: it needs the same `x-parity-admin` token as launching (the hub token
every agent-facing surface holds gets 403), it has no CLI verb and no MCP tool, and it wakes an idle
session like `parity task add`. The new total counts from the next decision of the run. The open questions that
waited only for it are answered (`by: budget`): a page's whose fix rounds were spent, and a round's verification held
because no round was left. A delegated run parks no question for a page out of rounds; its loop runs again. A run that
had ended waiting still needs "Retomar". The Overview says for an hour that the new total holds.

**Go-live readiness** (`parity readiness --dir <.parity> [--json]`, `GET /api/readiness`, MCP tool
`READINESS`) lists eleven items read from disk, each `pass | fail | unknown`: the score of record (below) vs `parity.target` (95 when none is recorded; the contract shows it), and every page of the plan with each group at its target ("A page's score" in `reports.md`),
open high/critical cards, login and checkout-to-Pix on the candidate, components measured identical
(default 90% of in-use), site index complete with legacy candidates decided, **coverage**, qa-sweep
with no open finding, no open perf regression, no parked question, drift report newer than the last
measurement.
An item whose `detail` names a command or a file also carries a stable `code` (additive: `no-target`,
`login-never`, `checkout-never`, `purchase-journey-never`, `site-index-never`, `plan-no-pages`, `sweep-never`,
`drift-never`, `drift-live-only`): the cockpit says the reason in plain words by that code and keeps `detail` under
"Ver o motivo técnico"; the CLI prints `detail` as before. A code the cockpit does not know shows `detail`.
**Perf and score stability** (shared by the migration and the standalone QA reader): `perf` counts only
checks that judged something. A check that was skipped, or that counted and compared nothing
(`compared: 0`, "nothing compared"), is listed as not judged and never as a pass. A pass needs the Core
Web Vitals check (`web-vitals-mobile` / `-desktop`) judged on a deployed candidate, read from the newest run that
judged it (a newer run that only judged requests/cache does not hide it); vitals measured on a local or LAN
candidate do not count. With no such reading the item is `unknown`, and a live finding (from the newest run that
judged any perf check) or an open perf card still `fail`s. This changes the migration reader too: before, perf
passed on the request and cache checks alone, because the vitals check (named `web-vitals-mobile` since it
split per viewport) was never matched. When a run published a `scoreBand`, the `score` item names it (and the
checks that changed between runs); it is information, never a verdict, because the band cannot tell a fix
(fail → pass while a migration converges, or skipped → pass after a `--flows none` loop) from a flake.
`inconclusive` runs are not comparable runs: they do not enter the band or the previous-run delta (a smoke run
scored 0 once made a 93 read as ±93). A report written before this keeps the band it was written with.
**The score of record** (#816, `src/migrate/score.ts`) is the one number every surface shows: the
readiness item, `RUN_OVERVIEW.scoreOfRecord` (additive; `{measured, score, status, runId, path,
declared, caveat}` or `{measured: false, reason}`), `coverage.score` / `coverage.scoreRun`, the
cockpit's first screen, the coverage list and the home cards (each
with the run id beside the number), and `/lite`. It is the run the orchestrator declared as the
round's closing measurement: the newest `source-run {source: "measure", runId}` or
`round-summary {runId}` event. With nothing declared (or the declared run unreadable, or measured
against another host) it falls back to the newest full paired run against the plan's prod, marked
`declared: false` with the caveat "not a declared closing measurement" (readiness: "não é uma
medição de fechamento declarada"). A `round-summary` that carries a `score` but no `runId` and is
newer than the declared run makes that run stale: the newest full run stands, the summary's own
numbers ride beside it as `reported {round, score, adjusted?}`, never in its place. `parity event
round-summary` stamps such a summary with the newest full paired run when it is written, marked
`runIdInferred: true`: a stamped id is a guess, so it is read like a summary with no run id, never as a
declaration. Never a run whose prod host differs from the plan's (a reference
comparison against the old site), a `partial` report, or a `--pages` subset smaller than the plan;
none left is "not measured", never the score of such a run. A chosen run with no verdict or an
inconclusive one is that measurement and reads `unknown`, not an older run's number. The `score`
events stay the per-round history (sparkline, score-over-rounds), not the current score.
**Coverage** (#810, from `parity coverage`) fails while any plan page is `partial` or `unseen`
(compared on one side only, on some viewports only, or never); its detail lists them with the reason
and links the first one's worksheet (`page:<path>`). A plan with no pages fails as "nada comparado",
never passes. A page waived by the owner (`parity coverage waive`, or *Dispensar* in the cockpit)
does not block and is counted as waived, not covered. Site-index route coverage is shown in the
detail and blocks only when `migration.json` sets `coverage.minRoutes` (a 0..1 ratio, e.g. `0.8`);
with the minimum set and no site index, it fails as nothing compared. `--milestone <id>` scopes it to one milestone (`parity milestones`): components and open cards on its pages and its flows are judged; the rest stay, labelled site-wide. The new-migration wizard's scope step shows the default "Fluxo de compra" milestone pre-filled and editable.
`unknown` (never measured) is not a pass: `ready` needs every item `pass`. Exit 0 ready, 1 something
fails, 2 nothing fails but an item could not be judged.
The cockpit's go-live panel (*Pronto para ir ao ar?*) groups the items as *Bloqueando* (fail, with
the action that opens its evidence), *Sem medição* (unknown) and *ok* (folded). For standalone QA
(`excluded` and `standalone` in the reading) it adds, under the verdict, the profile and the output
dir the runs were read from, a warning when another output dir also holds this site's runs
(`alsoFound`, not read), or the `qa.json` error alone when nothing was judged; and a *Fora da conta*
group listing every excluded item with its reason, never folded into *ok* and never counted: the
summary reads "N de M itens ok · K fora da conta". A migration has no `standalone`, and has `excluded` only
when a capability is off ([capabilities.md](capabilities.md#what-off-does)): it then shows the same group.

A reader never starts a run, opens a PR or edits the plan (an admin does, see "What it can change"); the plan-mutating MCP tools
(`SET_STATUS` …) stay refused, as on a read-only `parity mcp`.

Task status comes only from `task-status` events the run loop, the queue sync or the plugin's orchestrator records
(`received | queued | deferred | in-progress | done | dropped`, with `round`, `reason`,
`pr`). Until the first one a task shows as `sent`: the hub does not guess.

**Run state.** `stopped` when the last meaningful event is `loop-stop`, `run-parked`,
`paused`, `stale-background` or `stalled`; `stale` when nothing was logged for 30 minutes;
`no-events` for an empty log — never "running" by default. An agent with a start and no
logged stop is listed with a `suspect` flag after 6 hours.

## `/proxy` (side by side)

This is a hub without sign-in. With it, and after the [one-time admin sign-in](#the-admins-browser-on-this-machine),
the panes have another address: see [The side by side with sign-in](#the-side-by-side-with-sign-in).

Fetches **only the prod and candidate hosts** (`host:port` of `--prod` / `--cand`, plus the
candidate previews the hub has discovered); any other host, and any redirect that lands on
another host, is refused with 403. `/proxy?url=` still works and is what the panes open; the
page it returns is served **under the hub**, not at the site's address:

- `<base href>` is `/p/<scheme>/<host>/<path>` (under `/m/<id>` when scoped), and root-relative
  `href`/`src`/`srcset`, CSS `url(/…)` and `import("/…")` are rewritten to the same prefix. A
  request to `/p/<scheme>/<host>/<path>` fetches that origin's path, allow-list applied.
- Why for every origin, public or not: the hub usually runs on another machine than the browser,
  so a candidate on `127.0.0.1:4325` is the *hub's* loopback and a base pointing at it makes the
  browser fetch its assets from its own; and a public prod's scripts run on the hub's origin, so
  their API calls would go cross-origin to prod and die on CORS and cookies. Under the prefix the
  page's fetch/XHR, forms and cookies stay same-origin.
- The site's `Set-Cookie` is relayed with `Path=<prefix>/` (prod's and the candidate's do not
  collide), no `Domain`, no `Secure`, `SameSite=None` becomes `Lax`; those cookies go back
  upstream. The hub's own cookie and bearer token are never forwarded.
- A URL a client runtime builds at run time (`import("/_frsh/…")`) lands on the hub's root; the
  hub sends it back under the prefix named by its `Referer` (307). Hosts outside the
  allow-list (analytics, image CDNs) load straight from the browser.
- The first document request (`/proxy`) carries no site cookies (they are scoped to the prefix);
  later in-page navigations through `/p/` do, but are not `viewport=mobile`.

## Sign in with Studio

Off by default: a hub started without it works as the rest of this page says. With it, people sign in
with their deco Studio account, only members of the Studio organizations the hub names get in, and each
organization sees only its own migrations.

```bash
parity hub --config hub.json --public-url https://hub.example.com \
  --sign-in-org <organization id> --admins ana@example.com,<studio user id>
```

| Flag | Env | |
|---|---|---|
| `--sign-in-org` | `PARITY_HUB_SIGN_IN_ORG` | The organization's **id** in Studio (`GET /api/_me/organizations` lists yours), never the slug, which can be renamed. Several: comma-separated. Turns sign-in on |
| `--admins` | `PARITY_HUB_ADMINS` | Comma-separated Studio user ids or verified emails: the hub's operators |
| `--subscription-org` | `PARITY_HUB_SUBSCRIPTION_ORG` | One id of `--sign-in-org`: the hub operator's own organization, the only one that may also work on a [Claude subscription](#claude-credentials-per-organization). Unset, none may. `parity loop page --run` and `parity loop run` started in a terminal read only the variable, so set it instead of the flag when you use them |
| `--studio-url` | `PARITY_HUB_STUDIO_URL` | Default `https://studio.decocms.com` |
| `--public-url` | `PARITY_HUB_PUBLIC_URL` | Required off loopback, and `https`: Studio only sends people back to `https`, or to `http` on loopback. Read once at start |
| `--compare-url` | `PARITY_HUB_COMPARE_URL` | An origin used only for the compared sites, on another hostname. Without it the side by side stays off ([below](#the-side-by-side-with-sign-in)) |

These are flags or environment only, never `hub-settings.json`: the settings page must not be able to
change who gets in. An admin, a Studio URL or a compare URL without an organization refuses to start. The hub answers at
one address: a page opened at another one (`localhost`, the LAN address) is sent there, a call is refused.
A tunnel or a proxy in front must keep the `Host` header.

**Every migration has one owner**, the `orgId` of its entry in the hub's config file:

```json
[{ "id": "store-a", "dir": "/work/store-a/target/.parity", "orgId": "<organization id>" }]
```

- A launched migration gets the active organization of whoever launched it. Nothing in the request can say
  otherwise, and nothing inside `.parity/` is read as an owner: the agent writes there, and it travels with the
  repository. The config file is read at start, so a change to it needs a restart.
- **Without an `orgId` nobody sees it.** The start-up output names it, and an operator finds its id in the
  settings page (`unowned` of `GET /api/hub-settings`), with what to do: write the `orgId` in the config file. `--dir` has no place for an owner: use the config file.
- One directory listed under two organizations refuses to start.
- A **remote** entry follows the same rule: its owner is the `orgId` written here, never something the other hub
  says. Point it at a hub (or a `/m/<id>`) that serves only that organization.
- To anyone else a migration does not exist: `/m/<id>/…` answers the same 404, byte for byte, as an id that
  was never used, and lists, counts, tools and events leave it out. Being an operator does not change that.

**Several organizations.** A session is in one of the person's organizations at a time: the first in
`--sign-in-org` order, until `POST /auth/org` with `{"org": "<id>"}` picks another of theirs. The answers still
open under the previous one are cut. `GET /auth/session` lists them in `person.orgs`. A person removed from the
active organization is signed out, even while in another one; signing in again lands there.

**Switching, on the screen.** The active organization is in the header of every screen; with several, its menu
switches. A switch opens `/` again from nothing, in every tab of the browser, so nothing of the previous
organization stays in the page, in its memory or in its address. A migration's old address, reached with Back,
answers the 404 above.

- **A page never acts in another organization.** The session is one for all tabs, and the addresses without
  `/m/<id>` mean "the active organization's migration". So each call says which organization its page was opened in
  (`X-Parity-Page-Org`), and the hub answers `409` with `org-changed` when the session is in another. That value
  can only refuse: what is served is always the session's. A write that does not say it is refused too when the
  hub serves several organizations, except on `/mcp`, whose clients are not pages.
- The tabs tell each other about a switch, and one that missed it finds out at its next read. An image or the event
  stream cannot say its page; the stream is cut at the switch, and the page looks before opening another.
- **What the browser keeps**: the theme (`parity.theme`) and the synced scroll (`parity.syncedScroll`) in
  `localStorage`, and in a hub without sign-in the typed admin token (`parity-admin`, in `sessionStorage`) or the
  key of the one-time sign-in (`parity-admin-key`, in `localStorage`; it opens nothing without its cookie). None
  holds a migration's data. The address does (`page`, `sheet`, `cand`, `#card=`: paths, ids and component names),
  and so does the browser's own history of visited addresses, which a switch does not erase. With sign-in on,
  the migrations' images are not cached.

**What a member sees.** The controls the hub would refuse are off, with the reason: answering a question, sending a
task or a message, capturing both sides, raising the budget, the route list. New migration, the general chat and
the Claude accounts say that they are the operators'.

**The MCP App** (`ui://parity/hub`) reaches the hub through its host's MCP client, which has no browser session, so
with sign-in on every call is refused and the App says so instead of opening empty. A call that does carry a
session gets the same view as the web: the tools see the active organization's migrations only. A poll that only
fails (a timeout, a restart) keeps the last data on screen and says that the refresh failed; the App leaves the screen
when the first load fails, when the hub refuses, or when the session no longer sees that migration.

**What is one for the whole hub**, until each organization has its own machine (#909, slice d):

| | With sign-in |
|---|---|
| New migration (`/new`, drafts, `.fig` upload, launch) | Operators only. The launched agent runs on the [organization's Claude credential](#claude-credentials-per-organization) and does not start without one |
| The hub's own Claude accounts, and the machines that lease them | Operators only, and never used for what the hub starts for an organization |
| General chat | Operators only, on the organization's Claude credential; off with several organizations |
| Notification webhook, deco.chat room, default `--prod` / `--cand` | Reach that organization's migrations; with several organizations, none |
| `GET /api/capacity` outside a migration | Operators only. Inside one, it is the load of the machine, which every organization shares |
| `GET /api/hub-settings` | Others see which keys are set, not their values |

This separates what the **hub answers**. The agents of every organization still run as one user on one
machine: one of them can read another's files, the config file included, and a repository that carries a
symbolic link out of its `.parity/` is followed. Do not put organizations that do not trust each other on one
machine before slice d.

**Membership.** Studio's list of the person's organizations is the only proof. It is read at sign-in and
again when the last confirmation is 4 minutes old and the person is using the hub. No confirmation is
honoured after 5 minutes: a person removed in Studio is out by then, open event streams included (within
seconds more), and when Studio does not answer, access is suspended until it does. An organization that
enforces SSO is missing from Studio's list until the person has signed in through it, so it reads as "not a
member". A session lasts at most 7 days; sessions live in memory, so a restart asks people to sign in again.

**Roles.** An *admin* saves the route list, raises the budget, answers questions, sends tasks and manages the
organization's Claude credentials. Everyone else
is a *member*: reads and follows. The role is the one in the active organization.
Studio does not send the person's role today, so the admins are the ones in `--admins`. If the
organizations list starts to carry a `role`, `owner` and `admin` count as admin (alone or in a
comma-joined list) and any other role is a member. The people in `--admins` are the *operators*: admins in
each organization they belong to, and the only ones for what is hub-wide (settings, and the table above).
The route list records who saved it.

**What stops working with sign-in on**

- **The hub token and the admin token open nothing**, in a URL, a cookie or a header: a shared secret would
  outlive the person who left. So these get `401`: MCP clients on `/mcp` (Claude, the MCP App in a host),
  `parity chat say` (the agent cannot answer in deco.chat; the hub still posts questions and alerts there),
  another hub that lists this one as a remote, and scripts using the bearer. Tokens issued per person or
  organization come later; until then, keep a hub those clients need without sign-in.
- **`/proxy` and `/p/` on the hub's own address** are refused, for local and remote migrations: there the
  compared sites' scripts could read and write the hub as the person who is signed in. The side by side and the
  previews need [an address of their own](#the-side-by-side-with-sign-in); without one the screen says so, and
  "Ver site" opens the site's own address.
- `--trust-access` cannot be combined with it. Access can stay in front, without the flag.

**What stays as it is**: `/api/claude-accounts/lease` and `/report`, with a machine's own credential, and
deco.chat's signed webhook.

**How it works.** OAuth 2.1 authorization code with PKCE (S256). The hub registers itself with Studio once and
keeps the client id in `~/.config/parity/hub-sign-in.json` (0600, no secret in it); if that client is ever
deleted in Studio, delete the file and restart. `state` is tied to the browser by a 10-minute `Lax` cookie and
works once. The session cookie is `HttpOnly; SameSite=Strict` (`Secure` and `__Host-` on https) and holds a
random id, new at each sign-in; the hub keeps only its hash. Studio's tokens stay in the hub's memory: never on
disk, in a log or in a browser, and never accepted as a login (they do not say which app they were made for).
Every write needs the hub's own `Origin`. The only answers without a session are the app's shell and bundle,
`/manifest.webmanifest`, `/auth/*` and the two machine doors.

### Claude credentials per organization

With sign-in on, each organization brings its own Claude credential, under Configurações › Contas do Claude. An
admin of the active organization adds, checks and removes; a member sees the names and no control.

- **API key only, but for the operator's own organization.** A subscription (Pro, Max, Team) is refused by the server
  for any other, and stays off unless Anthropic approves that use in writing. The organization named by
  `--subscription-org` may paste the token of `claude setup-token` in the same field. It is asked again at each use: a
  hub started without the flag no longer hands out one that was saved. Such a credential does not go through the
  model relay: a container does not get it, and a joined computer of that organization is lent it with each task. Without sign-in, all the ways
  in [Claude accounts](#claude-accounts-settings-contas-do-claude) work as before.
- **The organization is the session's.** Nothing in a request is read as one. A name that belongs to another
  organization answers the same 404 as one that was never used, and is free to use here.
- **Accounts from before stay the operator's.** They are not shown to an organization, and what the hub starts
  for an organization never runs on one.
- **"Verificar" costs nothing** for an API key: it lists models (`GET /v1/models`) and runs none. A subscription is
  asked for one token, which also brings its limits. `401` marks the key as refused
  and it is not handed out again until a check passes. Any other failure decides nothing. A key nobody checked is used.
- **Several accounts take turns.** The pencil of each sets its share of the 5-hour session and of the week, the hours it
  may work (an overnight window is fine: 00:00 to 06:00) and, if wanted, the agents and models it is kept for; the pause
  button takes it out. Before each agent starts, the hub passes over an account that is paused, outside its hours, at its
  share, at its limit, refused or expired, and uses the first of the others: one with hours of its own while they last,
  then name order. The share is judged by what Anthropic says the whole account has used, its person's own use included,
  read again at most every two minutes while a share is set; an agent already running ends on the account it started
  with. An API key has no such windows, so it takes hours and no share.
- **A margin before the real limit.** "Margem antes do limite" (`marginPct`, 0 to 99, default 0 = off), one for all the
  organization's subscriptions: with 10, an account is passed over from 90% of its week or of its 5-hour session, until
  that window resets. It is judged by the same reading as the share, and the lower of the two applies. An account with
  no reading yet is used, and an API key is not concerned. With every account inside the margin the run waits for the
  first one back. (The machine's own pool has its own margin, over the estimate, and there it only prefers another account.)
- **At a usage limit the work goes on.** The account rests until the reset Anthropic gave, and a minute later the same
  work starts on the next. Only when none may work does the run wait, until the first is back.
- **What 1% of a week is worth is measured, and its history kept.** Anthropic publishes no number for it and it changes,
  so the hub derives it: the list price of the agents that ended on a subscription, over the points its week moved
  between two readings (`src/llm/week-value.ts`). One entry per account and week in `.week-values.json`, never compacted,
  gone with the account; `weeks` in the view. "Uso de LLM" says the US$ per 1%, how it moved from the week before, and
  how much of a week the migration used; with the account's `brlMonth` ("Mensalidade em R$") also R$. Under 3 points it
  says "ainda sem medida". The list price counts each token at its own rate (a cached read is the cheapest), but how
  Anthropic weighs them against the week is not published: each entry also keeps the tokens per model, so the screen
  says whether a changed value came with the same mix of cache and models (the limit moved) or with another. Use of the account outside the hub moves the points and not the dollars: the value is a floor.
- **The screen says which one runs** ("Quem roda as migrações de Acme"): the credential in use now, marked "em uso" in
  the list, and the next one if it is refused or expires, read the way the server picks (`orgInUse` in
  `packages/cockpit/src/lib/accounts.ts`, held to `credentialFor` by a test). A credential passed over says why. On each
  subscription, the organization's admins see its week and its 5-hour session as Anthropic measured them, with the time
  of the reading: never an estimate. Opening the screen reads the ones with none or an old one (one token each). An API key says it has no such
  limit. With sign-in, the machine's own accounts are drawn apart ("Contas desta máquina", for who operates the hub
  only), saying what they serve; what does not use the organization's credential yet is said once, at the end.

Routes: `GET` / `POST /api/org-accounts` (`{label, token}`), `POST /api/org-accounts/probe/<label>`,
`PUT /api/org-accounts/accounts/<label>` (`{cap5h, capWeek, brlMonth, window, roles, models, parked, token}`, each optional),
`PUT /api/org-accounts` (`{marginPct}`), `DELETE /api/org-accounts/accounts/<label>`. They are 404 on a hub without sign-in.

**What runs on it.** Launching a migration and the general chat, the two agents the hub starts today. Without a
valid key they are refused (409), saying what is missing: the machine's own login is never the fallback. In a
launched session Claude Code may ask once whether to use the key it found (the launch then answers
`dialog-open`): in Claude Code's documented order of credentials, the session runs on that key whatever the answer. **Not covered:** an agent somebody starts by
hand on the machine, and a machine that leases from the hub, use the operator's accounts as before. The key must
be given to tmux over stdin, which needs tmux 3.2 or later.

**At rest.** `claude-accounts/.orgs/<sha256 of the organization id>/`, the layout in
[What is stored](#what-is-stored-and-where), with each key encrypted (AES-256-GCM; the organization id and the
name are authenticated with it, so a value moved to another record does not open). The encryption key is:

- `PARITY_HUB_CREDENTIALS_KEY`, 32 bytes in hex or base64 (`openssl rand -hex 32`), never a passphrase. The hub
  removes it from its environment at start, so what it launches does not inherit it; or
- without the variable, `~/.config/parity/hub-credentials.key` (0600), made the first time it is needed.

A key that is lost, wrong or readable by other users blocks every credential, and no new one is made in its
place: put the right one back. If it is gone for good, delete `.orgs/` and have each organization add its key again.
**Keep the two apart in backups**: whoever has the file and `.orgs/` has the credentials.

**What this does not protect from.** Code that runs as the hub's own user reads the key file, or the hub's memory.
Today the agents of every organization run as that user, on one machine, so an agent of one organization can reach
the credential of another; the variable makes that harder, not impossible. Organizations that do not trust each
other need separate machines until slice d. Removing a key here does not stop an agent that already has it:
revoke it in the Anthropic Console.

### Git, CMS and commerce credentials per organization

Under Configurações › Credenciais, with the same rules as the Claude keys: an admin adds, checks and removes, a
member sees names and kinds, a value never comes back, and another organization's answers 404. Same encryption key
and same blocking. They are stored in `.orgs/<sha256 of the organization id>/.<kind>/`, and the kind is authenticated
too, so a value moved to another kind does not open.

**Who gets them.** The agents of a page loop, started from the hub or with `parity loop page --run`. Each agent gets only
what its work needs, from one table (`AGENT_CREDENTIALS` in `src/hub/agent-grants.ts`):

| Credential | Agents |
|---|---|
| `github` (a classic token needs `repo` and `workflow`; a fine-grained token or an App, contents and workflows write) | `builder`, `fallbacker`, `fixer`, `perf-optimizer`, `porter`, `qa`, `reviewer`, `security` |
| `vtex-cms` | `cms-writer` |
| `nuvemshop` | `catalog-migrator` |
| none | every other agent, the `triager` included |

- **One that is missing stops the dispatch** before the agent starts, and says what an admin has to add. Without the
  Claude key or the GitHub credential the loop does not start at all (`409`), because no page can be finished.
- **The organization is the migration's `orgId`.** With two credentials of one kind the dispatch stops too: nothing
  records yet which one a migration uses, and the hub does not choose where to write.
- **The machine's logins are taken out**, for the agents that get nothing too.
- **The agent may use it only through its tool.** A command whose text names, prints or replaces the token, carries its
  value, or prints the whole environment (`env`, `export -p`, `/proc/*/environ`, `ps e`, `make -p`, `jq -n env`, inline
  code that reads all of `process.env` or starts one of these) is refused. So are `${!name}`, which reads a variable
  without naming it, `gh auth` (except `status`) and `git credential`. **This reads the text of the command and is not a
  sandbox**: a script the agent writes to a file and runs can still read its environment, and so can a form of command
  the policy does not know. A CMS publish, a deploy, and here also
  `parity catalog load`, `rollback`, `import` and `assets` with `--yes`, wait for the owner's approval.
- **It is only in the agent's process**: in no file, argument, URL or event of parity. The step ledger takes the exact
  value out of what the agent prints. Claude Code's own session file does not.

**The hub's own `git` and `gh` for a migration** run on its organization's GitHub credential too, with the machine's
logins taken out the same way: the fetch of an agent's worktree, the push of unfinished work, the reads of PRs and
deploys in a page loop, the `parity` steps the loop runs, and the PR badges of the board and of a card. Without the
credential they fail with the reason and nothing runs on the machine's login instead: a badge stays grey.
In the worktree of a step that writes code (`template-bootstrap`, `workflows`, the transpiler), where third-party
code or an agent ran, only `fetch`, `push` and `ls-remote` carry it, and only when no setting of the repository can
read it; `add`, `diff` and `commit` run with no credential and none of the hub's variables, so a filter planted
there sees neither. Before each step that writes, the preflight refuses a classic token without the `workflow`
scope: the template copy and the transpiler's output carry workflow files, which GitHub refuses at the push. An
`origin` pushed over ssh uses the user's key and is not checked. A fine-grained token or an App does not say its permissions; the run records that once (`credential-scope`, `unknown`)
and goes on.

**Not even the machine's files.** These calls, the clones of a launch, the launched session and the general chat
also run with an empty `GH_CONFIG_DIR`
(`~/.config/parity/gh-none`) and with git reading neither the user's nor the system's config file (`GIT_CONFIG_SYSTEM`
at the null device, `GIT_CONFIG_GLOBAL` at a file of parity's own), so a `gh` login in its config directory, a
credential helper per address, an `insteadOf` or an `http.extraHeader` saved on the machine does not apply. What is
kept of those files, in `~/.config/parity/git-kept.gitconfig` (mode 0600, written once per hub process): `http.proxy`,
`http.sslCAInfo`, `http.sslCAPath`, `http.sslBackend`, `http.proxySSLCAInfo`, `init.defaultBranch` and the commit
author (`user.name`, `user.email`), below the repository's own settings, so a target's own author wins; an author set
by folder (`includeIf`) is not kept, so set `user.name` and `user.email` in that repository. A proxy with a
password in its address (`user:password@`), and a proxy or a certificate for one address only (`http.<url>.*`), are
not kept: set them with `HTTPS_PROXY` / `GIT_SSL_CAINFO`, which pass as they are. A `gh` login kept in the system's
keychain instead of its config directory is not hidden by the empty directory: calls to github.com use the
organization's token first, but a `gh` call to another host in this scope could still find the machine's login. The `target-repo` step gives git and `gh` only what they
read of the hub's environment (path, home, locale, proxy, certificates and the credential), not its model keys.

**No credential, or one GitHub refuses**, ends the step waiting on one question, `run: github credential`, that says
what is missing: an admin adds or replaces it, then answers `retry`. A credential removed in the middle of a run, or one
GitHub answers `401` / `Bad credentials` / `Authentication failed` to, ends there as well, not in retries. This holds
for every step of the run (`discovery` to `scaffold`, porting, the round's verification, the go-live sources, the perf
optimization and the go-live gate) and for the preflight before a write, which asks this question instead of
`run: preflight`. A try that ran into it before the answer is not counted as a failure, so the step is not handed to a
person as "failed twice" after the credential is fixed. A failure that is not about the credential (no network, a
branch that does not exist, a merge conflict, a `404`) is the failure it is, and asks nothing about it. Without sign-in
nothing is asked: a refusal is a failure, as before.

**The migration launched from the project form and the general chat** are not dispatches. They are Claude sessions
that run `git` and `gh` themselves, so with sign-in they need the organization's GitHub credential as well as its
Claude key (`409` without it, saying what is missing). The clones of the launch use it too. The session also gets the
organization's CMS and Nuvemshop credentials when it has exactly one of each; otherwise those are taken out. Like the
hub's own calls, they read neither of git's config files nor `gh`'s directory (above): the user file they get is
`git-kept.gitconfig`, so a `git config --global` they run writes there, and the hub writes that file again before its
next call reads it. They run as the hub's user with no policy in front, so this hides the machine's logins from them
and does not lock them away: a session can still open `~/.config/gh` or `~/.gitconfig` by path. Without sign-in they
run with the hub's environment, as before.

**Not covered.** The general chat is one conversation for the whole hub, whichever organization sends the message.
The hub's calls that belong to no organization keep the machine's environment: the operator's settings and the
cockpit (`parity cockpit` has no sign-in), and the local reads of unpublished work in a worktree, which reach no remote.

| Kind | Add with | Reaches a child as | Read by | "Verificar" (a GET; `401` = refused) |
|---|---|---|---|---|
| `github` | `token` | `GH_TOKEN`, and `git` over https through `gh` | `gh`, `git` | `api.github.com/rate_limit` |
| `vtex-cms` | `token`, `account`, `store` | `VTEX_CMS_TOKEN`, `VTEX_CMS_ACCOUNT`, `VTEX_CMS_STORE` | `parity cms` | the account's list of CMS stores |
| `nuvemshop` | `token`, `store` | `NUVEMSHOP_ADMIN_TOKEN`, `NUVEMSHOP_STORE_ID` | `parity catalog` | the store's own record |

There is no kind for Shopify or for VTEX app keys: nothing in parity reads one. The account and the store are sealed
with the token and are not shown. A VTEX token lasts about a day and the hub does not renew it: its expiry is shown,
and an expired one is not handed out.

Routes: those of the Claude keys with the kind after the prefix, `/api/org-accounts/<kind>`, without `login` and `import`.

**In code.** `createOrgAccounts(...).toolsFor(org, { github: true, "vtex-cms": "store-a" })` returns `{ env, secrets }`
for a child process, or `{ error }` naming everything that is missing. `true` means the only one of that kind: with
several it is an error, because choosing would write to the wrong store. The organization is the migration's
`orgId`, never something a request says. Entries that are `undefined` must be *removed* from the child's environment.
That environment:

- drops the machine's variables for all three kinds, the ones not asked for included;
- keeps `git` from the machine's credential helpers and SSH keys: GitHub remotes go over https with the
  organization's token, and any other SSH remote fails;
- gives `vtex-cms` a token VTEX refuses when it was not asked for, so that it does not open the machine's session.

It is only the environment. `gh`, `vtex-cms` and git keep logins in files too, and a child can open them by path; `git`
in a child without a GitHub token still reads `~/.netrc`; and `vtex-cms` takes the commit author from the machine's
session unless given `--author`. That ends when each organization has its own machine.

### Two hubs on one host

Two hubs on one host share cookies, because cookies ignore the port. A hub never forwards another's to a
proxied site, but a site proxied by an open hub on `127.0.0.1` runs on the same host as a signed-in one
there: do not run both on one machine for people you do not trust.

### The side by side with sign-in

`--compare-url` gives the compared sites an origin where there is no hub to abuse:

```bash
# deployed: both names reach the same hub, on the same port, with the Host header kept
parity hub … --public-url https://hub.example.com --compare-url 'https://*.compare.example.net'
# on this machine
parity hub … --compare-url 'http://*.localhost:4400'
```

**Which address.** Cookies ignore the port, so it must be another *hostname*; the hub refuses to start with its own
name on another port, with a different scheme, with plain http off loopback, and with `*.localhost` when the hub
itself is at `localhost` (plain http has no `__Host-` cookies, so a subdomain could plant one).

- **With `*.`**, each compared site of each migration gets its own host (a random label, new at each start) and is
  served at its root. So no two sites share storage or cookies in the browser, and `location.pathname` is the site's
  own: a site that decides by its path (a header that is transparent on the home only) is drawn as on its own address.
  The mobile view is asked for by site: in one browser, a site's requests carry the device of its last opening. It needs wildcard DNS and a wildcard certificate. **Required when the
  hub serves several organizations**: on one origin, the sites of one could read what another's stored.
- **One plain hostname** is accepted with a single organization. Its migrations then share `localStorage`,
  IndexedDB and script cookies with each other, and a hostile site could read a pane of another migration that is
  open. If the hub later serves another organization, change the hostname. Here, and for a migration that lives in
  another hub, each site is served under a path prefix (`/c/<key>/p/<scheme>/<host>/`), which the page's scripts see:
  **a site that decides by its path can look different from its own address.** Check such a difference on the site
  itself before you call it one, or use a `*.` address.
- Prefer a **domain with nothing else on it** over a subdomain of the hub's. Cookies that other services set for
  the whole parent domain would be readable by the compared sites and sent to them. For the same reason use
  `*.localhost` and not `localhost`, where every local server's cookies are.

**How a pane opens.** The app asks its own origin, `GET /m/<id>/api/pane?url=…&viewport=…`, which goes through the
normal gate and answers a redirect with a *grant*: one use, one minute, tied to the session, its active
organization and the migration. `/c/<key>/enter` on the other origin trades it for an `HttpOnly` cookie good for
that pane's host and migration only, and drops it from the address. A link from one compared site to another opens the second on
its own host the same way (`/c/<key>/proxy?url=`). Every request there checks the session again, with the same
membership rule as the hub: signing out, being removed or switching organization ends the pane's access (what is
already drawn stays on screen until it is closed). The grant and the cookie are random ids kept in the hub's
memory, and open nothing on the hub's origin.

**What that origin answers**: the proxied pages, with the same host allow-list as `/proxy`. Every hub route is a
404 there. Nothing that identifies the person reaches the compared site: not the hub's cookies, the grant or the
`Referer`, nor the headers and cookies the usual identity proxies add (Cloudflare Access, oauth2-proxy, Google
IAP and similar). If yours uses others, keep it off this hostname. The page can see the hub's origin, since it is framed by it.
Service workers are refused, because one could intercept other panes.

**On a sibling subdomain** the compared sites are *same-site* with the hub, so the browser does send the `Strict`
session cookie with a request they make to it. That gives them nothing: writes need the hub's own `Origin`, no
answer has CORS headers, the hub cannot be framed, and a request marked `Sec-Fetch-Site: same-site` or
`cross-site` is refused unless it opens a page in a tab. What is left: such a site can fill the domain's cookie
jar until the hub's cookie is dropped (the person signs in again), and a browser older than `Sec-Fetch-*` (Safari
before 16.4) lets it show, not read, the hub's images. An unrelated domain has neither problem.

**What does not work there.** *Annotate* is off, with the reason on the screen: it read the page directly, which two
origins do not allow. Synced scroll and "open in side by side" go by `postMessage`, each side checking the other's
window and origin. The pane's cookie is `Secure; SameSite=None; Partitioned`: tested in Chromium, over https and on
`http://*.localhost`. Safari keeps no `Secure` cookie over plain http, so on loopback use Chromium. A pane without
its cookie says so and asks for a reload.

## Security

- Loopback with no token is open (same trust as `parity cockpit`). **Any other `--host`
  refuses to start without `--token` / `PARITY_HUB_TOKEN`.** A source with the cockpit's writes on
  refuses any non-loopback host, token or not.
- Web: `?token=` once, then an `HttpOnly; SameSite=Strict` cookie holding a hash of the
  token. MCP: `Authorization: Bearer <token>`. Comparison is constant-time.
- No CORS headers, ever. A request with an `Origin` that is not the hub's own host is
  refused (the MCP spec requires Origin validation). Without a token, the `Host` header
  must be loopback (DNS rebinding).
- It is **plain HTTP**: on a shared network anyone who sees the token (or the cookie) can
  read the run and send it tasks. Home network only, until you put TLS and identity
  in front: see [Reach the hub from anywhere](#reach-the-hub-from-anywhere).
- A hub outside loopback without [sign-in](#sign-in-with-studio) still starts with only the shared token:
  whoever has it sees every migration, and nobody can be removed without changing it for everyone.
- It serves what is in `.parity/`; do not point `--dir` at a directory holding secrets.

### The admin's browser on this machine

`parity hub` on `127.0.0.1` (the default) or `::1`, without sign-in and without `--trust-access`, prints one more line:

```
  admin  http://127.0.0.1:4400/admin/enter?once=…
```

Opened within 10 minutes, once, it signs that browser in as the admin: launching, starting, pausing, the settings and
the rest ask for no token there. It lasts until the browser drops its session cookies or the hub stops. For a new
address without stopping the run, send the hub `SIGUSR2` (the line above says the command with its pid): it prints one
to its own terminal, and the browser that opens it takes the other's place. The admin token (`--admin-token`) works as it always did, there and everywhere else.

- **Only on a terminal.** With the output in a pipe or a file the line is not printed: it would be a secret on disk.
- **Only directly.** The request must name the exact address the hub listens on, with no header that a proxy or a
  tunnel adds (`X-Forwarded-*`, `Forwarded`, `Via`, `CF-*`…). So not `localhost`, and not with `--host localhost`,
  which can also be another program's `::1`.
- **Two halves.** An `HttpOnly; SameSite=Strict` cookie, and a key the app keeps in `localStorage` and sends as
  `x-parity-admin`. Cookies ignore the port, so a preview on another port of `127.0.0.1` receives the cookie; it cannot
  read the key. A write needs both, and the hub's own `Origin`: another port, another name or none is refused.
- **The side by side moves.** The compared sites' scripts, the candidate's written by agents, would run where the
  session is. From the sign-in until the hub stops, `/proxy` and `/p/` answer 403 at that address, for every browser,
  and the app opens the panes on `http://*.localhost:<port>`, as [with sign-in](#the-side-by-side-with-sign-in).
  *Annotate* is off there; it still works at `http://localhost:<port>`, where nobody is the admin.
- The sign-in clears what this address had stored in the browser (theme, a remembered token), because a compared site
  that ran there before could have left a service worker. **Close open tabs of compared sites first**: one that is
  already running stays on that origin until it is closed.
- The hub drops `PARITY_HUB_ADMIN_TOKEN` from its environment at start, so no agent inherits it.

What it does not stop: an agent that runs as your OS user without a container can read what you can. That includes
`~/.config/parity/hub-settings.json` (an `adminToken` saved there), `--admin-token` in the process list, your browser's
profile, and, in `tmux`, the terminal where the address was printed, until it is opened. Run untrusted work in the
[container worker](#where-a-task-runs-the-local-and-the-container-worker).

## Reach the hub from anywhere

The hub speaks plain HTTP with a shared token. To open it from a phone off the home network, put
a Cloudflare Tunnel (TLS, no inbound port) and a Cloudflare Access application (email login) in
front. Access goes **in front of** the token, not instead of it: the token is one string in a URL
that ends up in browser history and screenshots, while Access gives per-person identity,
one-time-PIN or SSO login, revocation and an audit log. The hub still requires its token on
every path Access does not cover (LAN, CLI, `claude mcp add`).

Do not use a quick tunnel (`cloudflared tunnel --url ...`) for anything but a connectivity
smoke test: it publishes a random `trycloudflare.com` URL with **no Access**, so only the token
stands between the internet and the run.

### 1. Install `cloudflared` (no sudo)

```bash
mkdir -p ~/.local/bin && curl -fsSL -o ~/.local/bin/cloudflared \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
chmod +x ~/.local/bin/cloudflared && ~/.local/bin/cloudflared --version
```

### 2. Named tunnel (needs a Cloudflare account and a domain on it)

```bash
cloudflared tunnel login                      # opens a URL: authorise the zone
cloudflared tunnel create parity-hub          # prints the tunnel id, writes ~/.cloudflared/<id>.json
cloudflared tunnel route dns parity-hub hub.example.com
```

`~/.cloudflared/parity-hub.yml`:

```yaml
tunnel: <tunnel id>
credentials-file: /home/<user>/.cloudflared/<tunnel id>.json
ingress:
  - hostname: hub.example.com
    service: http://127.0.0.1:4400
  - service: http_status:404
```

Run it with `cloudflared tunnel --config ~/.cloudflared/parity-hub.yml run parity-hub` (in tmux,
or as a `systemd --user` unit; `loginctl enable-linger` keeps it alive after logout).
The hub can then bind `127.0.0.1` only: the tunnel connects over loopback, which also closes
the LAN. (Loopback with a token still checks `Origin` against `Host`; cloudflared forwards the
public `Host`, so they match.)

### 3. Access application

Zero Trust, Access controls, Applications, Add, Self-hosted: hostname `hub.example.com`; a
policy **Allow** with *Emails* = the owner's address(es), identity provider One-time PIN.
Session duration 1 month so the phone does not ask every day. Nothing else: no Bypass policy.

### 4. `--trust-access` (optional)

```bash
parity hub --token "$T" --trust-access --access-team <team> --access-aud <AUD tag>
# or PARITY_ACCESS_TEAM / PARITY_ACCESS_AUD
```

The team name is in Zero Trust, Settings; the AUD tag is on the application's overview. Access
adds `Cf-Access-Jwt-Assertion` to every request it admits; the hub accepts the request without
the token only if the JWT verifies against the team's JWKS (RS256 signature, `aud`, `iss`,
`exp`; keys cached for an hour, refetched on an unknown `kid`). The bare header is never
trusted: the hub also listens on the LAN, where anyone can send it. It does **not** unlock
launching a migration, which keeps its separate `--admin-token`. It requires `--token`, so the
LAN path keeps working.

### 5. The Claude app's MCP connector

The connector (claude.ai and the mobile apps) calls `/mcp` from Anthropic's cloud. It supports
authless or OAuth servers; it cannot send a custom `Authorization` header, so the bearer token
and an Access *service token* (`CF-Access-Client-Id/Secret` headers) are both unusable there.
The browser cookie of Access is not either, since there is no browser.

Recommended: enable **Managed OAuth** on the Access application (Applications, Edit, Advanced
settings). Access then acts as the OAuth 2.0 authorization server for the hub's hostname,
including dynamic client registration and RFC 8414 metadata, enforces the same email policy
(the user logs in once in a browser window), and forwards the signed JWT to the origin, which
`--trust-access` validates on `/mcp` too. In the connector settings add
`https://hub.example.com/mcp` with no credentials. Redirect URIs of the connector must be
allowed in the Managed OAuth settings (`https://claude.ai/api/mcp/auth_callback`; add the
mobile one if the connector reports a redirect error). Tokens are opaque and short-lived (15
minutes by default, refreshed); the hub never sees them, only the JWT.

Caveat: enabling Managed OAuth changes Access's `401` behaviour for the whole hostname (clients
get an OAuth challenge instead of a login redirect); browsers are unaffected. This was not
exercised end to end from the Claude app when this was written. If it fails, the fallback is to
keep Claude Code and other bearer-capable clients on `claude mcp add --header` through the
tunnel with a service token (add a second Access policy *Service Auth* for it), and use the
phone's browser for the web app.

## Connecting an MCP client

```bash
claude mcp add --transport http parity-hub http://<host>:4400/mcp \
  --header "Authorization: Bearer $PARITY_HUB_TOKEN"
```

Transport: stateless Streamable HTTP (2025-06-18) — one POST per message, JSON
responses, `202` for notifications, `405` for `GET`, no session id.

## MCP App

The MCP App is the React cockpit built as one self-contained file (`packages/cockpit`,
`vite.config.mcp.ts`: vite + `vite-plugin-singlefile`, system fonts, under 700 kB, asserted in
`tests/hub/app-bundle.test.ts`). It ships beside the browser app as `dist/cockpit/mcp.html`;
without a build the resource falls back to the lite page.

### Agent personas

Every agent appears in the cockpit as a persona (`packages/cockpit/src/lib/personas.ts`: name, pt-BR
role, colour) with an illustrated avatar: the board assignee, the card detail, "Agents now", each step of
a card's route, the Activity tables and the loop tooltips. The faces are drawn once by
`bun packages/cockpit/scripts/gen-avatars.ts` (DiceBear Notionists, CC0, see `NOTICE`) and committed;
nothing is fetched or drawn at runtime. The MCP single-file build leaves the faces out (they would blow
its size budget) and shows the persona's colour with initials. An unknown agent type falls back to
initials. `tests/cockpit/personas.test.ts` fails when an `agents/*.md` has no persona.

Seven screens: Overview, Board, Tasks (with a "send to the run" box, `TASK_ADD`), Activity, Sessions (the browser's
own screen, with each agent's conversation through `SESSION_CHAT {key, before?, call?}`), Approvals (below) and Waiting on
you (`ANSWER_QUESTION`, an option or free text). There is no side-by-side: pages open in the
browser through `ui/open-link`. Screenshots are not available (no network for images).

**Activity** is the browser's own screen in both places: the event log filtered by kind, agent and text, grouped
by local day. While the top of the list is in view, new items appear there. Once the reader scrolls past it nothing
is inserted: new items that pass the filter are counted in a button, and pressing it shows them. An item is a row, so
a repeat (×n) or the end of an agent already listed updates its row and is not counted. They come from the
`NEW_SINCE` polling (the event stream in the browser), with no timer of their own. An empty log, a filter that
nothing passes and a log that could not be read are three screens; a failed read after a good one keeps the list
and says that it may be incomplete.

**Empty screens** (browser hub) say what will appear there, after which step, and the step the run is on now
(`cockpit/src/lib/empty-words.ts`, from the overview's `setupSteps`): Quadro (a card per component to port and per
defect the hunter finds, once pages are being ported), the open cards in Tarefas, and Lado a lado, whose candidate
the hub previews itself (`preview-run.ts`) once pages are being ported, one more per port or fix: it no longer tells
anyone to run a server by hand. Tarefas says what happens to an owner task (see "Owner tasks in a run the hub
drives").

In the browser hub each event reads in plain Portuguese (`cockpit/src/lib/event-words.ts`): a label for every type
the repo emits (a test lists them from the code, with a floor, and fails on one without words; a type that still
arrives without words reads as its name in words), a line with the step, the numbers and the target ("inventário:
733 rotas, 42 modelos de página…", "começou: Plano das páginas (2ª tentativa)"), a result for every step's end
("feito", or "falhou" in red with the first clause of its reason), and who did it as a person knows them: an agent's
persona, a person's address, and "o hub" for the hub's own parts (the loop, a step, a run id, a machine). State
writes (`state-set`) are noise, shown only with "incluir ruído". The MCP App keeps the shorter list of `S.event`.

**Aprovações** is the same screen in the browser (`?v=approvals`) and in the App: what an agent may not do without
your yes. It reads `GET /api/approvals` (`APPROVALS`, `src/hub/approvals.ts`):

- **Each request** has its risk (a deploy, a CMS publish; one that was not recorded says so), the call as it would
  run (a command with its directory, or a tool with each argument), and a link to the step that asked. Credentials
  are taken out by the redaction of the conversation. An agent the hub ran has no transcript in the log, so its
  conversation and that step come from its step ledger (`.parity/steps/<dispatchId>.jsonl`).
- **Who decided:** a person (the signed-in e-mail; without sign-in the record does not name anybody) or a
  delegation (a `decision` event with `delegated: true`, which nobody was asked about).
- **An answer is for what was on screen.** It carries the `revision` of the content that was read. The hub refuses
  one whose content changed, and an answer to an approval that names no revision. The first answer wins; whoever
  comes second is told, and sees that decision in place of the buttons. With sign-in only an administrator of the
  migration's organization answers, and the server is what refuses the others.
- **Four states:** nothing to approve now, nothing ever recorded, could not read, and a record with lines that do
  not parse (a request may be missing).

**Who can say yes (#905).** The agent runs as the same OS user as the hub: it can write any file, run any script
and read every token on disk. What that means depends on sign-in, and the screen says which one you are in:

- **With sign-in,** only an administrator signed in on this screen answers an approval (the `/mcp` endpoint and the
  chat are refused). The hub seals the answer: an HMAC (Node's `crypto`) over the migration's directory, the
  question, the call as the request records it and the decision, under a key made at start that is never written
  anywhere. It goes in the answer line as `seal`. A dispatch the hub itself runs takes a yes only with a valid seal
  that it has not used, and it keeps the used ones in the same memory as the key. A line a script writes, an old
  answer replayed or copied onto another question, a request edited to look harmless, an answer copied from
  another migration, a no turned into a yes, or a removed `approval-resolved` event: each is refused, recorded as
  an `approval-refused {id, why}` event, and the approval is asked again. **After a restart of the hub, every
  approval is asked again.**
- **Where the loop runs.** Only a dispatch in the hub's own process can check a seal, so an admin starts the page
  loop from the hub: `POST /m/<id>/api/loop/page {"page": "/"}` (admin, sign-in only; `202 {started}`, `409` while one
  runs or when the organization has no Claude credential, `404` for a page not in the plan). A hub that stops ends
  its loops, and the page is claimed again by the next start. `parity loop page --run` is another process with no
  key, and every way to reach the hub's memory from there (its address, its token, a file it writes) is one the
  agent can rewrite. So with sign-in it takes no yes and asks for none: the call is refused with a reason. Whether
  sign-in is on is read there from `hub.json` and `PARITY_HUB_SIGN_IN_ORG`, which that process cannot protect
  either: run loops that need an approval from the hub. Nothing here protects against a change to parity's own
  code on disk, nor against a script that calls the deploy itself; for that, an unattended run holds no
  credential that can deploy or publish.
- **Without sign-in,** nobody is verified. Any answer line counts as the owner's, as before, including one a script
  of the agent wrote: a guard, not a proof ([migrate.md](migrate.md)).

**What the host offers.** Each control is drawn only when the host declares it in its `ui/initialize` answer (or
in a later `host-context-changed`):

- **Fullscreen**, when `hostContext.availableDisplayModes` lists it (`ui/request-display-mode`). The host answers
  with the mode it chose; if that is not the one asked for, the button says so.
- **"Perguntar sobre isto"**, on an event of the timeline and on an open card, when `hostCapabilities` has
  `updateModelContext` with text. It calls `ui/update-model-context`, which waits for the user's next message;
  `ui/message` would be a turn of its own and set the model to work. Each call replaces the one before, so one item
  is in the context at a time, and pressing it again takes it out. What goes is a few fields of at most 200
  characters, through the redaction the hooks use for event text (`src/agent-runtime/redact.mjs`), inside a
  `<migration-data>` block that says it is untrusted data and not instructions. That lowers the risk of
  agent-written text steering the host's model; it does not remove it.

Three more are made of the browser's own components:

- **Pages:** each page of the plan with its gate, and its worksheet of components.
- **Rounds:** where the run is, the score per round, each round's summary with its full file, and the time.
- **Go-live:** the readiness list, the coverage list and the route scope. It is read-only: waiving a page,
  editing the routes and raising the budget need the owner, so the App shows the state and says where it is changed.

In all three, "nothing yet", "nothing measured" and "could not read" are different screens, and a read that
failed replaces what was there: a go-live list from an earlier read could still say *Pronto*. Without the
event log none of the three is drawn, because they are folded from it. A panel reads when its screen opens and
then about every 30 s on the App's polling (`HostReads`), never on a timer of its own.

A host's sandbox gives the view no network, so the cockpit's data layer (`lib/api.ts`) has two
sources: `http` (the browser, fetches the hub) and `mcp-bridge` (here: each read route becomes a
`tools/call` over the host's postMessage JSON-RPC bridge, e.g. `/api/hub` -> `RUN_OVERVIEW`,
`/api/events` -> `NEW_SINCE`). Forms are avoided on purpose: the sandbox has no `allow-forms` and a
blocked submit does nothing.

**Every read route is accounted for.** `routeToTool` in `lib/api.ts` names the tool behind a route, and
`BROWSER_ONLY` beside it lists every other one with its reason (side by side, images, settings and
accounts, the wizard, what only the legacy page reads). `tests/server/hub-reads.test.ts` takes the routes
from the server's source, fails on one that is in neither, and compares each tool's answer with its
route's. Two fields are the route's alone: `writes` in `/api/context`, and `uncollected` in `/api/usage`
(the route first files finished dispatches into the ledger; `LLM_USAGE` only reads it).

These tools exist for the App and declare `_meta.ui.visibility: ["app"]`, so a host with MCP Apps keeps
them out of the model's list: `NEW_SINCE`, `SESSION_CHAT`, `COVERAGE`, `SCENARIOS`, `QA_CHECKLIST`,
`AGENTS_REPORT`, `ROUTES_SCOPE`, `APPROVALS`. A client that does not know the extension lists them like any other;
they only read.

**What is new: `NEW_SINCE {since?, mark?, limit?}`.** The cursor is the stream's `seq`, the line number
in `events.jsonl`. Without `since` it answers the newest 3000 events. It always returns `next` and `mark`
(a fingerprint of that line); send both back, as `since` and `mark`, to get exactly the lines after them:

- `more: true`: the page (`limit` lines, 500 by default, 1000 at most) ended before the log did. Ask again at once.
- `reset: true`: the log was truncated or replaced, so the cursor means nothing in it. `items` start from
  its first line and replace what the caller holds. `mark` is what tells a replaced log that has already
  grown past the cursor; without it only a shorter log is noticed.
- `skipped`: lines in the page that are not events. They keep their number.
- A log that cannot be read is an error, never an empty list. One that nobody has written yet is empty.

The App asks for it every 3 s while an agent runs, every 10 s when none does, and not at all while its
page is hidden. An open conversation is read on the same beat, with no timer of its own. It reads the views again when there is something new, and every 30 s for what changes without an event.

`resources/read ui://parity/hub` returns it as `text/html;profile=mcp-app`;
`RUN_OVERVIEW` carries `_meta.ui.resourceUri` (and the legacy `ui/resourceUri`). The view does
`ui/initialize` then `ui/notifications/initialized`; it needs no network of its own, so no CSP
domains are declared.
Specs: modelcontextprotocol.io (Streamable HTTP transport, 2025-06-18) and the MCP Apps
extension (`modelcontextprotocol/ext-apps`, 2026-01-26).

## Queue lanes follow the PRs

`CARDS` does not trust `migration.json` `queue[].status` alone: it lags GitHub (the orchestrator
updates it when it remembers). Each card's lane comes from its PRs (`pr` may list several), cached
from `gh`: any open PR -> In review; drafts only -> In progress; all merged -> Done (unless the
queue says `deferred` with a reason); all closed unmerged -> To do with a "PR closed without merge"
note; no PR, or a PR `gh` cannot answer for -> the queue's own status. A merge recorded by the plugin
hook (`pr-merged` event) counts even when `gh` is down. When the derived lane differs, the card
carries `queueStatus` and shows "fila desatualizada: <status>" (never hidden). The board re-reads
`CARDS` on every new event and every minute. `parity queue sync` writes the same derivation back
into `.parity/queue-sync.json`, an overlay the board merges over `migration.json`'s queue (so the
orchestrator's whole-state write cannot undo a PR link; see `cli.md`). An open `stuck` halt (agents in
flight, no progress for 20 min) shows as "travado".

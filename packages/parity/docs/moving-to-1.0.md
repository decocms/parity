# Moving from the 0.x plugin to parity 1.0

For people who run migrations today with the parity Claude Code plugin (`/parity:migrate` and the other
`/parity:*` commands).

## What changes

- **The hub runs the migration.** In 1.0 a migration runs in the hub (`parity hub`), in the browser. The hub's
  run loop picks the next step, sends agents and parks questions for you. No Claude Code session conducts it.
- **The plugin does not work with 1.0.** A 1.x CLI called from a 0.x plugin session stops before doing anything
  and prints what to do. It never half-runs.
- **0.x for runs in progress (planned).** The plan is to keep a `0.x` line so a migration in progress can finish
  on the plugin. That line is not created yet. The 0.x CLI is on npm today (`npm i -g @decocms/parity@0`). When
  1.0 ships, `npm i -g @decocms/parity` with no version installs 1.x. On a machine that still runs the plugin,
  install with `@0`.

You have two choices for a migration in progress: finish it on the plugin with the 0.x CLI, or move it to the
hub (see [Continue a migration the plugin started](#continue-a-migration-the-plugin-started)).

## Where each `/parity:*` command went

"Hub" means the hub's screen for a migration. The UI is in Portuguese, so screen and button names are given as
they appear. "Not yet" means nothing in 1.0 does that job today.

| Plugin command | In 1.0 |
| --- | --- |
| `/parity:migrate` (start) | Hub: **Nova migração** (the form), then **Começar** on the first screen. CLI: `parity loop run --dir <target>/.parity --run` runs the same loop in a terminal. |
| `/parity:resume` | Hub: **Retomar** on the first screen. CLI: `parity loop run --dir <target>/.parity --run`. The hub goes on from the record in `.parity/`. It does not read `rounds/handover.md`. |
| `/parity:status` | Hub: the first screen and **Visão geral** (phase, rounds, score, coverage, agents, open questions). CLI: `parity state get phase --dir <target>/.parity`, `parity coverage --dir <target>/.parity`, `parity question list --open --dir <target>/.parity`, and `parity drift` run in the target repo. |
| `/parity:decide` | Hub: the first screen shows the open question with its options as buttons (**Esperando você**). CLI: `parity question answer <id> <answer> --dir <target>/.parity`. The plugin's command also applied the answer to the plan. For a question the plugin parked, you do that part by hand (see below). |
| `/parity:validate` | The run measures each page itself, in each page loop. On demand, CLI: `parity run --prod <url> --cand <url>`, or `parity benchmark`. Hub: **Lado a lado** shows the two sites side by side. Hub: **Medir agora** on the migration's first screen measures one page or the current milestone, as the page loop does, as a reading outside the round ([hub.md](hub.md#measuring-on-demand-907)). |
| `/parity:reconcile` | Hub: **Trazer mudanças da origem** on the first screen, at any time: the source repo's changes since the cut (or the last reconciliation) become cards, and the next round's page loops port them. While the run goes, the ask is read at the round's end. Before go-live, the run checks again (`source-drift`) and files nothing twice. A change no page of the plan can take waits for you. CLI: `parity drift` lists what moved. |
| `/parity:report` (stakeholder deck or one-pager) | **Not yet.** `parity report <runId>` opens the HTML report of one run, which is not the stakeholder deck. |
| `/parity:sweep` | CLI: `parity sweep --url <url>` (crawl, flows, checks, cards with `--board studio --yes`). Before go-live the hub runs the QA sweep as a step of the run. The `sweeper` and `card-reviewer` agent pass on top of the findings: **not yet**. `parity sweep schedule` prints the monthly job's payload. Creating that job for you: **not yet**. |
| `/parity:catalog` | Hub: the `catalog` phase is a step of the run. It plans, asks you to approve the plan, then loads and verifies. CLI: `parity catalog …`, unchanged. |
| `/parity:cache-gap` | CLI: `parity cache probe --url <candidate>` (`parity cache-gap` is the old name for the same command). Hub: **Medir agora**, choice **Cache da candidata**. |

## Continue a migration the plugin started

The hub reads the same `.parity/` folder the plugin wrote. Nothing is converted. It goes on from the recorded phase
and keeps the plan, the cards, the gates, the decisions, the open questions and the source snapshot.

### Before you start

- The plugin session is over. Type `/exit` in Claude Code. If the migration ran in tmux (`parity migrate new`
  starts one), also run `tmux kill-session -t migration-<slug>`. The hub refuses to start while it sees a live
  plugin session, but it cannot see one outside tmux, so end it yourself.
- No agent of that session is still working. Agents it already sent keep going after you exit.
- The 1.x CLI is installed (see [Install and start the hub](#install-and-start-the-hub)).
- A Claude credential and GitHub access on this machine (same section).

### Steps

Run these in the target repo, the folder that holds `.parity/`.

1. Keep a copy of the record, outside the repo:

   ```bash
   cp -a .parity ../parity-backup-before-1.0
   ```

2. See what the hub would do next. This changes nothing and costs nothing:

   ```bash
   parity loop run --dir .parity
   ```

   It prints one step and `Nothing was started: --run starts the loop.`

3. If it prints `park run: questions before the hub`, the plugin left open questions. List them:

   ```bash
   parity question list --open --dir .parity
   ```

   No step of the hub reads the answers to the plugin's questions. For each one, do by hand what it asks
   (`parity plan set-status`, `parity state …`), then answer it so it leaves the list:

   ```bash
   parity question answer <id> <answer> --dir .parity
   ```

4. If it prints `park run: contract` with `the run contract is supervised`, the plugin's contract was "approve
   step by step". The hub runs only an autonomous contract. If the owner agrees to hand it over:

   ```bash
   parity state merge autonomy --json '{"mode":"autonomous"}' --dir .parity
   ```

5. Run step 2 again until it names a step to run, then start the hub on this migration and press **Retomar**:

   ```bash
   parity hub --dir "$PWD/.parity"
   ```

   Run it in a terminal and open the `admin` address it prints: once, within 10 minutes. That browser can then press
   **Retomar** with no token to type (see [Install and start the hub](#install-and-start-the-hub)). To run without the browser instead: `parity loop run --dir .parity --run`.

### What is kept

- `migration.json` as the plugin left it: phase, round, contract, budget, decisions, cards, and `source.snapshot`.
- The plan: a `done` component is not ported again. A `partial` one is still to build.
- Open and answered questions.
- PR gates. The hub judges an open PR again, so its new gates replace the plugin's. The qa cycle count is kept.

### What is different after

- **The first step is the store's inventory.** A plugin-era migration has none, so the hub reads production first
  (`parity inventory`). It needs the production site to answer. If it cannot, the run stops with a question:
  fix the cause, then answer `retry`.
- **A person merges.** A contract the plugin confirmed has no merge setting, so the hub parks a question for each PR
  and a person merges it. The plugin merged by itself.
- **You steer through the hub's questions and the board,** not by typing into a session.
- **A restart of the hub pauses the run.** Press **Retomar** after it. The plugin kept running in tmux.
- **What the hub cannot read, it does not guess.** A `migration.json`, plan or `questions.jsonl` cut off
  mid-write ends the run `failed` and names the file. A record with no `phase` asks you to set one instead of
  running discovery again. Fix the file (your backup from step 1 helps), then start again.

## Install and start the hub

In an empty folder, with Node 20 or later:

```bash
mkdir parity-hub && cd parity-hub
npm install @decocms/parity@1
npx playwright install chromium
```

npm 11 does not run the package's install script unless you approve it, so install Chromium yourself, as above.
Then start the hub. It listens on `127.0.0.1:4400` unless you pass `--host` and `--port`:

```bash
npx parity hub --dir /path/to/target/.parity
```

Open the `admin` address it prints (`http://127.0.0.1:4400/admin/enter?once=…`). It works once, within 10 minutes,
and that browser can then launch, start and pause with no token to type. For a new address, use the `kill -USR2`
command printed below it. With no `--dir`, the hub lists the migrations in
`~/.config/parity/hub.json`, and **Nova migração** adds new ones there.

You need tokens only when the hub's output is not a terminal (a pipe, a log), which prints no `admin` address, or when
it listens outside loopback:

- `PARITY_HUB_TOKEN` lets you read the hub. Anything but loopback needs it.
- `PARITY_HUB_ADMIN_TOKEN` lets you launch, start and pause. It must differ from the hub token.

What the run needs on this machine. Without sign-in (the setup above), the agents use the machine's logins:

- **Claude**, one of: Claude Code signed in for this user (`claude`, then `/login`), `CLAUDE_CODE_OAUTH_TOKEN`
  from `claude setup-token`, or `ANTHROPIC_API_KEY`.
- **GitHub**: `gh auth login`, with push access to the target repo. Without it, every step that writes to the
  repo waits on one question.
- **The production site** reachable from this machine, for the inventory and the measurements.

Sign-in with deco Studio, Slack notices and running behind a public address are in [hub.md](./hub.md).

## Dropped with no replacement

| What the plugin did | What to do instead |
| --- | --- |
| Merged an approved PR by itself | Merge it yourself when the hub asks. A contract confirmed in the hub can let the hub merge (the form's *O hub mergeia sozinho…* option). |
| Landed a stack of PRs (`stack-review`) | The hub parks it: review and land the stack by hand, then answer its question `done`. |
| An agent signed in, checked out, and ran the break-it probes | The round's closing `parity run` walks the login and checkout flows where they are in scope and credentials are set, and places no order. A card's checkout test is walked by the hub up to the cart. The probes, a card that asks for a login test, and a checkout test the hub could not judge wait for a person's answer. |
| Kept running when the machine or the hub restarted (tmux) | Press **Retomar** after a restart. |
| A terminal you could type into mid-run | Answer the hub's questions, or use the board. |
| `rounds/handover.md` read at resume | The hub goes on from `migration.json`, the plan and the event log. Read the handover yourself if it says something the record does not. |
| The stakeholder deck or one-pager (`/parity:report`) | Not replaced yet. `parity report <runId>` opens a run's HTML report. |
| The `sweeper` agent's pass on a sweep, and creating the monthly sweep job | Run `parity sweep --url <url>` and review its findings yourself. Create the job from the payload `parity sweep schedule` prints. |
| A reconcile with one `reconciler` agent per changed file (`/parity:reconcile`) | Ask for it in the hub (**Trazer mudanças da origem**): each changed component is a card on its page, ported by the agents that port any card. |

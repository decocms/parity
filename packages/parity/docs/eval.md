# `parity eval`: measure two agents on the same work

`parity eval` answers "is side B better than side A" with numbers: same tasks, same starting commit,
repeated runs. `run` runs one side's agent on a task and scores the commit it ends in. `score` and
`report` call no model: they score commits that already exist and compare the scores.

```bash
parity eval run ./tasks/home/task.json --side plugin --plugin ~/parity --plugin-commit <40-char sha>
parity eval score ./tasks/home/task.json --commit <40-char sha> --side plugin --metrics ./run.json
parity eval report --baseline plugin --challenger hub
```

It is not `parity bench` (one component in isolation) or `parity benchmark` (user navigation timing).

## The task file

JSON. It can live outside this repository, and the task of a private store must. Unknown keys are an
error.

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits, dashes |
| `repo` | Git URL, or a path relative to the task file |
| `start`, `reference` | Full SHAs: where the agent starts, and the accepted solution |
| `pages`, `heldOutPages` | Paths that are scored. Held-out pages (optional) must not be shown to the agent |
| `viewports`, `flows` | As in `parity run`. No `flows` means no flow runs |
| `golden` | `{ path, sha256 }` of a `parity run --record` directory. **Leave it out while production is not recorded**: every score is then `inconclusive: golden not recorded` |
| `prompt`, `models`, `budgetUsd` | What the agent gets: `run` uses the first model for the session, and `budgetUsd` is its cost cap. `score` does not read them |
| `maxTurns`, `maxMinutes` | The turn limit and the time cap of `run`, which refuses a task without them. `score` does not read them |
| `targetScore` | Score to reach. Optional when `acceptance` decides |
| `serve` | `{ install?, build?, start }`, shell commands run in the checkout. `start` must listen on `$PORT` |
| `acceptance` | Optional `{ command, files? }`. `command` runs while the candidate is served, with `$BASE_URL`. `files` are first restored from `reference`. [List every file that shapes the run](#the-acceptance-command) |
| `acceptUnobservedServer` | Default `false`. See [the guard](#the-authenticity-guard) |

```json
{
  "id": "home",
  "repo": "https://github.com/acme/example-store",
  "start": "1111111111111111111111111111111111111111",
  "reference": "2222222222222222222222222222222222222222",
  "pages": ["/"],
  "viewports": ["mobile", "desktop"],
  "golden": { "path": "./golden", "sha256": "…" },
  "prompt": "Port the home page.",
  "models": ["claude-opus-5-6"],
  "budgetUsd": 25,
  "targetScore": 95,
  "serve": { "install": "npm ci", "build": "npm run build", "start": "npm run preview -- --port $PORT" },
  "acceptance": {
    "command": "npx playwright test home.spec.ts --config playwright.config.ts --retries 0",
    "files": ["home.spec.ts", "playwright.config.ts"]
  }
}
```

To get the golden's `sha256`, put any value there and run `score` once: the message has the real one.

**Set `targetScore` from a calibration.** Score the start and the reference commit a few times each
(`--side start`, `--side reference`) and put the target between them. Read the scores of the repeats from
the results file: `report` counts a commit once, however many times it was scored. The absolute value of a score
says little: on a small fixture page, an almost empty candidate scored 90 and a correct one 98. If the
two commits do not come out clearly apart, the score cannot judge the task: use `acceptance`, or
another task.

### The acceptance command

Only what is in `files` comes from the reference. Everything else is the candidate's, and it can decide
the result: a runner config sets `retries`, `testDir` and `globalSetup`, and a test imports helpers. List
the test, the runner's config and every local file they load. Name the config in the command, so another
config file in the commit is not picked up, and call the runner directly instead of a `package.json`
script. The installed runner still comes from the candidate's `package.json` and lockfile.

A skipped test, or one that Playwright calls `flaky` (it failed, then passed on a retry), is
`inconclusive`. Other runners may retry without saying so in their summary: turn retries off there.

## What `run` does

`parity eval run <task> --side plugin --plugin <dir> --plugin-commit <sha>` runs the agent of one side
on the task, then scores the commit it ends in as `score` does, and appends one line to `--results`.

1. **The same start for both sides.** A new directory gets the `start` commit alone, fetched by URL:
   no history, no remote, no ref but `main`. The run checks that the reference is not in it before the
   agent starts.
2. **Nothing of this machine.** The session has no settings file (`settingSources: []`), its own empty
   `CLAUDE_CONFIG_DIR` (no memory, skills, plugins or login of yours), no MCP server
   (`strictMcpConfig`), an empty `HOME` and [the candidate's short list of variables](#what-the-candidate-can-see).
   The Claude credential comes from `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` in your environment,
   and is kept out of the agent's shell.
3. **The pins.** The model is the task's first one, and each model in `models` is set as the default of
   its family (`ANTHROPIC_DEFAULT_OPUS_MODEL`…), so a plugin agent that asks for `haiku` gets the pinned
   Haiku. The turn limit is `maxTurns`. `budgetUsd` is passed to the SDK and also checked against the
   price table of this repository after every message, and `maxMinutes` is checked by a timer. A cap
   ends the session and keeps what was recorded.
4. **Side `plugin`.** `--plugin` is a checkout of this repository, at `--plugin-commit` with no local
   change and no untracked file (a draft `agents/*.md` would load with the plugin), loaded as the
   session's only plugin. A bare `parity` in the session is that checkout's
   `packages/parity/dist/cli.js`, or a command that fails when it is not built, never the one on your
   `PATH`. `dist/` is not tracked, so the build records its commit in `dist/build-commit`, and a build
   of another commit, of a tree with changes, or one that records none is refused. `--build` runs
   `bun install --frozen-lockfile` and `bun run build` in the checkout first and records the pin; it is
   how a commit whose build predates the record (an older release) is measured.
5. **Side `hub`** runs the hub's real page loop: see [Side hub](#side-hub). `--plugin` is optional there.
6. **Refused calls.** `WebFetch` and `WebSearch` are off, and a call whose input names the task's
   directory, the results directory (`results.jsonl`, `runs/`, `scores/`), the golden, the task's
   repository, the reference commit or a scoring checkout in the temporary directory
   (`parity-eval-*`) is refused, as are `git push`, `gh` and `publish`. The agent's `TMPDIR` is a
   directory of its own run. A question for a person (`AskUserQuestion`) is refused
   and counted as an intervention.

| How it ends | Result line |
| --- | --- |
| The session ends, or hits a cap, and `HEAD` is a new commit | That commit is scored. `side`, `sideVersion` (the plugin commit) and the metrics are in the line |
| The same, with no commit | `fail`: the agent produced no commit. `commit` is `none-<run id>`, so two such runs are not merged |
| The session broke: an error, no result message, the account's usage limit | `inconclusive`, with what it spent |
| It never started: no `maxTurns`/`maxMinutes`, no credential, the plugin off its pin, the clone failed, side hub with no golden | No line. Exit 2 with `could not run: <why>` |

The metrics of a run are `costUsd`, `wallSeconds`, `dispatches` (calls of `Agent` or `Task`; on the
hub side, agent dispatches), `interventions`, `tokens` (by model), `firstPassApproval` (hub side only,
see below) and `exit` (`completed`, `max-turns`, `budget`, `time`, `error`, `lost`, `usage-limit`). When the cost is only a floor (the session was cut before its result, or a
model has no price), it is `costFloorUsd` and `costUsd` is absent, so `report` treats the cost as
missing. The record of the run (`run.json`, the session's steps) is in `runs/` beside the results
file. The clone is deleted.

Nothing is pushed by default: the clone has no remote, and no `GH_TOKEN`, SSH agent or Claude
config of yours is passed to the agent. That is not "no credential": the system git config is read
even with an empty `HOME`, so a credential helper set there (Homebrew git sets `osxkeychain`) answers
a push to a URL with your login. The guard refuses `git push` in its forms (`git -C . push`) and any
call that names the task's repository, but a push it cannot read by name would go through.
**This is not a sandbox either.**
The agent runs as your user with the network open, so it can read a file by its absolute path or find
a public reference on the web by a name the guard does not know. Uncommitted changes are not scored.

### Side hub

`parity eval run <task> --side hub` gives the task to the hub's page loop (`parity loop page`), the same
code that runs a migration. Only what is outside this machine is replaced:

| In a migration | In an eval run |
| --- | --- |
| The target's repository on GitHub | A bare repository in the run's directory, holding the `start` commit only. The clone of step 1 is its checkout |
| The migration's plan and queue | One page (the task's first) and one card: the task's prompt, with no route, so the router takes its default chain and `route check` adds the steps the diff needs |
| A PR | A branch on the bare repository, numbered in the order the loop asked for it |
| `gh pr diff`, for `route check` | The branch's diff against `main`, passed as `--diff-files` |
| The PR's preview deploy | The PR's head, checked out, installed, built and served with the task's `serve` commands, one server at a time. A build that fails is a deploy that failed: the writer gets its log |
| The merge | Handed to a person, as always. That question is where the run ends |

What is scored is the head of the card's branch, by the same `scoreCommit` and the same CLI as the
plugin side. With no branch, the result is a `fail` (no commit), as on the plugin side.

- **The same pins.** The credential, the model defaults by family (`ANTHROPIC_DEFAULT_*_MODEL`) and
  the empty `HOME` and `CLAUDE_CONFIG_DIR` are the plugin side's. Each agent keeps its own ceiling
  (`AGENT_LIMITS`), cut to what the task has left: `budgetUsd` and `maxTurns` are one pool for the
  whole loop, and `maxMinutes` stops it. A cap stops the loop, and what was pushed before it is
  scored, as on the plugin side.
- **The agents.** With `--plugin`, their prompts come from that checkout's `agents/` and a bare
  `parity` is its CLI. Without it, both come from the CLI that runs the eval. `sideVersion` is
  `parity@<version>`, plus `agents@<commit>` with `--plugin`.
- **No GitHub.** `gh` in the agents' shell and in the loop's own `parity` steps is a command that
  fails, `GH_CONFIG_DIR` is empty and no `GH_TOKEN` is passed. `migration.json` names no repository.
- **The golden is needed to start.** The loop's steps compare with production, and its address is
  read from the golden. The recording itself stays with the scorer: `parity gate` in the loop
  measures production live, as in a migration with no recording.
- **Metrics from the hub's records.** Tokens and cost come from the usage ledger (`llm-usage.jsonl`),
  priced per dispatch with the same table. One dispatch with no usage makes the cost a floor.
  `dispatches` counts agent dispatches. `interventions` counts the questions for a person other than
  the merge. `firstPassApproval` is the share of cards on which every review verdict (reviewer, QA,
  security) approved. A card that no judge looked at is not counted, and with none the value is
  absent. The plugin side records no review verdict for a fix task, so its value is absent too.
- **The evidence.** The loop's `.parity/` (events, questions, the usage ledger, the step ledger),
  without its worktrees, is copied to `hub/` in the run's record, and `run.json` has the loop's end,
  its decisions and its questions. The clone, the bare repository and the preview checkouts are deleted.

What it does not have: the plugin side's guard on calls (the hub's agents run under the hub's own
dispatch policy). The reference is still out of reach, because the remote never holds it.

## What `score` does

1. Checks that the golden exists and its hash is the pinned one.
2. Fetches the commit into a new temporary directory, with your git credentials (SSH agent, token), from
   `--repo` or the task's `repo`. The start and the reference always come from the task's `repo`. The
   agent's working tree is never read. A fetch that takes more than 15 minutes is stopped.
3. Installs, builds and serves it on a free port, in [an environment of its own](#what-the-candidate-can-see).
4. Runs `parity run --golden` on it, with no model call and no learning. It runs from the task file's
   directory, so a `.parityignore` there applies and one in the candidate's commit does not.
   If the candidate's server answered 5xx, this step runs [once more on a fresh server](#when-the-server-answers-5xx).
5. Runs the acceptance command.
6. Runs the authenticity guard, appends one line to `--results`
   (default `./parity-output/eval/results.jsonl`) and deletes the checkout. The report, screenshots
   and logs stay in `scores/` beside the results file.

| Exit | Outcome | When |
| --- | --- | --- |
| 0 | `pass` | Score at or over the target, acceptance passed, guard passed |
| 1 | `fail` | Under the target, acceptance failed, the guard found production, the build failed, the server exited, or it answered 5xx on two servers in a row |
| 2 | `inconclusive` | Golden missing or changed, install failed, the server never answered, a page was not captured, `parity run` judged too little, acceptance skipped a test, passed one only on a retry or named no passed one, the guard could not look, no answer of the candidate's server was recorded |

A failure wins over `inconclusive`. When nothing was scored, `score` is `null`, never 0.

`--metrics <file>` adds what only the agent's runner knows, all optional: `costUsd`, `wallSeconds`,
`firstPassApproval` (0 to 1), `dispatches`. An absent value is "not measured", never zero.

### When the server answers 5xx

One 500 can cost a good commit several points, and the cause can be the machine: under `vite preview`, a
failed local connection to `workerd` becomes a 500. A broken candidate answers 500 too, so `score` does not
guess:

1. It reads the 5xx answers of the candidate's own origin from what `parity run` recorded: the requests of
   the pages, the requests of the checks and the health recheck. A 5xx that production also gives in the
   golden for the same method, path and query does not count. A 4xx or an aborted request never does.
2. If there is one, the same build is served again on a new port and scored again. Nothing is rebuilt.
3. If the second attempt has none, it is the result. If it has any, the result is a `fail` that names the
   requests, whatever the score is.

The result line keeps both: `score` and `serverErrors` are of the second attempt, `retry.reason` and
`retry.first` (`score`, `serverErrors`) are of the first. The report of the second attempt is in `retry/`,
inside the evidence directory. Production content served in either attempt fails the guard.

`serverErrors: []` means that answers were read and none was a 5xx of the candidate's own. When no answer was
recorded the field is absent and the result is `inconclusive`. The acceptance command's own requests are not
recorded: a 5xx that only it gets shows as a failed acceptance, with no retry.

## What the candidate can see

Install, build, serve and acceptance run with an empty `HOME`, deleted afterwards, and a short list of
variables. No API key, token, SSH agent or parity setting is in it, and `~/.npmrc`, `~/.claude`,
`~/.config` and `~/.gitconfig` are not found. An install that needs a private registry or your npm
settings therefore fails, and the score is `inconclusive`.

The directories where tools keep programs and downloads stay reachable, through the variables the tools
read: `PLAYWRIGHT_BROWSERS_PATH`, `COREPACK_HOME`, `NVM_DIR`, `VOLTA_HOME`, `BUN_INSTALL`, `PNPM_HOME`,
`YARN_GLOBAL_FOLDER` and `npm_config_cache`. Your value is used when it is set, otherwise the default
directory when it exists. In a command write `. "$NVM_DIR/nvm.sh"`, not `~/.nvm`.

**This is not a sandbox.** The code runs as your user with the network open, and can still read your files
by their absolute path. Score commits you do not trust in a container or a virtual machine.

## The authenticity guard

Serving production as your own page scores close to 100, so these fail whatever the score is:

| Evidence | How it is read |
| --- | --- |
| The page requests production's page origin | Documents, scripts, styles, `fetch`/XHR. Images, fonts and media do not count |
| The page embeds production, or redirects to it | `iframe`, `frame`, `embed`, `object`, and the final URL |
| The build or the server requests production | A hook loaded in each Node process of the candidate |
| The page carries the source stack's markers | Deco Fresh only, when production is Fresh |
| Production's HTML is pasted in the diff | At least 20% of a page's runs of 10 consecutive tags, compared by tag and `class`, raw or inside a JS/JSON string |

Sharing image hosts, product text, legal copy, links, a canonical URL or class names in JSX is not
evidence.

**Limits**

- The hook only sees Node. When the server is something else, or starts `workerd` (a Cloudflare target
  under `vite preview` or `wrangler dev`), its requests are not observed and the result is
  `inconclusive`. `"acceptUnobservedServer": true` accepts that for the task: the other signals still
  apply and each result carries the note.
- The server writes the log the hook feeds, so a candidate made to deceive can forge it.
- Production's HTML rewritten as JSX (`className`) is not recognized.
- A candidate that is itself a Fresh app cannot be scored against a Fresh production.
- A page whose production content is a raw HTML block from the CMS can fail honestly committed content.
  The evidence names the file, so look before you trust it.

## The report and the decision

`parity eval report` prints, per task and side: runs, passes, failures, inconclusive runs, runs that were
scored twice because [the server answered 5xx](#when-the-server-answers-5xx), median and
spread (max minus min) of the score and the wall time, and the cost per page that reached the target,
which is the cost of **all** runs, failed ones included, over the pages of the runs that passed. If one
run has no cost, or is inconclusive (it may have reached the target), there is no figure. Every run that
did not pass is listed with its reason.

The rule, fixed before the first run: the challenger wins only if quality (score, share of runs that
reach the target) does not drop **and** it is equal or better on cost, wall time, first-pass approval
and dispatches. It is applied per task.

- **Share that reaches the target**: the share of runs that passed. Any difference counts, one run
  included, in both directions. A challenger that reaches the target less often never wins.
- **Cost**: the cost per page that reached the target, as in the table. Its spread is the spread of the
  cost per run, scaled to the same unit. A side where no run passed has no such page, so it is worse than
  a side that has one.
- **The others** are compared by median.
- A difference smaller than the larger spread of the two sides is a **tie**, except in the share.
- Fewer than 2 repeats on a side is **inconclusive**, because one run has no spread.
- **A run without a value makes that metric inconclusive**, because it may be the run that changes the
  answer: a missing cost, or an `inconclusive` run for the share and for the cost per page. The exception is the score of a failed
  run, such as a broken build: the share already counts that run. The decision names what was missing.
- **One agent run counts once.** A run is its task, side and commit. When a commit is scored again, the
  last line in the file is used and the replaced ones are listed. Give `--metrics` each time, because the
  metrics of a replaced line are not kept.
- **Two agent runs can end in the same commit**, for example when both committed nothing. If two lines of
  one commit have different metrics, the decision is inconclusive, because merging them could hide a
  failure. Without metrics nothing tells them apart, so make each run end in a commit of its own
  (`git commit --allow-empty`).
- Results scored with a different parity version, golden or task file are not compared.
- Nor are the results of one side run at more than one `sideVersion` (two plugin commits in one
  results file): the task is `inconclusive` with a note naming the versions. Keep one version of a
  side per results file. The two sides' versions are not compared with each other.
- A score the guard rejected is not used, and its run counts as one that did not reach the target.
- An unreadable line in the results file makes the decision inconclusive: it may be a lost failure.

Exit 0 when there is a decision (`wins`, `does not win`, `tie`), 2 when it is `inconclusive`.

# `parity eval`: measure two agents on the same work

`parity eval` answers "is side B better than side A" with numbers: same tasks, same starting commit,
repeated runs. It does not run an agent and does not call a model. It scores commits that already
exist and compares the scores.

```bash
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
| `prompt`, `models`, `budgetUsd` | What the agent gets. Stored for the side that runs it; `score` does not read them |
| `targetScore` | Score to reach. Optional when `acceptance` decides |
| `serve` | `{ install?, build?, start }`, shell commands run in the checkout. `start` must listen on `$PORT` |
| `acceptance` | Optional `{ command, files? }`. `command` runs while the candidate is served, with `$BASE_URL`. `files` are first restored from `reference`, so the agent's copy of the test decides nothing |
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
  "acceptance": { "command": "npx playwright test home.spec.ts", "files": ["home.spec.ts"] }
}
```

To get the golden's `sha256`, put any value there and run `score` once: the message has the real one.

**Set `targetScore` from a calibration.** Score the start and the reference commit a few times each
(`--side start`, `--side reference`) and put the target between them. The absolute value of a score
says little: on a small fixture page, an almost empty candidate scored 90 and a correct one 98. If the
two commits do not come out clearly apart, the score cannot judge the task: use `acceptance`, or
another task.

## What `score` does

1. Checks that the golden exists and its hash is the pinned one.
2. Fetches the commit into a new temporary directory. The agent's working tree is never read.
3. Installs, builds and serves it on a free port. These processes get a minimal environment, without
   your API keys. **They still run the candidate's code on your machine**; this is not a sandbox.
4. Runs `parity run --golden` on it, with no model call and no learning. It runs from the task file's
   directory, so a `.parityignore` there applies and one in the candidate's commit does not.
5. Runs the acceptance command.
6. Runs the authenticity guard, appends one line to `--results`
   (default `./parity-output/eval/results.jsonl`) and deletes the checkout. The report, screenshots
   and logs stay in `scores/` beside the results file.

| Exit | Outcome | When |
| --- | --- | --- |
| 0 | `pass` | Score at or over the target, acceptance passed, guard passed |
| 1 | `fail` | Under the target, acceptance failed, the guard found production, the build failed, or the server exited |
| 2 | `inconclusive` | Golden missing or changed, install failed, the server never answered, a page was not captured, `parity run` judged too little, acceptance skipped a test or named no passed one, the guard could not look |

A failure wins over `inconclusive`. When nothing was scored, `score` is `null`, never 0.

`--metrics <file>` adds what only the agent's runner knows, all optional: `costUsd`, `wallSeconds`,
`firstPassApproval` (0 to 1), `dispatches`. An absent value is "not measured", never zero.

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
- Production's HTML rewritten as JSX (`className`) is not recognized.
- A candidate that is itself a Fresh app cannot be scored against a Fresh production.
- A page whose production content is a raw HTML block from the CMS can fail honestly committed content.
  The evidence names the file, so look before you trust it.

## The report and the decision

`parity eval report` prints, per task and side: runs, passes, failures, inconclusive runs, median and
spread (max minus min) of the score and the wall time, and the cost per page that reached the target,
which is the cost of **all** runs, failed ones included, over the pages of the runs that passed. If the
cost of one run is missing, there is no figure. Every run that did not pass is listed with its reason.

The rule, fixed before the first run: the challenger wins only if quality (score, share of runs that
reach the target) does not drop **and** it is equal or better on cost, wall time, first-pass approval
and dispatches. It is applied per task, on medians. The cost compared is the cost per run, because
that is the one that has a spread between repeats.

- A difference smaller than the larger spread of the two sides is a **tie**.
- Fewer than 2 measured repeats on a side is **inconclusive**, because one run has no spread.
- Results scored with a different parity version, golden or task file are not compared.
- A score the guard rejected is not used, and its run counts as one that did not reach the target.
- An unreadable line in the results file makes the decision inconclusive: it may be a lost failure.

Exit 0 when there is a decision (`wins`, `does not win`, `tie`), 2 when it is `inconclusive`.

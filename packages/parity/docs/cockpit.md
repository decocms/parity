# `parity cockpit` — the migration on a screen, with the controls

```bash
parity cockpit --dir <target>/.parity --output ./parity-output
parity cockpit --dir <target>/.parity --prod https://www.example.com --cand http://localhost:3000
```

Opens the cockpit on a loopback port. It is the same server and the same React app as
[`parity hub`](./hub.md): every screen described there (Overview, Sessions, Board and the
Components / Pages lenses, Side by side, Tasks, Activity, LLM usage) is here too, with the same
read routes and the same MCP endpoint. The difference between the two commands is one switch:

| | `parity hub` | `parity cockpit` |
| --- | --- | --- |
| Bind | any host (a token is required off loopback; Cloudflare Access in front) | loopback only — any other `--host` is refused |
| Plan writes, headless tasks, settings, PRs | 404 | mounted |
| `/api/context` | `writes: false` | `writes: true`, `legacy: "/legacy"`, `planDir` |
| Write controls in the app | not rendered | rendered |
| `/legacy` (the pre-React page) | 404 | served |
| PR sweep (done tasks get a PR) | no | every 30 s |

The app never infers which one it is talking to: it renders a write control only when
`/api/context` says `writes: true`. Inside an MCP host (`ui://parity/hub`) the context comes from
`HUB_CONTEXT`, which never says it, so the MCP App stays read-only too.

When `~/.config/parity/hub.json` exists (the file `parity hub` reads), its migrations are listed
beside this one, **read-only**: writes only ever reach the plan the cockpit was started on, and
that one is then served under `/m/<repo-name>/` instead of unscoped.

`--prod` defaults to `migration.json` `source.prodUrl`. `--bench-dir` (default
`./parity-output/bench`) is where the card detail reads `bench-*.json`.

## Where the old views went

The cockpit used to be one server-rendered page with three tabs. Each is now reachable from the
React app's sidebar:

| Old view | Now |
| --- | --- |
| Board (pages in lanes) | **Quadro**, Pages lens: each page with its gate and how many of its components are measured identical |
| Per-page worksheet | **Quadro** › a page card: the page's components, last verdicts, "ver lado a lado" |
| Component deltas (Diff) | a component card › *O que está errado*: every `bench-*.json` delta (selector, property, prod → cand, Δ px) and the motion findings |
| Side-by-side panes | **Lado a lado** |
| Run verdict | the run view of the Overview (score trend, findings by severity); the per-check table of the latest saved run is on the legacy page |
| Decisions (status, as-is / upgrade) | a component card › *Decisão* (cockpit only, below) |
| Owner tasks | **Tarefas** |

The pre-React page is kept, unchanged, at **`/legacy`** (sidebar › *Legado* › *Cockpit antigo*).
It still has the things the app does not draw: the Shell and No-page strips, the convergence
numbers above the lanes, and the per-check table of the latest run. It calls `/api/*` under its own
scope (`/m/<id>/legacy` → `/m/<id>/api/*`); the hub does not serve it.

## Decisão — the one write the app draws

A component card has a *Decisão* section when `writes` is on: a status (`pending`, `partial`,
`done`, `as-is`, `upgrade`, `skipped`, `vanished`) and a reason. It posts to
`POST /api/plan/component`, which calls the same function as `parity plan set-status` and emits the
same `status` event (`by: "cockpit"`), so the orchestrator reads the decision on its next look.

`as-is` and `upgrade` are user decisions (AGENTS.md): this is where a person makes them. The app
requires a reason for `as-is`, `upgrade` and `vanished` before it lets you save — a divergence
accepted with no reason is a gap nobody can review later.

## Dispensar — waiving an uncovered page

The Overview's coverage list (*Cobertura: a próxima fila*, see [hub.md](./hub.md)) gets a
*Dispensar* button on each uncovered page when `writes` is on. It takes a reason (required) and
posts to `POST /api/coverage/waive`, which records a `decision` event and a `state.decisions` entry
(`surface: "coverage"`, `delegated: false`). The page then stops blocking the go-live `coverage`
item and moves to the list's *Dispensadas* group: it is never counted as covered. On the hub the
button does not render and the route answers 404.

## Write routes

Mounted only by `parity cockpit` (`src/server/cockpit.ts`, `cockpitWriteRoute`):

| Route | Does |
| --- | --- |
| `POST /api/plan/component` `{name, status, note?, url?, design?}` | set a component's status / decision |
| `POST /api/qa/checklist/record` `{id, status, note?, evidence?: [{name, data, side?}]}` | record a QA checklist verdict (`parity qa checklist record`); `partial`/`fail`/`blocked` need a note; up to 3 files of 20 MB, base64 |
| `POST /api/plan/component/selector` `{name, selector}` | pin the selector a person pointed at |
| `POST /api/plan/page` `{path, status}` | set a page's gate status |
| `POST /api/coverage/waive` `{path, reason}` | waive an uncovered plan page for go-live (owner, `delegated: false`, `by: "cockpit"`); same function as `parity coverage waive` |
| `POST /api/reindex`, `GET /api/jobs/reindex` | re-run the capture, merged into the plan |
| `GET\|POST /api/settings` | GitHub user, PR base, cut-from |
| `/api/tasks*` | headless-claude tasks: create, retry, stop, open a PR (`confirm: true`), shots |

The headless-task routes have no screen in the app (none had since the hub's board replaced the
old task panel); they stay mounted for scripts. The app's *Tarefas* is the owner inbox.

## Security posture

Bound to loopback, unauthenticated. Off loopback it refuses to start, even with a token: the
writes start agents in a client's repository and open PRs, and the hub token is shared with
every agent-facing surface. To reach a run from a phone, use `parity hub`.

The hub server's guards apply to the cockpit as well:

- the `Host` header must be loopback (DNS rebinding), and a request whose `Origin` is not the
  server's own host is refused; the write routes additionally take `application/json` only, so a
  cross-site form cannot reach them without a preflight nobody answers;
- `/proxy` fetches only the prod and candidate hosts and the previews the hub found — not an
  arbitrary URL, as the old cockpit's proxy did;
- `/api/bench/result?file=` accepts only a `bench-*.json` basename.

## The legacy page has no build step

It is one HTML string in `src/server/cockpit-html.ts`. Editing it has one hazard: a literal
backtick or `${` inside that template literal breaks the module. `tsc` catches that instantly; the
subtler case — an over-escaped `\${` that still parses and renders `${item.path}` into the page — is
what `tests/server/cockpit-html.test.ts` is for.

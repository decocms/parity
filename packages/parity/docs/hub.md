# `parity hub` — the run on a phone, and an MCP App

```bash
export PARITY_HUB_TOKEN=$(openssl rand -hex 16)
parity hub --dir <target>/.parity --host 0.0.0.0 --port 4400
# prints http://<lan-ip>:4400/?token=…  — open it on the phone once
```

One server, two faces:

- **`/`** — the `packages/cockpit` React app (built into `dist/cockpit` by the parity build and
  shipped in the npm package). It was written for the local cockpit, so the hub answers only
  its **read** routes (`/api/context|state|plan|board|page|components|overview|events|bench*`,
  `/api/plan/component`, the SSE at `/events`) and the compare panes' `/proxy`. Everything that
  would run something — `/api/tasks*` (headless claude), `/api/plan/*` writes, `/api/jobs`,
  `/api/reindex`, `/api/settings`, PRs — answers 404. `--prod` / `--cand` give the panes their
  URLs (prod defaults to `migration.json` `source.prodUrl`).
- **`/lite`** — the earlier mobile-first page (also the MCP App until the app build replaces it): run header (phase, stage, round and fix budget, score
  and the last few scores, the latest saved run's verdict), a **RUN STOPPED / STALE**
  alert, agents running, live events (SSE; bookkeeping types hidden unless you tick
  "include noise"), `rounds/*.md`, the hunter's findings, the queue and QA cards,
  parked questions with an answer form, and owner tasks with their status.
- **`/mcp`** — Streamable HTTP MCP endpoint. Every `parity mcp` tool, plus `RUN_OVERVIEW`,
  `EVENTS_TAIL`, `ROUNDS`, `HUNT`, `CARDS`, `QUESTIONS`, `ANSWER_QUESTION`, `TASK_ADD`,
  `TASK_LIST`. `RUN_OVERVIEW` is linked to the MCP App view `ui://parity/hub` (the same
  page), so a host that renders MCP Apps shows it inline; others just get the JSON.

## What it can change

Two appends, nothing else:

| Action | Writes | Format |
| --- | --- | --- |
| owner task (page form, `TASK_ADD`) | `<dir>/inbox.jsonl` | `{"id":"t-<ulid>","ts","text","from":"owner","via":"web\|mcp"}` |
| answer a parked question (`ANSWER_QUESTION`) | `<dir>/questions.jsonl` + a `question-answered` event | the line `/parity:decide` writes: `{"id","ts","status":"answered","answer","by":"user"}` |

It never starts a run, opens a PR or edits the plan; the plan-mutating MCP tools
(`SET_STATUS` …) stay refused, as on a read-only `parity mcp`.

Task status comes only from `task-status` events the orchestrator records
(`received | queued | deferred | in-progress | done | dropped`, with `round`, `reason`,
`pr`). Until the first one a task shows as `sent`: the hub does not guess.

**Run state.** `stopped` when the last meaningful event is `loop-stop`, `run-parked`,
`paused`, `stale-background` or `stalled`; `stale` when nothing was logged for 30 minutes;
`no-events` for an empty log — never "running" by default. An agent with a start and no
logged stop is listed with a `suspect` flag after 6 hours.

## `/proxy` (side by side)

Fetches **only the prod and candidate hosts** (`host:port` of `--prod` / `--cand`); any other
host, and any redirect that lands on another host, is refused with 403. Assets on other hosts
load straight from the browser — the proxy injects `<base href>` and reroutes only the page's
own origin. The hub's cookie and bearer token are never forwarded upstream. The proxied page
runs on the hub's origin (the panes read its DOM for element picking), so it can call the hub's
own API: that is bounded by what the hub can do at all (read, append an inbox line, answer a
question) and by the host allow-list.

## Security

- Loopback with no token is open (same trust as `parity cockpit`). **Any other `--host`
  refuses to start without `--token` / `PARITY_HUB_TOKEN`.**
- Web: `?token=` once, then an `HttpOnly; SameSite=Strict` cookie holding a hash of the
  token. MCP: `Authorization: Bearer <token>`. Comparison is constant-time.
- No CORS headers, ever. A request with an `Origin` that is not the hub's own host is
  refused (the MCP spec requires Origin validation). Without a token, the `Host` header
  must be loopback (DNS rebinding).
- It is **plain HTTP**: on a shared network anyone who sees the token (or the cookie) can
  read the run and send it tasks. Home network only, until the tunnel step (Cloudflare
  Tunnel + Access) puts TLS and identity in front.
- It serves what is in `.parity/`; do not point `--dir` at a directory holding secrets.

## Connecting an MCP client

```bash
claude mcp add --transport http parity-hub http://<host>:4400/mcp \
  --header "Authorization: Bearer $PARITY_HUB_TOKEN"
```

Transport: stateless Streamable HTTP (2025-06-18) — one POST per message, JSON
responses, `202` for notifications, `405` for `GET`, no session id.

## MCP App

`resources/read ui://parity/hub` returns the page as `text/html;profile=mcp-app`;
`RUN_OVERVIEW` carries `_meta.ui.resourceUri` (and the legacy `ui/resourceUri`). Inside a
host the page does `ui/initialize` over `postMessage` and reads and writes through
`tools/call` — it needs no network of its own, so no CSP domains are declared.
Specs: modelcontextprotocol.io (Streamable HTTP transport, 2025-06-18) and the MCP Apps
extension (`modelcontextprotocol/ext-apps`, 2026-01-26).

# `parity mcp` — the migration, readable by something other than a terminal

The human interface to a running migration is a terminal, a regenerated
multi-megabyte HTML report, and — as one real session shows — fourteen manually
pasted screenshot pairs. The board, the per-page worksheet and the run verdict
all exist as data already. What was missing was a way for anything else to read
them.

```bash
parity mcp --dir <target>/.parity --output ./parity-output
parity mcp --dir <target>/.parity --allow-writes --cand-url http://localhost:3000
```

Speaks MCP over stdio. Register it wherever MCP servers are registered. The same tools are also served over Streamable HTTP, with extra run/inbox tools and an MCP App view, by [`parity hub`](./hub.md).

## This is a server, not a UI

parity does not ship a kanban. Rendering one is a job for whatever host consumes
MCP, and keeping the lane rules on this side is what stops a second
implementation of them appearing somewhere else and drifting from the first.

That split is the whole design: the lanes, the dispositions and the
"not equal to prod" taxonomy stay in `src/migrate/plan.ts`, derived rather than
stored; a client asks and renders.

## Tools

Every one is a thin wrapper over a function `parity plan …` or `parity report`
already calls. Nothing here derives a new fact — a second brain that can
disagree with the first one is worse than no second surface at all.

| Tool | Returns |
| --- | --- |
| `MIGRATION_STATE` | the orchestrator's state: phase, stage, round, current page, score and trend, budget |
| `PLAN_STATUS` | components settled vs remaining, pages awaiting content, reuse split, human touches |
| `PLAN_BOARD` | every sampled page in a lane, with what blocks it, plus `shell` and `no page` |
| `PAGE_WORKSHEET` | one page's components by disposition, each with a runnable command |
| `RUN_LIST` | saved runs, newest first |
| `RUN_REPORT` | one run's verdict, top issues and per-check results |
| `SET_STATUS` | flip a component's porting status ⚠️ writes |
| `SET_PAGE_STATUS` | flip a page's readiness ⚠️ writes |
| `SET_PROVENANCE` | record `library` vs `built` ⚠️ writes |
| `TOUCH` | count one human intervention on a page ⚠️ writes |

## Writes are off by default

An MCP client can call anything the server lists, and `migration-plan.json` is
committed state carrying decisions no rerun can reproduce. So the four mutating
tools refuse unless the server was started with `--allow-writes`.

They are still **listed** when writes are off. A client that cannot see a tool
concludes the server does not support the operation; one that gets a refusal
naming the flag learns what to ask a human for.

Each mutating tool reloads the plan, mutates, and saves. It never holds the plan
across calls — two writes in one session would otherwise lose whichever finished
first. Requests are handled in arrival order for the same reason.

## Protocol notes

No MCP SDK. The repo already declined it on the client side, where talking to a
Studio endpoint is one POST (`src/board/studio.ts` says so); a server is four
methods over newline-delimited JSON-RPC — `initialize`, `tools/list`,
`tools/call`, `ping` — and a dependency carrying a transport abstraction and a
session manager would be paying for a framework to answer four messages.

Two details that break clients when they are wrong, and are therefore tested:

- **A notification is never answered.** `notifications/initialized` arrives on
  every handshake with no `id`; replying to it makes strict clients drop the
  connection.
- **A thrown handler is a tool error, not a protocol error.** The call was
  well-formed, so the client should see the reason rather than a dead
  connection.

`stdout` is the protocol channel. Every diagnostic goes to `stderr` — one stray
`console.log` corrupts the stream, and the client's failure mode is a parse
error with no indication of where it came from.

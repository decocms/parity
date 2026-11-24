---
name: parity-events
description: The event contract of a migration's `.parity/events.jsonl` that `parity learn` and `parity timeline` read — agent-start/agent-stop (one stop per agent, an outcome on every stop), review-verdict and card-followup. Load when writing a harness, hook or orchestrator that runs migration agents and must emit these events, or when reading a log to learn from it.
---

# Parity events: the contract

A migration writes one append-only JSONL log, `.parity/events.jsonl`, one JSON
object per line. Every line has `ts` (ISO 8601, UTC) and `type`; the rest is
per type. This file is the contract for the events a **learner** reads: what
ran, how it ended, and which card's work shipped a defect. Any harness (the
Claude Code plugin's hooks, another agent runner, a script) can emit them; the
readers (`parity learn`, `parity timeline`, the hub) do not care who wrote a line.

How to append: `parity event <type> --dir <target>/.parity --data '<json>'`
(stamps `ts`, checks `card-followup` and `review-verdict`), or append the line
yourself. Never rewrite or delete a line: the log is append-only and tailed live.

Rules for every emitter:
- **Never guess a field.** Leave it out. An absent `card` is honest; a card
  inferred from prose links the event to the wrong work.
- **Never write secrets or prompt bodies.** Task text is a short, redacted summary.
- **Fail open.** A failed write must not break the work it records.

## Agent runs

### `agent-start` — an agent was dispatched

| field | required | meaning |
|---|---|---|
| `agent` | yes | agent type (`parity:porter`, `fixer`, `Explore`…) |
| `id` | yes when known | the dispatch id (Claude Code: the Agent call's `tool_use_id`); pairs the stop |
| `task` | yes | redacted one-line description (≤120 chars) |
| `card` | when the dispatch names one | the card id, from an explicit `card: <id>` line of the dispatch, never from prose |
| `component`, `page` | optional | the dispatch's `target: component=<name> page=<path>` line |
| `round`, `phase`, `session`, `model` | optional | context at dispatch |
| `transcript` | optional | path of the dispatching session's transcript (`~` for the home dir) |

### `agent-backgrounded` — a background agent launched

`{agent, id, agentId}`. The only link between a dispatch id and the agent id a
background agent's stop knows.

### `agent-stop` — an agent ended. **Exactly one per agent.**

| field | required | meaning |
|---|---|---|
| `agent` | yes | |
| `id` and/or `agentId` | yes (one of them) | pairs it with its start (directly, or through `agent-backgrounded`) |
| `card`, `round` | when the start had them | copy them from the START, not from state at stop time |
| `ok` | see outcome | `true` / `false`; absent = unknown |
| `signal` | see outcome | one line: what happened (the agent's own words, or the hook's reason) |
| `reason` | when the outcome is not the agent's own | `api-error` \| `no-result` \| `denied` \| `tool-failure` \| `bad-result` |
| `probeGap` | optional | the question no command could answer (the agent wrote its own script) |
| `refsUsed` | optional | knowledge files the agent loaded (≤12 paths) |
| `durationMs`, `toolUses`, `agentTranscript` | optional | telemetry |

**The outcome**, decided in this order:
1. The agent's own result line `PARITY_RESULT: {...}` (last one in its final
   message): `ok` (or `approved` for a gate), `signal`, `probeGap`, `refsUsed`.
   An unparseable line is `ok: false, signal: "unreadable PARITY_RESULT", reason: "bad-result"`.
2. No result line, and the text is an API error (`API Error: 429 …`, 5xx,
   `overloaded`, `rate_limit_error`): `ok: false, signal: "api-error <status>", reason: "api-error"`.
3. No result line otherwise: `reason: "no-result"`, plus `ok: false, signal:
   "no-result"` when the agent owed a result (one of your own contract agents);
   no `ok` for an agent that never writes one (a general-purpose helper).
4. Refused before it ran: `ok: false, signal: "denied", reason: "denied"`.
   The tool call itself failed: `ok: false, signal: <error>, reason: "tool-failure"`.

**One stop per agent.** Several hooks can report the same agent (Claude Code
fires PostToolUse *and* SubagentStop for a foreground agent; a hook can run
twice). Before writing a stop, look for an `agent-stop` with the same `id` or
`agentId`; if there is one, write the new report as **`agent-stop-detail`**
(same fields) instead. A report you cannot yet join to its start (it knows only
`agentId`, and the report that carries `id` and `card` is still to come) is
also a detail. A detail never closes a run; readers use it to fill fields
(the transcript pointer, a real result over a `no-result`).

## Review and follow-ups — what tells a learner a card's work shipped a defect

### `review-verdict` — a gate judged a card's work

| field | required | meaning |
|---|---|---|
| `card` | yes when known | the card whose work was judged |
| `verdict` | yes | `approve` \| `changes` |
| `by` | yes | `reviewer` \| `qa` \| `security` \| `human` \| … |
| `reasons` | yes (may be `[]`) | the blockers, one line each (≤8); for `changes`, what is wrong |
| `detail` | optional | the gate's own finer verdict (qa: `identical` / `differs` / `inconclusive`) |
| `id`, `agentId`, `round` | optional | the gate run that decided it |

Emit it once, when the decision is known: with the gate agent's one
`agent-stop` (from `PARITY_RESULT.approved` and `blockers`, else `findings`),
or when a person reviews.

### `card-followup` — a new card exists because an earlier card's work was wrong

| field | required | meaning |
|---|---|---|
| `card` | yes | the new (follow-up) card, e.g. `B04b-3` or `R-SEG` |
| `of` | yes | the origin card whose work shipped the defect, e.g. `B04b`; never equal to `card` |
| `foundBy` | yes | `review` \| `qa` \| `security` \| `parity-compare` \| `hunt` \| `human` \| `unknown` |
| `reason` | yes (may be `""`) | the defect, one line |
| `by` | optional | who wrote the event (`queue-sync`…) |

Emit it **when the follow-up card is created**, in the same step (the
orchestrator writes the queue row with `followupOf`, `foundBy` and `reason`,
then emits the event). As a safety net `parity queue sync` emits it once for a
queue row that carries `followupOf` and has no event yet. The card id is never
the link: `B04b-3` may or may not be about `B04b`; only this event says so.

`foundBy` sources: `review`/`qa`/`security` — the merge gates; `parity-compare`
— a parity measurement (`parity run`, `gate`, `heatmap`, plan audit); `hunt` — the
hunter; `human` — the owner (a task, a card comment); `unknown` — nobody recorded it.

## How a learner consumes them (`parity learn`)

1. **Runs**: pair `agent-start` with its one `agent-stop` (by `id`, else
   `agentId` through `agent-backgrounded`); several stops for one agent collapse
   to one run, details fill fields. Outcome: `ok`, `failed`, `denied`,
   `orphaned`, `api-error`, `no-result`, `unmatched` (no stop), `unknown`
   (`ok` null or absent). Only `failed` runs' signals are knowledge candidates;
   `api-error`, `no-result` and `unknown` are never counted as failures of the work.
2. **Defects**: each `card-followup` (on `of`) and each `review-verdict` with
   `verdict: "changes"` (one per reason) is pinned on the **last producing
   (non-gate) run on that card that started before it**. That run "succeeded"
   but shipped the defect; the reason is clustered with failure signals across
   migrations and matched against `skills/knowledge/INDEX.md`.
3. **Old logs** (no such events): a reviewer/qa/security `ok: false` stop on a
   card stands in for the verdict, a card id `<origin>-<n>` dispatched after
   `<origin>` for the follow-up, and the report says these were guessed.
4. Logs may be split (`events.jsonl` plus dated copies `events.YYYY-MM-DD.jsonl`):
   read them all, count an identical line once.

## Minimal example

```jsonl
{"ts":"2026-11-20T10:00:00Z","type":"agent-start","agent":"parity:porter","id":"t1","task":"port hero","card":"B04b"}
{"ts":"2026-11-20T10:20:00Z","type":"agent-stop","agent":"parity:porter","id":"t1","agentId":"a1","card":"B04b","ok":true}
{"ts":"2026-11-20T10:20:01Z","type":"agent-stop-detail","agent":"parity:porter","agentId":"a1","agentTranscript":"~/.claude/projects/p/s/subagents/agent-a1.jsonl"}
{"ts":"2026-11-20T10:30:00Z","type":"agent-start","agent":"parity:reviewer","id":"t2","task":"review B04b","card":"B04b"}
{"ts":"2026-11-20T10:35:00Z","type":"agent-stop","agent":"parity:reviewer","id":"t2","card":"B04b","ok":false}
{"ts":"2026-11-20T10:35:00Z","type":"review-verdict","card":"B04b","verdict":"changes","by":"reviewer","reasons":["Hero.tsx:12 — srcset widths dropped"],"id":"t2"}
{"ts":"2026-11-20T10:40:00Z","type":"agent-start","agent":"parity:fixer","id":"t3","task":"fix B04b","card":"B04b"}
{"ts":"2026-11-20T10:50:00Z","type":"agent-stop","agent":"parity:fixer","id":"t3","card":"B04b","ok":false,"signal":"api-error 429","reason":"api-error"}
{"ts":"2026-11-21T09:00:00Z","type":"card-followup","card":"B04b-3","of":"B04b","foundBy":"parity-compare","reason":"segment banner missing on mobile"}
```

Here `t1` shipped two defects (the review's and the follow-up's), `t3` hit an
API error (not a knowledge failure), and nothing had to be guessed from ids.

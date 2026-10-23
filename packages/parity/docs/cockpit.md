# `parity cockpit` — the migration on a screen

The board, the per-page worksheet, the component deltas and the run verdict are
all artifacts on disk already. What was missing was a way to look at them that is
not a terminal or a regenerated multi-megabyte report — which is why one real
session's feedback loop was fourteen manually pasted screenshot pairs.

```bash
parity cockpit --dir <target>/.parity --output ./parity-output
parity cockpit --dir <target>/.parity --prod https://www.example.com --cand http://localhost:3000
```

Opens a local page with three views.

## Board

Every sampled page in its lane, derived from the page's components — so a page
cannot read as done while something it needs is missing. Cards carry the page
kind, what blocks them, and counts per disposition. Clicking one opens its
worksheet.

Two strips sit outside the lanes, for the two things a per-page board cannot
show:

- **Shell** — global components still to build. They block every page at once,
  so they are reported once instead of on every card.
- **No page** — components the code defines that no sampled page uses. Listed
  rather than hidden: real work with no lane.

Above the lanes, the four numbers that say whether the migration is converging:
components done, pending, how many came from the library rather than being
written here, and how many human touches it has cost.

## Diff

The component deltas from `parity bench`, dirty first — a clean component is not
what anyone opened this for. One row per difference:

| selector | property | prod | cand | Δ |
|---|---|---|---|---|
| `header` | `rect.height` | 72px | 64px | **−8** |
| `header > div[0]` | `margin-top` | 32px | 24px | **−8** |
| `header > div[0]` | `justify-self` | center | start | — |
| `header > div[1] > img[0]` | `object-fit` | cover | contain | — |

Plus the motion findings underneath (`missing-transition`, `property-set`,
`keyframes`, …) and, when `--prod` and `--cand` are both given, the two pages
side by side through the same proxy `parity ios` uses (`src/server/proxy-server.ts`). This is
the only prod × cand live view — the HTML report's Side-by-side tab was removed in its favor.

It reads `bench-*.json` from `--bench-dir`, so the view fills in as
`parity bench` runs. Nothing to wire up.

## Run

The latest run's verdict with its receipts: score and trend, critical/high
counts, checks passed, and every check with its status, issue count and summary.

## What this is not

It is the **dev-time** instrument: local, single-user, read-only. The
client-facing board is a different thing and stays a rendering job over
[`parity mcp`](./mcp.md).

Both surfaces call the same functions in `src/migrate/plan.ts`, where the lanes
and dispositions are **derived, never stored**. That is deliberate: two
definitions of "done" would disagree on the first round, and the one on a
client's screen would be the wrong one.

## Security posture

Bound to `127.0.0.1`, unauthenticated, and it will proxy an arbitrary URL with
`X-Frame-Options` and CSP stripped while reading a client's repository. That
combination is fine on a loopback socket for the person running the migration
and is not something to expose. `--host` exists and prints a warning when it is
used for anything but loopback.

Two smaller guards worth knowing about:

- `/api/bench/result?file=` accepts only a `bench-*.json` basename. The query
  decides *which* result, never which directory — a traversal string on a
  loopback server is still a file read.
- Every value from the API reaches the DOM as a text node. Component names, page
  paths and CSS selectors are the client's content, not ours, and the page never
  touches `innerHTML`.

## No build step

The page is one HTML string in `src/server/cockpit-html.ts` — markup, CSS and
about 250 lines of vanilla JS, the same way `src/report/deck-template.ts` holds
its markup. `package.json`'s `files` ships only `dist/`, so a template read from
disk works in the repo and 404s for everyone who installed from npm.

It also means editing it has one hazard: a literal backtick or `${` inside that
template literal breaks the module. `tsc` catches that instantly; the subtler
case — an over-escaped `\${` that still parses and renders `${item.path}` into
the page — is what `tests/server/cockpit-html.test.ts` is for.

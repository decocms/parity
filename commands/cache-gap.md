---
description: "Find cache gaps on the candidate worker — key leaks, routes that never cache, loader entry size"
---

# /parity:cache-gap

Find cache GAPS on the candidate worker: which decorations break the edge cache
key, which routes never cache, and how big each loader entry is. This is a
repeated-request probe over plain HTTP — no browser — so it needs volume, and it
is candidate-only by design (there is no `--prod`).

Not the same as `/parity:validate`'s `cache` module: `parity cache` asks whether
static assets are cacheable by the browser/CDN; `parity cache probe` (issue
#415 — `parity cache-gap` is a deprecated alias for the same command) asks
whether the worker's own HTML and loader caches actually HIT, and what breaks
their keys.

Load `skills/knowledge/perf/edge-caching.md` before interpreting the output —
the entry-size section is what makes the loader numbers actionable.

Route every shell command through `runner`.

Read the results from `<runDir>/cache-probe.json` (full matrix) or the
`cache-key-leak` / `cache-bypass` / `loader-cache-size` checks in `report.json`.
Do NOT report `verdict.score` as a parity score — it is not comparable.

Arguments:
- `--url <url>` — candidate base URL (required)
- `--dir <path>` — site repo root; unlocks the loader phase by reading real props from `.deco/blocks.gen.json`
- `--limit <n>` — routes in the HTML phase, `0` skips it (`--pages <n>` still
  works here but is deprecated — `--pages` is a path list everywhere else in
  parity, see issue #413)
- `--loaders` / `--loader-limit <n>` — loader phase, on by default when `--dir` is given
- `--settle <ms>` — delay between priming and measuring; raise it if everything reads as MISS
- `--samples <n>`, `--deep <n>`, `--decorations <list>`
- `--max-requests <n>` — hard ceiling; the run aborts and writes a partial report

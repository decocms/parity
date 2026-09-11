#!/usr/bin/env bash
# Bring up the whole cockpit stack pointed at a migration's .parity dir, so that
# running `/parity:migrate` in a Claude Code session reflects live in the panel.
#
#   bash scripts/cockpit-up.sh <PARITY_DIR> [PROD_URL] [CAND_URL]
#   bash scripts/cockpit-up.sh /path/to/target/.parity https://www.osklen.com http://localhost:3000
#
# Env overrides: PARITY_OUTPUT (runs dir), PARITY_BENCH (bench dir),
#                PARITY_COCKPIT_CLI (the `parity` build that has `cockpit`).
set -euo pipefail

DIR="${1:?usage: cockpit-up.sh <.parity dir> [prod url] [cand url]}"
PROD="${2:-}"
CAND="${3:-http://localhost:3000}"
OUTPUT="${PARITY_OUTPUT:-./parity-output}"
BENCH="${PARITY_BENCH:-$OUTPUT/bench}"
COCKPIT_CLI="${PARITY_COCKPIT_CLI:-/tmp/parity-cockpit/packages/parity/dist/cli.js}"
HERE="$(cd "$(dirname "$0")/.." && pwd)" # packages/cockpit

echo "cockpit stack → panel http://localhost:5599  (Ctrl+C stops all)"
trap 'kill 0' EXIT

# 1. read API: board / page / bench / context + the site proxy
node "$COCKPIT_CLI" cockpit --dir "$DIR" --output "$OUTPUT" --bench-dir "$BENCH" \
  ${PROD:+--prod "$PROD"} --cand "$CAND" --port 7799 --no-open &

# 2. write + events daemon (notes.jsonl, events.jsonl → SSE)
PARITY_DIR="$DIR" PORT=7788 bun "$HERE/server/daemon.ts" &

# 3. the panel (dev server; proxies /api + /proxy → :7799, /events + notes → :7788)
cd "$HERE" && bun run dev --port 5599

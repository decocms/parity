#!/usr/bin/env bash
# Bring up the cockpit against a REAL migration's .parity — the read-API (board /
# pages / components from the real plan), the events daemon (live SSE), and the
# panel. No fabricated data: everything shown is a projection of what's on disk.
#
#   bash scripts/demo-real-up.sh                       # defaults to the osklen migration
#   bash scripts/demo-real-up.sh <repo-with-.parity> [PROD_URL] [CAND_URL]
set -euo pipefail

REPO="${1:-/Users/danielfurtado/conductor/repos/osklen}"
DIR="$REPO/.parity"
OUTPUT="$REPO/parity-output"
BENCH="$OUTPUT/bench"
PROD="${2:-https://www.osklen.com.br}"
# The real candidate dev server (start it first: `cd <repo> && bun run dev`).
# It's a work-in-progress migration — renders real pages from real CMS blocks +
# VTEX data, honestly half-built. Falls back to mirroring prod if it isn't up.
CAND="${3:-http://localhost:5173}"
if ! curl -s -o /dev/null --max-time 3 "$CAND" 2>/dev/null; then
  echo "⚠  candidate not reachable at $CAND — start it first:"
  echo "     cd $REPO && bun run dev"
  echo "   (falling back to prod mirror for the cand pane)"
  CAND="$PROD"
fi
HERE="$(cd "$(dirname "$0")/.." && pwd)" # packages/cockpit

if [ ! -f "$DIR/migration-plan.json" ]; then
  echo "no migration-plan.json in $DIR — is this a migrated repo?" >&2
  exit 1
fi

# Free the ports this script owns.
pkill -f "server/read-api.ts" 2>/dev/null || true
pkill -f "server/daemon.ts" 2>/dev/null || true
pkill -f "vite.*--port 5599" 2>/dev/null || true
sleep 1

echo "──────────────────────────────────────────────────────────────"
echo "  panel  → http://localhost:5599"
echo "  source → $DIR"
echo "  prod   → $PROD   (live, navigable)"
echo "  cand   → $CAND"
echo ""
echo "  The board / pages / components are the REAL plan. Phase, state and"
echo "  activity reflect the migration live. Run a migration action (or"
echo "  \`parity event ...\`) and it shows up in the Activity feed + list."
echo "──────────────────────────────────────────────────────────────"
echo ""

trap 'kill 0' EXIT

# 1. read API (:7799) — real board / page / bench / context / state
PARITY_DIR="$DIR" PARITY_OUTPUT="$OUTPUT" PARITY_BENCH="$BENCH" \
  PROD_URL="$PROD" CAND_URL="$CAND" PORT=7799 bun "$HERE/server/read-api.ts" &

# 2. events daemon (:7788) — notes + events.jsonl → SSE, against the SAME .parity
PARITY_DIR="$DIR" PORT=7788 bun "$HERE/server/daemon.ts" &

# 3. the panel (:5599)
cd "$HERE" && exec bun run dev --port 5599 --strictPort

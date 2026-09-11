#!/usr/bin/env bash
# Drive one migration "round" through the REAL emitter (`parity event`) so the
# cockpit's Page + Activity fill live. Open the app (Page tab, page "/") first.
#
#   bash scripts/demo-round.sh [component] [deltas] [score]
#   bash scripts/demo-round.sh hero 12 80      # round 2: 23 → 12 deltas
#   bash scripts/demo-round.sh hero 0 92       # final:  clean → settled ✓
#
# Override paths with PARITY_CLI / PARITY_DIR.
set -euo pipefail

CLI="${PARITY_CLI:-/Users/danielfurtado/conductor/workspaces/parity/bucharest/packages/parity/dist/cli.js}"
DIR="${PARITY_DIR:-/tmp/parity-real/parity-migrate/www.osklen.com}"
COMP="${1:-hero}"
DELTAS="${2:-12}"
SCORE="${3:-80}"

# porter picks up the component → the row goes "porting" (ramp bar)
node "$CLI" event dispatch --dir "$DIR" --data "{\"component\":\"$COMP\",\"page\":\"/\",\"agent\":\"porter\"}"
sleep 2.5   # watch the ramp before it resolves

# measured against live prod → "needs-work" with the count, or "settled" if 0
CLEAN=false; [ "$DELTAS" -eq 0 ] && CLEAN=true
node "$CLI" event bench --dir "$DIR" --data "{\"component\":\"$COMP\",\"page\":\"/\",\"deltas\":$DELTAS,\"clean\":$CLEAN}"

# page score ticks up
node "$CLI" event score --dir "$DIR" --data "{\"page\":\"/\",\"score\":$SCORE,\"trend\":\"+6\"}"

echo "round done: $COMP → $DELTAS deltas, score $SCORE"

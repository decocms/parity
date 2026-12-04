#!/usr/bin/env bash
# What CI runs (.github/workflows/ci.yml), locally, in the same order, before a push.
# Keep the two in step: a gate that only CI runs is found out one push too late.
#
#   scripts/verify.sh          tests changed vs origin/main (what CI runs on a PR)
#   scripts/verify.sh --all    the whole suite (what CI runs on main)
#
# The corpus suite needs a private checkout and is skipped here, said out loud.
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

step "Typecheck";          bun run check
step "Lint";               bun run lint
step "Plugin references";  bun run check-refs
if [ "${1:-}" = "--all" ]; then
  step "Test (all)";       bun run test
else
  step "Test (changed vs origin/main)"
  (cd packages/parity && bunx vitest run --changed origin/main)
fi
step "Dead code (informational)"; bun run deadcode || echo "deadcode reported findings (informational, as in CI)"
echo
echo "NOTE: corpus suite not run (needs PARITY_CORPUS_DIR and the private corpus checkout)."
echo "verify: all CI gates passed"

#!/usr/bin/env bash
# Smoke test of the worker image (Dockerfile.worker). Runs INSIDE the image, as the user a worker runs
# as, next to the image's own daemon. It ships in the image, so it can also be run in a real sandbox:
#
#   bash /opt/parity/packages/parity/scripts/worker-smoke.sh <expected parity version>
#
# Each check uses the tool for what a worker needs it for: a version string proves only that a file
# exists. The first failure ends the run. No credential and no model call.
set -euo pipefail

expected_version=${1:?usage: worker-smoke.sh <expected parity version>}
parity_dir=/opt/parity/packages/parity
port=3000
# A public template with a lockfile whose build and page need no store and no secret.
template=https://github.com/decocms/mcp-app
template_sha=d51ad1b61af436b313018b865d3158551ac4203a
# Rendered by the template's JavaScript; its HTML is an empty <div>. So it proves that a browser ran.
template_text='Connecting to host...'

work=$(mktemp -d "${APP_ROOT:-/app}/smoke.XXXXXX")
ran=0
current=setup
server=
finish() {
  code=$?
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; fi
  rm -rf "$work"
  if [ "$code" -ne 0 ]; then echo "worker smoke: FAILED at '$current' after $ran checks" >&2; fi
}
trap finish EXIT

# "$@" stays out of any condition: inside one, bash ignores `set -e` in the function it calls.
check() {
  current=$1
  shift
  echo "== $current"
  "$@"
  ran=$((ran + 1))
}

sandbox_user() {
  [ "$(id -un):$(id -u)" = sandbox:1000 ]
  tools_read_only /opt/parity
  tools_read_only /opt/corepack
}

# Owner and mode, not a write: on a read-only root every write fails, whoever owns the file.
tools_read_only() {
  seen=$(find "$1" -type f | wc -l)
  writable=$(find "$1" \( -user "$(id -un)" -o -group "$(id -gn)" -perm -020 -o ! -type l -perm -002 \) -print)
  echo "$1: $((seen)) files"
  # A tree that is not there, or is empty, has nothing writable in it either.
  [ "$seen" -gt 0 ]
  if [ -n "$writable" ]; then
    echo "the worker can write to its own tools:" >&2
    head -n 5 <<< "$writable" >&2
    return 1
  fi
}

daemon_answers() {
  for _ in $(seq 1 30); do
    if curl -fsS http://localhost:9000/health; then
      echo
      return 0
    fi
    sleep 1
  done
  return 1
}

parity_version() {
  actual=$(parity --version)
  echo "$actual"
  [ "$actual" = "$expected_version" ]
}

template_builds() {
  git init -q "$work/app"
  cd "$work/app"
  git remote add origin "$template"
  git fetch -q --depth 1 origin "$template_sha"
  git checkout -q -b main FETCH_HEAD
  bun install --frozen-lockfile
  bun run build
  [ -s dist/client/index.html ]
}

page_opens() {
  cd "$work/app"
  node_modules/.bin/vite preview --port "$port" --strictPort &
  server=$!
  curl -fsS --retry 30 --retry-delay 1 --retry-connrefused -o /dev/null "http://localhost:$port/"
  parity probe --cand "http://localhost:$port" --viewports mobile --text > "$work/probe.json"
  cat "$work/probe.json"
  grep -F "$template_text" "$work/probe.json" > /dev/null
}

commits_in_a_worktree() {
  cd "$work/app"
  git worktree add -q -b task "$work/task"
  cd "$work/task"
  echo smoke > smoke.txt
  git add smoke.txt
  git -c user.name=smoke -c user.email=smoke@example.com commit -q -m "chore: smoke"
  # Read from the first checkout: the commit is in the shared repository, and only on its branch.
  cd "$work/app"
  [ "$(git show task:smoke.txt)" = smoke ]
  [ "$(git rev-parse main)" = "$template_sha" ]
}

# Installs a local dependency and runs a script that loads it.
package_manager() {
  mkdir -p "$work/$1/dep"
  cd "$work/$1"
  echo '{"name":"dep","version":"1.0.0"}' > dep/package.json
  echo 'module.exports = "dep loaded";' > dep/index.js
  echo 'console.log(require("dep"));' > main.js
  echo '{"name":"smoke","version":"1.0.0","dependencies":{"dep":"file:./dep"},"scripts":{"hi":"node main.js"}}' > package.json
  "$1" install
  "$1" run hi > out.txt
  cat out.txt
  grep -F "dep loaded" out.txt > /dev/null
}

# The run has Corepack's network off, so the checks above prove that the image carries its versions. A
# project may pin another, and that one is downloaded: only here is the network on.
pinned_version() {
  mkdir "$work/pinned"
  cd "$work/pinned"
  echo '{"name":"pinned","version":"1.0.0","packageManager":"pnpm@9.15.0"}' > package.json
  [ "$(COREPACK_ENABLE_NETWORK=1 pnpm --version)" = 9.15.0 ]
}

# The handshake between the SDK and the CLI binary it ships. The prompt never yields a message, so
# nothing is sent to a model and no credential is needed.
agent_sdk_starts() {
  cd "$parity_dir"
  timeout 60 node --input-type=module -e '
    import { query } from "@anthropic-ai/claude-agent-sdk";
    async function* idle() { await new Promise(() => {}); }
    const q = query({ prompt: idle(), options: { settingSources: [] } });
    const commands = await q.supportedCommands();
    console.log(`agent sdk: ${commands.length} commands`);
    process.exit(commands.length > 0 ? 0 : 1);
  '
}

check "runs as the sandbox user, tools read-only" sandbox_user
check "the image's daemon answers" daemon_answers
check "parity is the expected version" parity_version
check "a public template clones, installs and builds" template_builds
check "parity opens the built page in its browser" page_opens
check "git commits in a worktree" commits_in_a_worktree
check "npm installs and runs" package_manager npm
check "pnpm installs and runs" package_manager pnpm
check "yarn installs and runs" package_manager yarn
check "a project gets the pnpm version it pins" pinned_version
check "the Agent SDK starts its CLI" agent_sdk_starts

# The workflow looks for this exact line: a script that stopped early, or was empty, does not print it.
current="count"
[ "$ran" -eq 11 ]
echo "worker smoke: 11 of 11 checks passed"

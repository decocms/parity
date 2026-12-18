#!/usr/bin/env node
// Bash safety net for `.parity/migration.json`. The Write/Edit guard (state-layout-guard.mjs) cannot
// see a shell write, and in real runs the state file is mostly written by one: `jq '…' migration.json
// > tmp && mv tmp migration.json`, or a `python3 -` that dumps the file. A PostToolUse hook cannot
// deny (the command already ran), so this one does the next best thing: it notices, tells the agent
// the key is a copy and where the data lives, and leaves a `state-stray-key {key}` event for the
// doctor and the hub.
//
// One script, two phases, told apart by hook_event_name:
//   PreToolUse   snapshot the top-level keys (and the sub-keys of pointer keys) before the command;
//   PostToolUse  read the file again, and for every key the command introduced that is not in the
//                layout registry, warn + emit.
// Cheap by construction: a command that does not mention `migration.json` costs one regex and an exit
// (the node start-up is the only price), and the snapshot is a few hundred bytes. If the snapshot is
// missing (the Pre phase did not run) nothing is compared: a comparison against nothing would call
// every legacy key new. Fails OPEN on any unreadable input; `parity doctor` is the backstop.
// The check itself is `introduced()` (hooks/lib/state-layout.mjs), the Write/Edit guard's, so both hooks judge the same way.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { emit, findState } from "./lib/state.mjs";
import { introduced, isObj, patternKey } from "./lib/state-layout.mjs";

const MENTIONS = /migration\.json/;

/** The state file a command is about: a path it names, else the nearest one above `cwd`. */
export function targetFile(command, cwd) {
  for (const tok of command.match(/[^\s'"`=<>|;&()]*migration\.json/g) ?? []) {
    const p = tok.startsWith("~") ? join(homedir(), tok.slice(1)) : isAbsolute(tok) ? tok : resolve(cwd, tok);
    if (existsSync(p)) return p;
  }
  return findState(cwd);
}

const snapPath = (input, file) =>
  join(
    tmpdir(),
    "parity-state-snap",
    `${createHash("sha1").update(`${input.session_id ?? ""}|${input.tool_use_id ?? ""}|${file}`).digest("hex").slice(0, 20)}.json`,
  );

/** The keys of the state file, and the sub-keys of the pointer keys (all `introduced` looks at). */
export function shape(state, layout) {
  const out = {};
  for (const [k, v] of Object.entries(state)) {
    out[k] = layout.keys[k]?.pointerOnly && isObj(v) ? Object.fromEntries(Object.keys(v).map((s) => [s, 1])) : 1;
  }
  return out;
}

/** A Pre another hook denied never reaches its Post; drop snapshots older than an hour. */
function sweepOrphans(dir) {
  try {
    for (const n of readdirSync(dir)) {
      const f = join(dir, n);
      if (Date.now() - statSync(f).mtimeMs > 3600_000) rmSync(f, { force: true });
    }
  } catch {
    /* the directory does not exist yet */
  }
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  if (input.tool_name !== "Bash") return;
  const command = String(input.tool_input?.command ?? "");
  if (!MENTIONS.test(command)) return;
  const file = targetFile(command, String(input.cwd ?? process.cwd()));
  if (!file) return;
  const snap = snapPath(input, file);

  let layout;
  try {
    layout = JSON.parse(readFileSync(new URL("./lib/state-layout.json", import.meta.url), "utf8"));
  } catch {
    return;
  }
  const state = () => {
    try {
      const s = JSON.parse(readFileSync(file, "utf8"));
      return isObj(s) ? s : null;
    } catch {
      return null;
    }
  };

  if (input.hook_event_name === "PreToolUse") {
    sweepOrphans(dirname(snap));
    const s = state();
    if (!s) return;
    mkdirSync(dirname(snap), { recursive: true });
    writeFileSync(snap, JSON.stringify(shape(s, layout)));
    return;
  }

  if (input.hook_event_name !== "PostToolUse" || !existsSync(snap)) return;
  let before;
  try {
    before = JSON.parse(readFileSync(snap, "utf8"));
  } finally {
    rmSync(snap, { force: true });
  }
  const after = state();
  if (!after || !isObj(before)) return;

  const problems = introduced(before, after, layout);
  if (problems.length === 0) return;
  const parityDir = dirname(file);
  for (const k of Object.keys(after)) {
    // introduced() reports by message; the event names the KEY so the doctor and the hub can count it.
    if ((!layout.keys[k] && !(k in before) && !patternKey(k, layout)) || problems.some((p) => p.startsWith(`"${k}" is a pointer`))) {
      emit(parityDir, "state-stray-key", { key: k, via: "bash" });
    }
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: `${problems.join(" ")} That write to .parity/migration.json went through the shell, which no guard can stop, so it is already on disk: it is a copy no code reads and it will drift. Remove it with \`parity state\` (read the real home with \`parity state get <key> --json\`; table: skills/migration-orchestrator/state-layout.md) and write state only with \`parity state set <key> --json '<value>'\` or \`parity state merge --json '{...}'\`. A \`state-stray-key\` event was logged; \`parity doctor\` lists it.`,
      },
    }),
  );
}

// Unconditionally: an entry-point check on import.meta.url breaks under a symlinked install.
try {
  main();
} catch {
  /* fail open */
}

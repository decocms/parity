#!/usr/bin/env node
// PreToolUse(Write|Edit|MultiEdit) gate on `.parity/migration.json`: an agent write that INTRODUCES a
// top-level key outside the layout registry is denied, with the place that data lives. migration.json
// is free-form, so nothing refused a new key, and agents grew copies no code reads (a `scopePages`
// beside routes.json, an `intake` copy beside intake.json, `round0..N` beside rounds/) that then
// drifted from the real source. See packages/parity/src/migrate/state-layout.ts.
//
// DENY vs WARN, decided by what this hook can see:
//   - It can compute the file as it will be after the write (Write: `content`; Edit/MultiEdit: apply
//     the replacements to the current text) and parse it → the new keys are known → DENY on a key that
//     is not registered, or a pointer key (`intake`) that grows sub-keys.
//   - It cannot (the edit does not apply to the current file, or the result is not JSON) → it does
//     not guess: WARN through additionalContext, never a deny. Blocking on a guess would stop a
//     legitimate write; staying silent would let the copy in. `parity doctor` is the backstop.
// Only keys that are NEW relative to the file on disk count: a legacy key that is already there is
// left alone, so a stale state can still be updated in place and cleaned up by the owner.
//
// The registry arrives as hooks/lib/state-layout.json, generated from the TypeScript registry
// (`bun run sync-state-layout`; a test fails on drift). Fails OPEN on any unreadable input.

import { existsSync, readFileSync } from "node:fs";

const out = (obj) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...obj } }));
  process.exit(0);
};
const allow = () => process.exit(0);
const deny = (reason) => out({ permissionDecision: "deny", permissionDecisionReason: reason });
const warn = (msg) => out({ additionalContext: msg });

const TARGET = /(^|[\\/])\.parity[\\/]migration\.json$/;

function applyEdit(text, e) {
  if (typeof e?.old_string !== "string" || typeof e?.new_string !== "string") return null;
  if (e.old_string === "" || !text.includes(e.old_string)) return null;
  return e.replace_all ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, () => e.new_string);
}

/** The file's text after the tool runs, or null when that cannot be known from the input. */
export function textAfter(tool, input, current) {
  if (tool === "Write") return typeof input.content === "string" ? input.content : null;
  if (tool === "Edit") return applyEdit(current, input);
  if (tool === "MultiEdit") {
    let t = current;
    for (const e of input.edits ?? []) {
      t = applyEdit(t, e);
      if (t === null) return null;
    }
    return t;
  }
  return null;
}

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Problems with the keys a write introduces. `layout` is hooks/lib/state-layout.json. */
export function introduced(before, after, layout) {
  const problems = [];
  for (const [k, v] of Object.entries(after)) {
    const reg = layout.keys[k];
    if (!reg) {
      if (k in before) continue; // legacy key already on disk: not introduced by this write
      const hint = layout.misplaced.find((m) => new RegExp(m.pattern, "i").test(k));
      problems.push(
        `"${k}" is not a registered migration.json key.${hint ? ` That data lives in: ${hint.home}.` : " There is no registered place for it: do not add a key."}`,
      );
    } else if (reg.pointerOnly && isObj(v)) {
      const had = isObj(before[k]) ? Object.keys(before[k]) : [];
      const extra = Object.keys(v).filter((s) => !reg.pointerOnly.includes(s) && !had.includes(s));
      if (extra.length)
        problems.push(
          `"${k}" is a pointer {${reg.pointerOnly.join(", ")}} and must not carry ${extra.join(", ")}: that is a copy of ${reg.noDuplicate ?? "another file"}.`,
        );
    }
  }
  return problems;
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return allow();
  }
  const tool = String(input.tool_name ?? "");
  const args = input.tool_input ?? {};
  const file = String(args.file_path ?? "");
  if (!/^(Write|Edit|MultiEdit)$/.test(tool) || !TARGET.test(file)) return allow();

  let layout;
  try {
    layout = JSON.parse(readFileSync(new URL("./lib/state-layout.json", import.meta.url), "utf8"));
  } catch {
    return allow();
  }
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  let before = {};
  try {
    if (current.trim()) before = JSON.parse(current);
  } catch {
    // an already-broken state file: nothing to compare against, so judge only what the write says
  }
  const text = textAfter(tool, args, current);
  let after = null;
  try {
    after = text === null ? null : JSON.parse(text);
  } catch {
    /* handled below */
  }
  if (!isObj(after)) {
    return warn(
      "state-layout guard could NOT verify this write to .parity/migration.json (the edit does not apply to the file on disk, or the result is not a JSON object), so it was not checked for new top-level keys. Keep every datum in its one registered home — skills/migration-orchestrator/state-layout.md; run `parity doctor` afterwards.",
    );
  }
  const problems = introduced(isObj(before) ? before : {}, after, layout);
  if (problems.length === 0) return allow();
  return deny(
    `${problems.join(" ")} Each datum has ONE home and ONE reader (skills/migration-orchestrator/state-layout.md; read with \`parity state get <key> --json\`). A key an agent invents is a copy no code reads and it drifts. If the key is genuinely needed, register it in packages/parity/src/migrate/state-layout.ts first. \`parity doctor\` lists strays.`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch {
    allow();
  }
}

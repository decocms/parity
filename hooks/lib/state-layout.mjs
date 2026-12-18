// Shared by the two hooks that guard `.parity/migration.json`: state-layout-guard.mjs (Write/Edit,
// can deny) and state-stray-key.mjs (Bash, can only report). They live here, not in a hook entry
// file, so an entry file can call main() unconditionally: an `import.meta.url === file://argv[1]`
// check fails when the plugin is installed through a symlink (`ln -s "$PWD" ~/.claude/skills/parity`,
// the documented dev install) or under a path with a space, and the hook then silently does nothing.

export const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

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

export const patternKey = (k, layout) => (layout.keyPatterns ?? []).some((p) => new RegExp(p).test(k));

/** Problems with the keys a write introduces. `layout` is hooks/lib/state-layout.json. */
export function introduced(before, after, layout) {
  const problems = [];
  for (const [k, v] of Object.entries(after)) {
    const reg = layout.keys[k];
    if (!reg) {
      if (k in before || patternKey(k, layout)) continue; // legacy key already on disk, or a registered family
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

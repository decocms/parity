#!/usr/bin/env node
// PreToolUse(playwright-mcp) gate: during an active migration whose `.parity/routes.json` exists,
// the browser may only navigate inside the allow-list. This is the "boundary" the agents' prose
// rules cannot be: a sweeper that wanders into the storefront is stopped before the request.
//
//   - No active migration, or no routes.json → ALLOW (opt-in, the plugin stays invisible).
//   - routes.json present but invalid/empty → DENY with the reason (never "no scope", never
//     "nothing allowed" in silence: the owner must see it).
//   - navigate / tabs(new,url) with a URL whose path is outside the list → DENY.
//   - run_code_unsafe / evaluate that navigates (goto, location, window.open) → DENY: a script can
//     leave the list without a URL this hook can read. Click-driven wandering is bounded by the
//     final-URL guard in the checks, not here.
//
// The matcher below mirrors src/scope/routes.ts `inScope`; tests/plugin/routes-scope-guard.test.ts
// runs both over one table so they cannot drift. Fails OPEN on any unreadable input except the
// explicit invalid-routes.json case.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activeMigration } from "./lib/state.mjs";

const allow = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
  process.exit(0);
};

export function normalize(input) {
  let p = String(input).trim();
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      return "";
    }
  }
  p = (p.split(/[?#]/, 1)[0] ?? "").replace(/\/{2,}/g, "/");
  if (!p.startsWith("/")) p = `/${p}`;
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function regexOf(pattern) {
  const p = normalize(pattern);
  const body = p
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .split("**")
    .map((seg) => seg.replace(/\*/g, "[^/]*"))
    .join("")
    .replace(/\/$/, "(?:/.*)?")
    .replace(//g, ".*");
  return new RegExp(`^${body}$`);
}

export function inScope(pathOrUrl, scope) {
  const p = normalize(pathOrUrl);
  if (!p) return false;
  if ((scope.deny ?? []).some((d) => regexOf(d).test(p))) return false;
  return scope.allow.some((a) => regexOf(a).test(p));
}

/** { state: none|valid|invalid } for the migration dir that owns `stateFile`. */
export function readScope(stateFile) {
  const file = join(dirname(stateFile), "routes.json");
  if (!existsSync(file)) return { state: "none" };
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    if (!s || !Array.isArray(s.allow) || s.allow.length === 0 || s.allow.some((x) => typeof x !== "string" || !x.startsWith("/"))) {
      return { state: "invalid", file, reason: "allow must be a non-empty list of patterns starting with /" };
    }
    return { state: "valid", file, scope: { allow: s.allow, deny: Array.isArray(s.deny) ? s.deny : [] } };
  } catch (e) {
    return { state: "invalid", file, reason: `not valid JSON (${e.message})` };
  }
}

const NAVIGATES = /\b(goto|location\s*[.=]|window\.open|history\.(push|replace)State)\b/;

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return allow();
  }
  const mig = activeMigration(input.cwd ?? process.cwd());
  if (!mig) return allow();
  const r = readScope(mig.file);
  if (r.state === "none") return allow();
  if (r.state === "invalid") return deny(`${r.file} is invalid: ${r.reason}. Fix it (parity routes show) before browsing.`);

  const tool = String(input.tool_name ?? "");
  const args = input.tool_input ?? {};
  const list = `routes.json allows ${r.scope.allow.join(", ")}${r.scope.deny.length ? ` (deny ${r.scope.deny.join(", ")})` : ""}`;
  if (/browser_navigate$/.test(tool) || (/browser_tabs$/.test(tool) && args.url)) {
    const url = String(args.url ?? "");
    if (!url || url === "about:blank") return allow();
    if (!inScope(url, r.scope)) return deny(`${url} is outside the migration's route scope — do not visit it. ${list}.`);
    return allow();
  }
  if (/browser_(run_code_unsafe|evaluate)$/.test(tool)) {
    const code = String(args.code ?? args.function ?? "");
    if (NAVIGATES.test(code)) return deny(`This script navigates, which cannot be checked against the route scope. Use browser_navigate to a path inside it. ${list}.`);
  }
  return allow();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch {
    allow();
  }
}

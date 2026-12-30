// The route scope as the browser tools see it: shared by the plugin's gate (hooks/routes-scope-guard.mjs)
// and the hub's dispatch policy (packages/parity/src/hub/dispatch-policy.ts).

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

/** Why this browser call leaves the scope `r` (readScope's shape), or null. An invalid scope refuses all of them. */
export function routesReason(toolName, input, r) {
  const tool = String(toolName ?? "");
  const args = input ?? {};
  if (r.state === "none") return null;
  if (r.state === "invalid") return `${r.file} is invalid: ${r.reason}. Fix it (parity routes show) before browsing.`;
  const list = `routes.json allows ${r.scope.allow.join(", ")}${r.scope.deny.length ? ` (deny ${r.scope.deny.join(", ")})` : ""}`;
  if (/browser_navigate$/.test(tool) || (/browser_tabs$/.test(tool) && args.url)) {
    const url = String(args.url ?? "");
    if (!url || url === "about:blank" || inScope(url, r.scope)) return null;
    return `${url} is outside the migration's route scope — do not visit it. ${list}.`;
  }
  if (/browser_(run_code_unsafe|evaluate)$/.test(tool) && NAVIGATES.test(String(args.code ?? args.function ?? "")))
    return `This script navigates, which cannot be checked against the route scope. Use browser_navigate to a path inside it. ${list}.`;
  return null;
}

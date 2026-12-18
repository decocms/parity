import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  PARITY_ENTRIES,
  PATTERN_ENTRIES,
  STATE_KEYS,
  isRegisteredKey,
  misplacedHome,
} from "../migrate/state-layout.ts";

interface DoctorFinding {
  level: "warn";
  /** `migration.json` for a top-level key, `.parity` for an entry beside it. */
  where: "migration.json" | ".parity";
  name: string;
  message: string;
  /** The registered place that data belongs, when there is one. */
  home?: string;
}

export interface DoctorReport {
  checked: { keys: number; entries: number };
  findings: DoctorFinding[];
}

/** The owner moves leftovers here on purpose; never reported, never descended into. */
const IGNORED = new Set(["attic"]);
const REGISTERED_ENTRIES = new Set(PARITY_ENTRIES.map((e) => e.name));

/**
 * Pure audit of one `.parity` directory against the layout registry. Returns an error when there is no
 * migration.json to audit: "checked nothing" must not be reported as "nothing wrong".
 */
export function auditStateLayout(dir: string): DoctorReport | { error: string } {
  const statePath = join(dir, "migration.json");
  if (!existsSync(statePath)) return { error: `no ${statePath}: nothing to check` };
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch (err) {
    return { error: `${statePath} is not valid JSON (${(err as Error).message})` };
  }

  // An empty state is "nothing to check", not "nothing wrong": a `{}` would otherwise print a clean bill.
  if (Object.keys(state).length === 0) return { error: `${statePath} has no keys: nothing to check` };

  const findings: DoctorFinding[] = [];
  const registered = new Map(STATE_KEYS.map((k) => [k.name, k]));
  const keys = Object.keys(state);
  for (const k of keys) {
    const item = registered.get(k);
    if (!item && isRegisteredKey(k)) continue; // a registered family (`gates…`)
    if (!item) {
      const home = misplacedHome(k);
      findings.push({
        level: "warn",
        where: "migration.json",
        name: k,
        message: `key "${k}" is not in the layout registry: no code reads it, so it is a copy or a note that will drift${
          home ? `; the data lives in ${home}` : ""
        }`,
        ...(home ? { home } : {}),
      });
      continue;
    }
    const v = state[k];
    if (item.pointerOnly && v && typeof v === "object" && !Array.isArray(v)) {
      const extra = Object.keys(v).filter((s) => !item.pointerOnly?.includes(s));
      if (extra.length > 0)
        findings.push({
          level: "warn",
          where: "migration.json",
          name: k,
          message: `"${k}" must be a pointer {${item.pointerOnly.join(", ")}} but also carries ${extra.join(", ")}: a copy of ${item.noDuplicate ?? "another file"}`,
        });
    }
  }

  const entries = readdirSync(dir).filter((n) => !n.startsWith(".") && !IGNORED.has(n));
  for (const n of entries) {
    const full = join(dir, n);
    const isDir = statSync(full).isDirectory();
    const regName = isDir ? `${n}/` : n;
    if (REGISTERED_ENTRIES.has(regName) || PATTERN_ENTRIES.some((re) => re.test(n))) continue;
    // A scoped sub-plan (`parity plan --dir .parity/<name>`) is a whole nested layout of its own.
    if (isDir && existsSync(join(full, "migration-plan.json"))) continue;
    const home = misplacedHome(n);
    findings.push({
      level: "warn",
      where: ".parity",
      name: regName,
      message: `"${regName}" is not in the layout registry${home ? `; the data lives in ${home}` : "; move it to attic/ or register it"}`,
      ...(home ? { home } : {}),
    });
  }
  return { checked: { keys: keys.length, entries: entries.length }, findings };
}

/** 0 clean, 1 something outside the registry, 2 nothing could be checked. */
export function doctorCommand(opts: { dir: string; json?: boolean }): number {
  const r = auditStateLayout(opts.dir);
  if ("error" in r) {
    console.error(`parity doctor: ${r.error}`);
    return 2;
  }
  if (opts.json) {
    console.log(JSON.stringify({ ok: r.findings.length === 0, ...r }));
    return r.findings.length === 0 ? 0 : 1;
  }
  for (const f of r.findings) console.log(`warn  ${f.where} ${f.name} — ${f.message}`);
  console.log(
    `${r.checked.keys} migration.json key(s) and ${r.checked.entries} .parity entr${r.checked.entries === 1 ? "y" : "ies"} checked: ${
      r.findings.length === 0 ? "all in the registry" : `${r.findings.length} outside it (attic/ is ignored)`
    }`,
  );
  return r.findings.length === 0 ? 0 : 1;
}

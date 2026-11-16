import type { ConsoleEntry } from "../types/schema.ts";

export type ConsoleClass =
  | "hydration"
  | "section-crash"
  | "not-found"
  | "csp"
  | "request-failed"
  | "generic";

export interface ClassifiedConsole {
  entry: ConsoleEntry;
  cls: ConsoleClass;
  key: string; // dedup key (normalized text without volatile numbers/IDs)
}

/**
 * React's own hydration messages — never a bare word. `/hydrat/` and the `useDevice`/`usePlatform`
 * hook names used to be here and labelled anything that merely mentioned them (a stack frame, a
 * component name) as a server/client divergence, which sent fixers hunting for one that did not
 * exist. The hook names are a likely CAUSE of a mismatch, not a symptom: the mismatch itself
 * always prints one of the messages below.
 */
const HYDRATION_PATTERNS = [
  /hydration (?:failed|mismatch|error)/i,
  /(?:error|errors) (?:while|during) hydrat/i,
  /tree hydrat/i,
  /text content does not match/i,
  /server[- ]rendered html/i,
  /(?:server|client|text content|prop|attribute|html)\b.{0,80}did(?: not|n't) match/i,
  // Production builds emit minified codes instead of the readable message
  // (issue #54): #418 hydration failed, #423 error during hydration,
  // #425 text mismatch.
  /minified react error #(418|423|425)\b/i,
];

/**
 * A section/component that threw and was caught by an error boundary. The first two are what the
 * CMS wrapper prints; the third is React's own follow-up line for an uncaught render error. These
 * are deterministic render failures, not a server/client divergence, so they are checked BEFORE
 * hydration for the CMS shapes (whose text can quote any error) and after it for React's generic
 * line (which React also prints after an uncaught hydration error).
 */
const SECTION_CRASH_PATTERNS = [/\bSection "[^"]+" crashed\b/, /\bSectionErrorBoundary\b/];
const COMPONENT_ERROR_LINE = /The above error occurred in the <([^>\s]+)> component/i;

/** Section name and thrown error of a caught crash; fields are absent when the message omits them. */
export function parseSectionCrash(text: string): { section?: string; error?: string } {
  const section =
    text.match(/\bSection "([^"]+)" crashed/)?.[1] ?? text.match(COMPONENT_ERROR_LINE)?.[1];
  // "crashed: <Error text> at Frame (file:1:2) …" — the error ends where the stack starts.
  const raw = text.match(/\bcrashed:\s*([\s\S]*?)(?:\s+at\s+\S+\s+\(|\n\s*at\s|$)/)?.[1]?.trim();
  return { ...(section ? { section } : {}), ...(raw ? { error: raw } : {}) };
}

const CSP_PATTERNS = [
  /content security policy/i,
  /violates the following content security/i,
  /refused to (?:execute|load|connect)/i,
];

const NOT_FOUND_PATTERNS = [
  /404/,
  /not found/i,
  /failed to load resource: the server responded with a status of 404/i,
];

export function classify(entry: ConsoleEntry): ConsoleClass {
  if (SECTION_CRASH_PATTERNS.some((p) => p.test(entry.text))) return "section-crash";
  if (HYDRATION_PATTERNS.some((p) => p.test(entry.text))) return "hydration";
  if (COMPONENT_ERROR_LINE.test(entry.text)) return "section-crash";
  if (CSP_PATTERNS.some((p) => p.test(entry.text))) return "csp";
  if (NOT_FOUND_PATTERNS.some((p) => p.test(entry.text))) return "not-found";
  if (entry.text.startsWith("[request-failed]")) return "request-failed";
  return "generic";
}

function dedupKey(entry: ConsoleEntry): string {
  // Strip numbers, hex IDs, line:column anchors
  return entry.text
    .replace(/\b\d{2,}\b/g, "<N>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<HEX>")
    .replace(/:\d+:\d+/g, "")
    .toLowerCase()
    .trim();
}

export interface ConsoleDiff {
  prodErrors: ClassifiedConsole[];
  candErrors: ClassifiedConsole[];
  newInCand: ClassifiedConsole[];
  resolvedInCand: ClassifiedConsole[];
  anyFailed: boolean;
}

export interface ConsoleDiffOptions {
  /** Glob/regex patterns to ignore (e.g. "ERR_BLOCKED_BY_CLIENT"). */
  ignorePatterns?: string[];
  /** Only consider errors (drop warnings, info, etc). Default true. */
  errorsOnly?: boolean;
}

export function diffConsole(
  prod: ConsoleEntry[],
  cand: ConsoleEntry[],
  opts: ConsoleDiffOptions = {},
): ConsoleDiff {
  const errorsOnly = opts.errorsOnly ?? true;
  const ignoreRes = (opts.ignorePatterns ?? []).map((p) => new RegExp(p, "i"));

  const filter = (entries: ConsoleEntry[]): ClassifiedConsole[] => {
    const seen = new Map<string, ClassifiedConsole>();
    for (const e of entries) {
      if (errorsOnly && e.type !== "error") continue;
      if (ignoreRes.some((re) => re.test(e.text))) continue;
      const key = dedupKey(e);
      if (!seen.has(key)) {
        seen.set(key, { entry: e, cls: classify(e), key });
      }
    }
    return [...seen.values()];
  };

  const prodErrors = filter(prod);
  const candErrors = filter(cand);
  const prodKeys = new Set(prodErrors.map((e) => e.key));
  const candKeys = new Set(candErrors.map((e) => e.key));

  const newInCand = candErrors.filter((e) => !prodKeys.has(e.key));
  const resolvedInCand = prodErrors.filter((e) => !candKeys.has(e.key));
  return {
    prodErrors,
    candErrors,
    newInCand,
    resolvedInCand,
    anyFailed: newInCand.length > 0,
  };
}

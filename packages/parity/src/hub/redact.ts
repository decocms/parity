/**
 * Credentials out of transcript text before it leaves the machine: a hub can be reached from a phone,
 * and a transcript quotes whatever a command printed. Shapes and names, not knowledge: a secret with
 * neither a known prefix nor a telling name beside it passes. `hooks/lib/redact.mjs` also drops every long
 * run of letters and digits: right for a one-line summary, but here it would take the paths and commit SHAs
 * out of the output a person opened to read.
 */
const NAME =
  "(?:password|passwd|secret[\\w-]{0,40}|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization)";
const R = "[redacted]";
// The agent chooses this text, and a call is read whole: no rule may walk a long run again from each of its
// characters, hence the bounds and the lookarounds.
const RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, R],
  [
    /\b(?:(?:sk|pk|rk)-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{20,}|AIza[\w-]{20,}|AKIA[0-9A-Z]{12,}|xox[abprs]-[\w-]{10,})/g,
    R,
  ],
  [/eyJ(?:(?!eyJ)[\w-]){10,}\.[\w-]{10,}(?:\.[\w-]*)?/g, R],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{16,}/gi, `$1 ${R}`],
  [/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, `$1${R}@`],
  // A cookie header has pairs in it; `cookie: string` in a type does not.
  [/(cookie\\?["']?\s*:\s*\\?["']?)[^\n"'=]{1,200}=[^\n"']*/gi, `$1${R}`],
  [new RegExp(`((?<![\\w-])--[\\w-]{0,60}${NAME}(?:=|\\s+))(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s"']+)`, "gi"), `$1${R}`],
  // Quoted: any length. Bare: 8 or more, or `token: string` in code would go too.
  [
    new RegExp(`(${NAME}\\\\?["']?\\s*[=:]\\s*)(\\\\?["'])(?:(?!\\2)[^\\n])+\\2`, "gi"),
    `$1$2${R}$2`,
  ],
  [new RegExp(`(${NAME}\\s*[=:]\\s*)[^\\s"']{8,}`, "gi"), `$1${R}`],
];

export const redactSecrets = (text: string): string =>
  RULES.reduce((t, [re, to]) => t.replace(re, to), text);

/** A field of a tool's input whose value goes whatever it looks like. */
export const secretName = (name: string): boolean => new RegExp(`${NAME}$`, "i").test(name);

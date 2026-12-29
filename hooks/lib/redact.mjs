// Shared by the hooks that put free text from a prompt or an agent's reply into
// events.jsonl. That file is world-readable once a target repo is pushed, and a
// prompt can carry a token pasted by the user or client content, so the rule is:
// redact first, truncate second (cutting first could leave half a token that no
// pattern matches), and over-redact rather than under-redact.

const PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, // OpenAI / Anthropic style
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // The END line is optional: a key cut by someone else's truncation is still a key.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];
// A long run of base64/hex-looking characters that mixes letters and digits.
// Requiring both keeps plain long words and most paths intact. The mix is tested in a
// callback, not with lookaheads: those rescan the run from every position, which on a
// megabyte of one repeated letter (a tool's output) is minutes of blocked process.
const LONG_RUN = /[A-Za-z0-9+/_=-]{32,}/g;
const mixed = (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? "[redacted]" : run);
const URL_PASSWORD = /(:\/\/[^\s:/@"']{0,200}:)[^\s/@"']+@/g;

const NAMES =
  "token|secret|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie";
// What follows the name: `KEY`, `_PROD`, … then the quotes of a JSON key (escaped when the JSON is
// itself inside a string), then the value: an escaped or plain quoted string WHOLE (it may hold
// spaces; with no closing quote, to the end), an auth scheme with its credential, cookie pairs, or a word.
const KEYED = new RegExp(
  `(${NAMES})((?:key|[_-][\\w-]{0,40})?\\\\*["']?\\s*[:=]\\s*)` +
    `(?:\\\\+"[\\s\\S]*?(?:\\\\+"|$)|"[^"\\\\]*(?:\\\\[\\s\\S][^"\\\\]*)*"?|'[^'\\n]*'?|` +
    `(?:(?:Basic|Bearer|Digest|Token)\\s+)?(?:[^\\s;"']+;[ \\t]*)*[^\\s"']+)`,
  "gi",
);

export function redact(text) {
  let out = String(text ?? "");
  // Names first: a pattern that eats half of a quoted value would leave the other half behind.
  out = out.replace(KEYED, "$1$2[redacted]").replace(URL_PASSWORD, "$1[redacted]@");
  for (const re of PATTERNS) out = out.replace(re, "[redacted]");
  return out.replace(LONG_RUN, mixed);
}

const SECRET_NAME = new RegExp(`${NAMES}|credential`, "i");
const PATH_NAME = /^(?:file_?path|notebook_path|path|cwd)$/i;
/** `max_tokens: 4096` is a count; `token: 482913` is a one-time code. */
const isCount = (name, v) => typeof v === "number" && /tokens/i.test(name);

/**
 * The same rule for a parsed value (a tool's input or output), where the name of a secret is a key
 * and not text beside it: everything under such a key goes, however short or nested. A
 * `{name: "DB_PASSWORD", value: "…"}` pair (env lists, headers, form fields) counts as a key too.
 */
export function redactValue(value, name = "", secret = false) {
  const hide = secret || SECRET_NAME.test(name);
  if (typeof value === "string") {
    if (hide && value) return "[redacted]";
    // Segment by segment, or a long path with a digit in it reads as one long random run.
    return PATH_NAME.test(name) ? value.split("/").map(redact).join("/") : redact(value);
  }
  if (typeof value === "number") return hide && !isCount(name, value) ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, name, hide));
  if (value === null || typeof value !== "object") return value;
  const label = [value.name, value.key].find((v) => typeof v === "string") ?? "";
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      // A count's name (`cacheCreationEphemeral1hInputTokens`) is long and mixed enough to read as a random run.
      isCount(k, v) ? k : redact(k),
      redactValue(v, k, hide || (k === "value" && SECRET_NAME.test(label))),
    ]),
  );
}

/** One line, redacted, then cut to `max` characters. */
export function brief(text, max) {
  return redact(
    String(text ?? "")
      .replace(/\s+/g, " ")
      .trim(),
  ).slice(0, max);
}

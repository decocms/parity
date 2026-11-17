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
  // A long run of base64/hex-looking characters that mixes letters and digits.
  // Requiring both keeps plain long words and most paths intact.
  /(?=[A-Za-z0-9+/_=-]*\d)(?=[A-Za-z0-9+/_=-]*[A-Za-z])[A-Za-z0-9+/_=-]{32,}/g,
];
const KEYED = /\b(token|secret|password|passwd|api[_-]?key|authorization)(\s*[:=]\s*)\S+/gi;

export function redact(text) {
  let out = String(text ?? "");
  for (const re of PATTERNS) out = out.replace(re, "[redacted]");
  return out.replace(KEYED, "$1$2[redacted]");
}

/** One line, redacted, then cut to `max` characters. */
export function brief(text, max) {
  return redact(String(text ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
}

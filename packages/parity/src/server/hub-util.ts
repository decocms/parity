import { statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

/** The hub's own auth cookie: never forwarded to a proxied site. */
export const HUB_COOKIE = "parity_hub";

const MAX_BODY = 256 * 1024;

export function send(
  res: ServerResponse,
  status: number,
  body: string,
  type = "application/json",
  extra: Record<string, string> = {},
) {
  res.writeHead(status, {
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...extra,
  });
  res.end(body);
}

export const sendJson = (
  res: ServerResponse,
  status: number,
  value: unknown,
  extra?: Record<string, string>,
) => send(res, status, JSON.stringify(value), "application/json", extra);

export async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `host[:port]` of a URL, or null when it is not one. */
export function hostOf(u?: string | null): string | null {
  try {
    return u ? new URL(u).host : null;
  } catch {
    return null;
  }
}

/** `mtime:size` of each file, `-` when absent: the cheap "did anything change" for a migration's own files. */
export function fileSignature(dir: string, files: string[]): string {
  return files
    .map((f) => {
      try {
        const st = statSync(join(dir, f));
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

/**
 * Recompute only when `signature()` moved or `ttlMs` passed. The home list asked every migration for
 * its whole overview on every call, and the overview parses the run reports (tens of MB on a long
 * migration) and the full event log: a stopped migration paid that on every poll for nothing. The TTL
 * is what keeps a new run report (which touches none of the signed files) from staying unseen.
 */
export function memoizeBySignature<T>(signature: () => string, compute: () => T, ttlMs: number, now: () => number = Date.now): () => T {
  let memo: { sig: string; at: number; value: T } | null = null;
  return () => {
    const sig = signature();
    const t = now();
    if (memo && memo.sig === sig && t - memo.at < ttlMs) return memo.value;
    memo = { sig, at: t, value: compute() };
    return memo.value;
  };
}

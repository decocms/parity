import type { IncomingMessage, ServerResponse } from "node:http";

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

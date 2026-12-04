/**
 * Outbound notifications: `.parity/notify.json`, off unless it says `enabled: true`.
 *
 *   { "enabled": true,
 *     "sinks": [{ "url": "https://hooks.example.com/…", "events": ["halt-start"] }] }
 *
 * Fired from the two places every event is written (`emitEvent` and the halt
 * writer in halts.ts), so no emitter can be missed. Only `NOTIFY_EVENTS` go out:
 * the moments an owner would act on, not the hundreds of bookkeeping events a round.
 *
 * Two rules from ARTEX `notify/filter.go`:
 * - A broken `events` filter means "send everything", never silence. A channel
 *   that looks configured but sends nothing is the worst failure: the owner stops
 *   watching the board because the phone will ring, and it never does.
 * - The emit path never blocks and never throws. Delivery runs in a detached child
 *   process: an in-process fetch would be killed by the `process.exit` every CLI
 *   command ends with, and awaiting it would stall the command on a slow webhook.
 */
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const NOTIFY_EVENTS = new Set(["halt-start", "question-parked", "round-summary"]);

interface Sink {
  url: string;
  events: string[] | null; // null = every NOTIFY_EVENTS type
}

/** Sinks from notify.json; [] when the file is missing, off, or unreadable. */
export function loadSinks(dir: string): Sink[] {
  let cfg: unknown;
  try {
    cfg = JSON.parse(readFileSync(join(dir, "notify.json"), "utf8"));
  } catch {
    return [];
  }
  const c = cfg as { enabled?: unknown; sinks?: unknown };
  if (c?.enabled !== true || !Array.isArray(c.sinks)) return [];
  return c.sinks.flatMap((s: { url?: unknown; events?: unknown }) => {
    if (typeof s?.url !== "string") return [];
    const ev = s.events;
    // Valid filter = a non-empty array of strings. Anything else falls open.
    const ok = Array.isArray(ev) && ev.length > 0 && ev.every((x) => typeof x === "string");
    return [{ url: s.url, events: ok ? (ev as string[]) : null }];
  });
}

/** The URL for logs: origin only; the path and query are where webhook secrets live. */
export const maskUrl = (url: string) => {
  try {
    return `${new URL(url).origin}/***`;
  } catch {
    return "<invalid url>";
  }
};

/**
 * SSRF guard on the URL literal: https only, no loopback/private/link-local
 * literal, no localhost. The child repeats the check on the resolved addresses.
 */
export function refuseUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "invalid url";
  }
  if (u.protocol !== "https:") return "not https";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local"))
    return "local host";
  if (isPrivateAddress(host)) return "private address";
  return null;
}

/** Loopback, private, link-local, CGNAT, unspecified — v4, v6 and v4-mapped v6. Self-contained (sent to the child). */
export function isPrivateAddress(addr: string): boolean {
  let a = addr.toLowerCase().replace(/^::ffff:/, "");
  // WHATWG URL rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1]: read the hex form back as v4.
  const hex = a.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex && addr.toLowerCase().startsWith("::ffff:")) {
    const [h, l] = [Number.parseInt(hex[1] ?? "", 16), Number.parseInt(hex[2] ?? "", 16)];
    a = `${h >> 8}.${h & 255}.${l >> 8}.${l & 255}`;
  }
  const v4 = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [p, q] = [Number(v4[1]), Number(v4[2])];
    return (
      p === 0 ||
      p === 10 ||
      p === 127 ||
      (p === 100 && q >= 64 && q <= 127) ||
      (p === 169 && q === 254) ||
      (p === 172 && q >= 16 && q <= 31) ||
      (p === 192 && q === 168)
    );
  }
  if (!a.includes(":")) return false;
  return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
}

/**
 * Runs in the detached child, from its source text: no imports from this module,
 * everything it needs comes in `job`. Resolves the host and refuses a private
 * address before posting (a public name can point at 10.x).
 * ponytail: resolve-then-fetch leaves a DNS-rebinding window; pin the address
 * with a custom agent if a sink ever lives on an untrusted domain.
 */
async function deliver(
  job: { url: string; masked: string; log: string; body: string },
  isPrivate: (a: string) => boolean,
) {
  const { appendFileSync } = await import("node:fs");
  const { lookup } = await import("node:dns/promises");
  const note = (msg: string) => {
    try {
      appendFileSync(job.log, `${new Date().toISOString()} ${job.masked} ${msg}\n`);
    } catch {}
  };
  try {
    const host = new URL(job.url).hostname.replace(/^\[|\]$/g, "");
    const addrs = await lookup(host, { all: true });
    if (addrs.some((x) => isPrivate(x.address)))
      return note("refused: resolves to a private address");
    const res = await fetch(job.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: job.body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    note(`sent ${res.status}`);
  } catch (e) {
    note(`failed: ${(e as Error).name}`);
  }
}

/** Exported for the test: run `deliver` in-process. */
export const deliverForTest = (job: Parameters<typeof deliver>[0]) =>
  deliver(job, isPrivateAddress);

/** Called after every event write. Never throws, never waits. */
export function notifyEvent(dir: string, type: string, data: Record<string, unknown>): void {
  try {
    if (!NOTIFY_EVENTS.has(type)) return;
    const log = join(dir, "notify.log");
    for (const sink of loadSinks(dir)) {
      if (sink.events && !sink.events.includes(type)) continue;
      const masked = maskUrl(sink.url);
      const refused = refuseUrl(sink.url);
      if (refused) {
        appendFileSync(log, `${new Date().toISOString()} ${masked} refused: ${refused}\n`);
        continue;
      }
      const job = {
        url: sink.url,
        masked,
        log,
        body: JSON.stringify({
          text: `parity: ${type}${data.reason ? ` (${data.reason})` : ""}${data.id ? ` ${data.id}` : ""}`,
          event: { type, ...data },
        }),
      };
      spawn(process.execPath, ["-e", `(${deliver})(${JSON.stringify(job)}, ${isPrivateAddress})`], {
        detached: true,
        stdio: "ignore",
      }).unref();
    }
  } catch {
    /* a notification must never break the command that emitted the event */
  }
}

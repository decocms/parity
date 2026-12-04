#!/usr/bin/env bun
/**
 * The cockpit write + events daemon.
 *
 * The read API (board/page/bench/context) is served by `parity cockpit` and is
 * derived from disk by parity's own plan.ts. This daemon adds the two things
 * that layer is missing: a WRITE path for annotations, and a live EVENT stream.
 *
 *   POST /api/notes    {page, side, selector, text}  → append .parity/notes.jsonl
 *                                                     + emit a `note` event
 *   GET  /api/notes?page=<p>                          → notes (optionally by page)
 *   POST /api/events   {type, ...}                    → append .parity/events.jsonl
 *   GET  /api/events                                  → backfill (all events)
 *   GET  /events[?since=<seq>]                        → SSE: replay past the cursor, then tail
 *
 * Events are the single source of truth: everything appends to events.jsonl and
 * a poller tails the file, so any producer — this daemon, `parity`, a hook —
 * shows up live without extra wiring.
 *
 *   PARITY_DIR=<...>/.parity PORT=7788 bun server/daemon.ts
 */
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { streamEvents } from "../../parity/src/server/event-stream.ts";
import { parseEvents } from "../../parity/src/timeline/compute.ts";

const DIR = resolve(process.env.PARITY_DIR ?? ".parity");
const PORT = Number(process.env.PORT ?? 7788);
const EVENTS = join(DIR, "events.jsonl");
const NOTES = join(DIR, "notes.jsonl");

mkdirSync(DIR, { recursive: true });

const readLines = (file: string): unknown[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

const append = (file: string, obj: unknown) => appendFileSync(file, `${JSON.stringify(obj)}\n`);

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((res) => {
    let b = "";
    req.on("data", (d) => {
      b += d;
    });
    req.on("end", () => res(b));
  });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://placeholder");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
    return res.end();
  }

  // Live event stream.
  if (path === "/events" && req.method === "GET") {
    // Replays from Last-Event-ID / ?since, then tails — the same stream `parity hub` serves.
    return streamEvents(req, res, EVENTS, { "access-control-allow-origin": "*" });
  }

  // Can this URL be embedded in an iframe from our origin? Decides embed (best
  // fidelity, navigable) vs proxy (header-stripping fallback for sites that
  // refuse framing). Reads X-Frame-Options + CSP frame-ancestors.
  if (path === "/api/embeddable" && req.method === "GET") {
    const target = url.searchParams.get("url");
    if (!target) return json(res, 400, { error: "missing url" });
    try {
      const r = await fetch(target, { method: "GET", redirect: "follow" });
      const xfo = (r.headers.get("x-frame-options") || "").toLowerCase();
      const csp = r.headers.get("content-security-policy") || "";
      let embed = !(xfo.includes("deny") || xfo.includes("sameorigin"));
      const fa = csp.match(/frame-ancestors ([^;]*)/i);
      if (fa) embed = /\*|localhost|127\.0\.0\.1/.test(fa[1].toLowerCase());
      return json(res, 200, { embed });
    } catch {
      return json(res, 200, { embed: true }); // can't tell → try embed
    }
  }

  // Backfill, numbered like the stream so the client can resume it with ?since=<last seq>.
  if (path === "/api/events" && req.method === "GET") return json(res, 200, parseEvents(existsSync(EVENTS) ? readFileSync(EVENTS, "utf8") : "").events);

  // Emit an event (used by hooks / `parity event` / this daemon).
  if (path === "/api/events" && req.method === "POST") {
    try {
      const ev = JSON.parse(await readBody(req));
      append(EVENTS, { ts: new Date().toISOString(), ...ev });
      return json(res, 200, { ok: true });
    } catch {
      return json(res, 400, { error: "bad json" });
    }
  }

  // Notes: persisted, and mirrored as an event so they show in the live feed.
  if (path === "/api/notes" && req.method === "POST") {
    try {
      const { page, side, selector, text } = JSON.parse(await readBody(req));
      if (!text) return json(res, 400, { error: "missing text" });
      const note = { ts: new Date().toISOString(), page, side, selector, text };
      append(NOTES, note);
      append(EVENTS, { ts: note.ts, type: "note", page, side, selector, text });
      return json(res, 200, note);
    } catch {
      return json(res, 400, { error: "bad json" });
    }
  }

  if (path === "/api/notes" && req.method === "GET") {
    const page = url.searchParams.get("page");
    const all = readLines(NOTES) as { page?: string }[];
    return json(res, 200, page ? all.filter((n) => n.page === page) : all);
  }

  json(res, 404, { error: `no route ${path}` });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`  cockpit daemon → http://127.0.0.1:${PORT}`);
  console.log(`  dir    ${DIR}`);
  console.log(`  events ${EVENTS}`);
  console.log(`  notes  ${NOTES}`);
});

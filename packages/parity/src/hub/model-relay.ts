/**
 * The model API's relay (#967 e): the one way an agent in a container reaches the model, without the credential.
 *
 * The agent reads pages nobody vetted, and whatever it reads can drive its shell. So the shell must hold nothing
 * worth stealing. On the machine, Claude Code's env scrub hides the credential from that shell. In a container
 * the scrub cannot run: on Linux it needs bubblewrap and a user namespace, and the container's wall gives neither.
 * So the credential stays here, in the hub. The container gets `ANTHROPIC_BASE_URL`, which points here, and a random
 * token that works only for its own task. This relay checks the token, drops every credential the client sent,
 * and forwards to the model API host the hub chose, with the real key.
 *
 * What a stolen token is worth: model calls, from inside that one task's network, until its task ends, on the
 * models its task's agent may use and within what its task may spend (`GrantLimits`). The scrub is off in a
 * container, so the token is in every process the agent starts (its shell, an install script, a gate): the
 * dispatch's own `maxBudgetUsd` is kept by a process that shell sits next to. The relay is the second wall: it
 * meters each answer's `usage` itself and ends the grant past its own ceiling, set above the dispatch's.
 *
 * Claude Code sends two inference routes to a gateway (code.claude.com/docs/en/llm-gateway-protocol):
 * `POST /v1/messages` and `POST /v1/messages/count_tokens`, plus a `HEAD /api/hello` that only warms the
 * connection, which is answered here. Any other method or path is a 404 that never leaves this machine.
 *
 * Only an API key goes upstream. A subscription login works through a gateway only when the client holds the login
 * and the gateway passes its `Authorization` and its OAuth `anthropic-beta` value on: the login would then be in the
 * container. A relay that adds those headers itself would be posing as Claude Code's own login.
 *
 * It never logs, and nothing it answers names the key: an upstream error's body is read with the key taken out.
 * What a grant spent and refused is the caller's to record (`spent`).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { DEFAULT_PRICES, type ModelPrice, priceFor } from "../llm/prices.ts";

export const ANTHROPIC_API = "https://api.anthropic.com";
/** The longest a token lives, whatever its task asks for: one that leaked must still end. */
export const MAX_GRANT_MS = 12 * 3600_000;

/** Claude Code's inference routes. */
const ROUTES = new Set(["POST /v1/messages", "POST /v1/messages/count_tokens"]);
/**
 * What goes upstream of what the client sent. A list of what passes, not of what is dropped: a credential header
 * nobody thought of (`x-api-key`, `authorization`, `proxy-authorization`, a cookie) does not pass by default.
 * `anthropic-beta` is passed verbatim, as the gateway protocol asks: its set changes with each Claude Code release.
 */
const REQUEST_HEADERS =
  /^(content-type|accept|user-agent|anthropic-(version|beta)|x-claude-code-[\w-]+|x-stainless-[\w-]+|x-app)$/;
/** What comes back of what the API answered. Not `anthropic-organization-id`: that names the key's account. */
const RESPONSE_HEADERS =
  /^(content-type|request-id|retry-after|x-should-retry|anthropic-ratelimit-[\w-]+|cache-control)$/;
/** What of an upstream error is passed on. It is read up to this and the key's length, the key taken out, then cut. */
const MAX_ERROR = 64 << 10;
/**
 * A request is read whole, to see its model: a full context with images is some MB. Past this it is refused, and so
 * is a body that grows past it when the relay writes it again (`1e20` is 4 bytes in and 21 out). 32 MB is what the
 * Messages API takes on every platform but Anthropic's own (128 MB there, platform.claude.com/docs/en/api/overview),
 * so Claude Code's requests fit in it, and the hub's stall on a hostile parse is half that of 64 MB.
 */
const MAX_REQUEST = 32 << 20;
/**
 * The most JSON values (counted as `{`, `[` and `,` outside strings) a request may hold before it is parsed. Parsing
 * stops the hub's one thread, and its cost is in the values, not the bytes: 32 MB of `{},` took 3 s and 1 GB here,
 * the same 32 MB of text 0.1 s. A request of Claude Code's is mostly strings (text, base64 images) and holds some
 * tens of thousands; at this cap a parse takes about 0.15 s, the count before it under 0.1 s.
 */
const MAX_VALUES = 1_000_000;
/**
 * The most request bytes one grant may have held in the hub at once. The hub runs every migration's loops and the
 * cockpit, and the container's memory limit is not the hub's: without this, a shell holding the token could open
 * its 16 slots with an upload of `MAX_REQUEST` each. A few calls with a full context stay far under it.
 */
const MAX_BUFFERED = 128 << 20;
/** Whether `raw` holds more JSON values than `MAX_VALUES`, read byte by byte without building any of them. */
function tooManyValues(raw: Buffer): boolean {
  let n = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    // A UTF-8 byte past ASCII is never one of these, so the bytes can be read without decoding them.
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if ((c === 0x2c || c === 0x5b || c === 0x7b) && ++n > MAX_VALUES) return true;
  }
  return false;
}
/** What a model id looks like. Anything else is refused before it is forwarded, metered or written to the spend. */
const MODEL_ID = /^claude-[a-z0-9.-]{1,80}$/;
/**
 * The most output one call may ask for. Claude Code asks for less (its own cap, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`);
 * a client that asks for more is clamped, not refused: the call still works, it just cannot be one huge bill.
 */
export const MAX_OUTPUT_TOKENS = 64_000;
/**
 * How many calls of one grant may be open at once. A call is charged when it ends, so without this a stolen token
 * could open hundreds before the first was counted; with it a grant overshoots its ceiling by these at most. An
 * agent, its runners and the background Haiku stay well under it; one more is told to come back, not refused.
 * The slot is taken before the body is read, and `count_tokens` takes one too: each holds its body in the hub.
 */
export const MAX_OPEN_CALLS = 16;
/** A JSON answer is kept, beside what is passed on, up to this to read its `usage`; a bigger one is charged its bound. */
const MAX_METERED = 8 << 20;

/**
 * What a grant may do: the models its task's agent may call and what it may spend. `models` holds the agent
 * definition's `model:` values, a family alias (`sonnet`, which Claude Code resolves to an id of that family) or an
 * id (`claude-sonnet-5-5`, any date of it).
 */
export interface GrantLimits {
  models: string[];
  /** USD by the relay's own meter. Past it every call of the grant is refused. */
  maxUsd: number;
}

/** What a grant spent, by the relay's meter. */
export interface RelaySpend {
  /** Calls metered. */
  calls: number;
  usd: number;
  /** Tokens by the model that answered. */
  models: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;
  /** Calls charged at their bound, their usage unread (a stream cut or not parsed): `usd` is then over, never under. */
  bounded: number;
  /** Models answered with no price in the table, charged at the dearest one's. */
  unpriced: string[];
  /** Models the grant refused. */
  refused: string[];
  /** The grant reached `maxUsd` and refused what came after. */
  spentOut: boolean;
}

export interface Relay {
  /** What a container sets `ANTHROPIC_BASE_URL` to. */
  url: string;
  /** A token for one task, valid until `revoke` or `ttlMs` (capped at `MAX_GRANT_MS`), whichever comes first. */
  issue(
    ttlMs: number,
    limits: GrantLimits,
  ): { token: string; revoke: () => void; spent: () => RelaySpend };
  close(): Promise<void>;
}

export interface RelayOptions {
  /** The one address it listens on: the gateway of the task's Docker network, never 0.0.0.0. */
  host: string;
  port?: number;
  /** Who may connect at all, by the remote address: the task's subnet. Anything else is cut before a byte is read. */
  allow: (address: string) => boolean;
  apiKey: string;
  /** The model API, fixed by the hub. A request never names its host. */
  upstream?: string;
  /** USD per million tokens, by model id (`prices.ts`). */
  prices?: Record<string, ModelPrice>;
}

interface Grant {
  hash: Buffer;
  until: number;
  limits: GrantLimits;
  spend: RelaySpend;
  /** Requests open, `count_tokens` too, from before their body is read until their answer is charged. */
  open: number;
  /** Bytes of request bodies the open requests hold. */
  buffered: number;
}

/** What `usage` of an answer says. `message_delta`'s counts are the running totals, so a later one replaces. */
interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

const FAMILY = /^(haiku|sonnet|opus|fable)$/;
/** Whether `model` is one `allowed` names: by its family for an alias, else by its id with any date. */
export function modelAllowed(model: string, allowed: string[]): boolean {
  const id = model.replace(/-\d{8}$/, "");
  return allowed.some((a) =>
    FAMILY.test(a) ? model.startsWith(`claude-${a}-`) : id === a.replace(/-\d{8}$/, ""),
  );
}

/** Each rate at its highest in the table: what a model with no price, or a call past its table's rates, is charged. */
function dearest(
  prices: Record<string, ModelPrice>,
): Required<Omit<ModelPrice, "longPromptAbove">> {
  const all = Object.values(prices);
  const top = (k: keyof ModelPrice) => Math.max(0, ...all.map((p) => p[k] ?? 0));
  return {
    input: top("input"),
    output: top("output"),
    cacheRead: top("cacheRead"),
    cacheCreation: top("cacheCreation"),
    cacheCreation1h: top("cacheCreation1h"),
  };
}

/**
 * One answer's price, over and never under: a cache write with no split is all 1-hour, a model with no price (or
 * a prompt past its table's rates) is the dearest's. Unknown is never zero.
 */
export function usageCost(
  model: string,
  u: Usage,
  prices: Record<string, ModelPrice> = DEFAULT_PRICES,
): { usd: number; priced: boolean } {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const input = n(u.input_tokens);
  const read = n(u.cache_read_input_tokens);
  const write = n(u.cache_creation_input_tokens);
  const five = Math.min(write, n(u.cache_creation?.ephemeral_5m_input_tokens));
  const top = dearest(prices);
  const own = priceFor(prices, model);
  const priced = !!own && !(own.longPromptAbove && input + read + write > own.longPromptAbove);
  const p = { ...top, ...(priced ? own : {}) };
  const usd =
    input * p.input +
    n(u.output_tokens) * p.output +
    read * (p.cacheRead ?? top.cacheRead) +
    five * (p.cacheCreation ?? top.cacheCreation) +
    (write - five) * (p.cacheCreation1h ?? top.cacheCreation1h);
  return { usd: usd / 1e6, priced };
}

/**
 * Reads `usage` out of an answer as it passes, and never holds it up: `push` is given each chunk after it went
 * on. A stream's is `message_start`'s, updated by each `message_delta`; a JSON answer's is its `usage`. Anything
 * it cannot read leaves `usage` null, and the call is then charged its bound. A stream cut before its
 * `message_delta` is charged all of `cap` out: the output is counted there only, and a client that hangs up just
 * before it would otherwise have read the whole answer for the price of none of it.
 */
function usageReader(stream: boolean, cap: number) {
  const decoder = new StringDecoder("utf8");
  let line = "";
  let usage: Usage | null = null;
  let model: string | undefined;
  let broken = false;
  let closed = false;
  const json: Buffer[] = [];
  let size = 0;
  const event = (text: string) => {
    if (!text.startsWith("data:")) return;
    if (!text.includes('"message_start"') && !text.includes('"message_delta"')) return;
    const e = JSON.parse(text.slice(5));
    if (e?.type === "message_start") {
      usage = { ...(e.message?.usage ?? {}) };
      if (typeof e.message?.model === "string") model = e.message.model;
    } else if (e?.type === "message_delta" && usage && e.usage) {
      closed = true;
      for (const [k, v] of Object.entries(e.usage))
        if (typeof v === "number" || (v && typeof v === "object"))
          (usage as Record<string, unknown>)[k] = v;
    }
  };
  return {
    push(chunk: Buffer) {
      if (broken) return;
      try {
        if (!stream) {
          size += chunk.length;
          if (size > MAX_METERED) broken = true;
          else json.push(chunk);
          return;
        }
        line += decoder.write(chunk);
        let at = line.indexOf("\n");
        while (at >= 0) {
          event(line.slice(0, at).replace(/\r$/, ""));
          line = line.slice(at + 1);
          at = line.indexOf("\n");
        }
        // A line this long is no event of the API's: the rest is not read, and the call is charged its bound.
        if (line.length > MAX_METERED) broken = true;
      } catch {
        broken = true;
      }
    },
    end(): { usage: Usage; model?: string } | null {
      if (broken) return null;
      try {
        if (!stream) {
          const j = JSON.parse(Buffer.concat(json).toString("utf8"));
          if (j?.usage && typeof j.usage === "object") {
            usage = j.usage;
            if (typeof j.model === "string") model = j.model;
          }
        }
      } catch {
        return null;
      }
      if (!usage) return null;
      const u: Usage = usage;
      return {
        usage: stream && !closed ? { ...u, output_tokens: cap } : u,
        ...(model ? { model } : {}),
      };
    },
  };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export async function startRelay(o: RelayOptions): Promise<Relay> {
  // The host may be a gateway of its own, under a path: the route goes after it, not in its place.
  const upstream = (o.upstream ?? ANTHROPIC_API).replace(/\/+$/, "");
  new URL(upstream);
  const prices = o.prices ?? DEFAULT_PRICES;
  const grants = new Set<Grant>();
  // `x-should-retry: false`: a refusal is no outage, and Claude Code retries what it may.
  const err = (res: ServerResponse, status: number, message: string, retry = false) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, {
      "content-type": "application/json",
      connection: "close",
      "x-should-retry": String(retry),
    });
    res.end(JSON.stringify({ type: "error", error: { type: "relay_error", message } }));
  };
  /** Every live grant is compared, each in constant time, and no early exit says which one nearly matched. */
  const granted = (req: IncomingMessage): Grant | null => {
    const auth = req.headers.authorization;
    const given = /^Bearer (.+)$/.exec(String(auth ?? ""))?.[1] ?? req.headers["x-api-key"];
    if (typeof given !== "string" || !given) return null;
    const h = digest(given);
    const now = Date.now();
    let found: Grant | null = null;
    for (const g of grants)
      found = (timingSafeEqual(g.hash, h) && g.until > now ? g : null) ?? found;
    return found;
  };
  const scrub = (text: string) => text.split(o.apiKey).join("[redacted]");

  /** Adds one answer to its grant. `bound` is what it is charged when its usage could not be read. */
  const charge = (
    g: Grant,
    read: { usage: Usage; model?: string } | null,
    asked: string,
    bound: Usage,
  ) => {
    const model = read?.model ?? asked;
    const usage = read?.usage ?? bound;
    const cost = usageCost(model, usage, prices);
    const s = g.spend;
    s.calls++;
    s.usd += cost.usd;
    if (!read) s.bounded++;
    if (!cost.priced && !s.unpriced.includes(model)) s.unpriced.push(model);
    s.models[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const t = s.models[model];
    t.input += usage.input_tokens ?? 0;
    t.output += usage.output_tokens ?? 0;
    t.cacheRead += usage.cache_read_input_tokens ?? 0;
    t.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  };

  /**
   * The request's model against the grant, its `max_tokens` clamped. The body to send, or why it is refused.
   * `count_tokens` costs nothing and is passed as it came.
   */
  const admit = (g: Grant, path: string, raw: Buffer) => {
    if (!path.startsWith("/v1/messages?") && path !== "/v1/messages") return { body: raw };
    if (tooManyValues(raw))
      return {
        status: 413,
        refused: `a request of more than ${MAX_VALUES} JSON values is not parsed, so it is not passed on`,
      };
    let req: Record<string, unknown>;
    try {
      req = JSON.parse(raw.toString("utf8"));
    } catch {
      return { refused: "the request is not JSON, so its model cannot be read" };
    }
    const model = typeof req?.model === "string" ? req.model : "";
    // An alias passes any `claude-haiku-…`: the shape bounds the name a call the client left unread is keyed by.
    if (!MODEL_ID.test(model) || !modelAllowed(model, g.limits.models)) {
      const name = model.slice(0, 100) || "(none)";
      if (!g.spend.refused.includes(name) && g.spend.refused.length < 20)
        g.spend.refused.push(name);
      return {
        refused: `the hub's model relay does not pass model ${name} on: this task may call ${g.limits.models.join(", ") || "no model"}`,
      };
    }
    if (g.spend.usd >= g.limits.maxUsd) {
      g.spend.spentOut = true;
      return {
        refused: `the hub's model relay ended this task's grant: it metered $${g.spend.usd.toFixed(2)} of model spend, over the $${g.limits.maxUsd.toFixed(2)} this task may reach`,
      };
    }
    // A `max_tokens` the API might read as a number but the meter cannot (`"999999"`) would go past the cap.
    if (req.max_tokens !== undefined && typeof req.max_tokens !== "number")
      return { refused: "max_tokens is not a number, so the relay cannot bound the call" };
    const asked = typeof req.max_tokens === "number" ? req.max_tokens : 0;
    const cap = Math.min(asked || MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
    if (asked > cap) {
      req.max_tokens = cap;
      // The API refuses a thinking budget that is not under `max_tokens`.
      const t = req.thinking as { budget_tokens?: unknown } | undefined;
      if (typeof t?.budget_tokens === "number" && t.budget_tokens >= cap) t.budget_tokens = cap - 1;
    }
    // Always the parsed request, never the raw bytes: with a repeated key `JSON.parse` keeps the last, and the API
    // might read another one. What goes upstream is what was checked.
    const body = Buffer.from(JSON.stringify(req));
    if (body.length > MAX_REQUEST)
      return {
        status: 413,
        refused: `the request is over ${MAX_REQUEST >> 20} MB as the relay writes it, so it is not passed on`,
      };
    // The bound of an answer whose usage is not read: every byte of the request a token, all of `max_tokens` out.
    const bound: Usage = { input_tokens: body.length, output_tokens: cap };
    return { body, model, bound };
  };

  /** The body, or the status it is refused with: one too big, or one past what its grant may hold at once. */
  async function readBody(g: Grant, req: IncomingMessage, held: { bytes: number }) {
    const parts: Buffer[] = [];
    for await (const c of req) {
      const n = (c as Buffer).length;
      if (held.bytes + n > MAX_REQUEST) return 413;
      if (g.buffered + n > MAX_BUFFERED) return 429;
      held.bytes += n;
      g.buffered += n;
      parts.push(c as Buffer);
    }
    return Buffer.concat(parts);
  }

  /**
   * The body to send, admitted, held in `held` in place of the raw one: the copy written again may be bigger, and it is
   * the one held until the API answers. The raw buffer is not referenced past here, so it can go before the send.
   */
  async function readAndAdmit(
    g: Grant,
    req: IncomingMessage,
    path: string,
    held: { bytes: number },
  ) {
    const raw = await readBody(g, req, held);
    if (typeof raw === "number") return raw;
    const a = admit(g, path, raw);
    if ("refused" in a) return a;
    g.buffered += a.body.length - held.bytes;
    held.bytes = a.body.length;
    return g.buffered > MAX_BUFFERED ? 429 : a;
  }

  async function forward(g: Grant, req: IncomingMessage, res: ServerResponse, path: string) {
    // Before a byte of the body is read: a slow upload holds its slot, so a grant holds 16 bodies at most.
    if (g.open >= MAX_OPEN_CALLS)
      return err(res, 429, `this task has ${MAX_OPEN_CALLS} model calls open; try again`, true);
    g.open++;
    const held = { bytes: 0 };
    try {
      const a = await readAndAdmit(g, req, path, held);
      if (a === 413)
        return err(res, 413, `a request over ${MAX_REQUEST >> 20} MB is not passed on`);
      if (a === 429)
        return err(
          res,
          429,
          `this task's open requests hold ${MAX_BUFFERED >> 20} MB; try again`,
          true,
        );
      if ("refused" in a) return err(res, a.status ?? 403, a.refused as string);
      await send(g, a, req, res, path);
    } finally {
      g.open--;
      g.buffered -= held.bytes;
    }
  }

  async function send(
    g: Grant,
    a: { body: Buffer; model?: string; bound?: Usage },
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (REQUEST_HEADERS.test(k) && v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    headers.set("x-api-key", o.apiKey);
    // The client's abort reaches the model: a stopped agent stops paying for its answer.
    const stop = new AbortController();
    res.once("close", () => res.writableFinished || stop.abort());
    let up: Response;
    try {
      up = await fetch(`${upstream}${path}`, {
        method: "POST",
        headers,
        body: a.body,
        redirect: "manual",
        signal: stop.signal,
      } as RequestInit);
    } catch {
      // The client left before the answer began: the API may still bill it, and an outage it does not.
      if (stop.signal.aborted && a.model && a.bound) charge(g, null, a.model, a.bound);
      // Not the error's text: it is the hub's, and says nothing the agent can act on.
      return err(res, 502, "the model API could not be reached from the hub");
    }
    if (up.status >= 300 && up.status < 400) {
      await up.body?.cancel();
      return err(
        res,
        502,
        "the model API answered with a redirect, which the relay does not follow",
      );
    }
    const out: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      if (RESPONSE_HEADERS.test(k)) out[k] = v;
    });
    if (!up.ok) {
      // Read up to what is passed on plus the key: a key across the cut is still whole, and taken out.
      const bytes = await readSome(up.body, MAX_ERROR + o.apiKey.length);
      res.writeHead(up.status, out);
      return void res.end(scrub(bytes.toString("utf8")).slice(0, MAX_ERROR));
    }
    res.writeHead(up.status, out);
    const meter = a.model
      ? usageReader(
          /text\/event-stream/.test(up.headers.get("content-type") ?? ""),
          a.bound?.output_tokens ?? MAX_OUTPUT_TOKENS,
        )
      : null;
    try {
      if (!up.body) return void res.end();
      // Streamed as it comes: an agent reads its answer while the model writes it. The meter reads each chunk
      // after it went on, and a chunk it cannot read is only a call charged at its bound.
      await pipeline(
        Readable.fromWeb(up.body as never),
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            yield chunk;
            meter?.push(chunk);
          }
        },
        res,
      ).catch(() => {
        stop.abort();
        res.destroy();
      });
    } finally {
      if (meter && a.model && a.bound) charge(g, meter.end(), a.model, a.bound);
    }
  }

  const server = createServer((req, res) => {
    // Appended, not resolved against a base: `//host/v1/messages` would otherwise read as a host and a path.
    const target = String(req.url ?? "");
    let url: URL | null = null;
    try {
      if (target.startsWith("/")) url = new URL(`http://relay${target}`);
    } catch {
      /* not a path: a 404 below */
    }
    const route = `${req.method} ${url?.pathname}`;
    const g = granted(req);
    if (!g) return err(res, 401, "this token is not valid for this relay");
    if (!url) return err(res, 404, "the relay passes on the model API only");
    if (route === "HEAD /api/hello") return void res.writeHead(200).end();
    if (!ROUTES.has(route)) return err(res, 404, "the relay passes on the model API only");
    void forward(g, req, res, `${url.pathname}${url.search}`).catch(() => err(res, 502, "relay"));
  });
  server.on("connection", (socket) => {
    const from = String(socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (!o.allow(from)) socket.destroy();
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(o.port ?? 0, o.host, () => {
      server.off("error", fail);
      done();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${o.host}:${port}`,
    issue(ttlMs, limits) {
      const token = randomBytes(32).toString("base64url");
      const g: Grant = {
        hash: digest(token),
        until: Date.now() + Math.min(ttlMs, MAX_GRANT_MS),
        limits,
        spend: {
          calls: 0,
          usd: 0,
          models: {},
          bounded: 0,
          unpriced: [],
          refused: [],
          spentOut: false,
        },
        open: 0,
        buffered: 0,
      };
      grants.add(g);
      return {
        token,
        revoke: () => void grants.delete(g),
        spent: () => structuredClone(g.spend),
      };
    },
    close: () =>
      new Promise<void>((done) => {
        grants.clear();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

/** At most `max` bytes of `body`, the rest cancelled. */
async function readSome(body: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const parts: Buffer[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
      size += value.length;
    }
  } catch {
    /* what was read is passed on */
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).subarray(0, max);
}

const v4 = (ip: string) => {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? p.reduce((a, n) => a * 256 + n, 0)
    : null;
};

/** Whether `ip` is in the IPv4 `cidr`. Anything that is not IPv4 is not. */
export function inSubnet(ip: string, cidr: string): boolean {
  const [base = "", bits = ""] = cidr.split("/");
  const a = v4(ip);
  const b = v4(base);
  const n = Number(bits);
  if (a == null || b == null || !/^\d+$/.test(bits) || n > 32) return false;
  const size = 2 ** (32 - n);
  return Math.floor(a / size) === Math.floor(b / size);
}

/** The `index`-th subnet of `size` bits inside `pool`, or null past its end. */
export function subnetAt(pool: string, size: number, index: number): string | null {
  const [base = "", bits = ""] = pool.split("/");
  const b = v4(base);
  const n = Number(bits);
  if (b == null || !/^\d+$/.test(bits) || size < n || size > 30) return null;
  if (index < 0 || index >= 2 ** (size - n)) return null;
  const at = Math.floor(b / 2 ** (32 - n)) * 2 ** (32 - n) + index * 2 ** (32 - size);
  return `${[24, 16, 8, 0].map((s) => Math.floor(at / 2 ** s) % 256).join(".")}/${size}`;
}

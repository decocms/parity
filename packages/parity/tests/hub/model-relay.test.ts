import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type GrantLimits,
  MAX_GRANT_MS,
  MAX_OPEN_CALLS,
  MAX_OUTPUT_TOKENS,
  type Relay,
  inSubnet,
  modelAllowed,
  startRelay,
  subnetAt,
  usageCost,
} from "../../src/hub/model-relay.ts";

const KEY = `sk-ant-api03-${"k".repeat(40)}`;
/** A fixer's grant: its model, its runner's, Claude Code's own. */
const LIMITS: GrantLimits = { models: ["sonnet", "haiku"], maxUsd: 12 };
const CALL = '{"model":"claude-sonnet-5-5","max_tokens":1000,"stream":false}';

interface Hit {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

/** The model API, played here: it writes down what reached it, and answers as `answer` says. */
async function upstream(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      answer(req, res);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return { server, hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const open: Array<Relay | Server> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const x of open.splice(0)) {
    if ("issue" in x) await x.close();
    else {
      x.closeAllConnections();
      await new Promise((done) => x.close(done));
    }
  }
});

async function rig(answer: (req: IncomingMessage, res: ServerResponse) => void = ok) {
  const up = await upstream(answer);
  const relay = await startRelay({
    host: "127.0.0.1",
    allow: (a) => inSubnet(a, "127.0.0.0/8"),
    apiKey: KEY,
    upstream: up.url,
  });
  open.push(up.server, relay);
  return { up, relay, ...relay.issue(60_000, LIMITS) };
}

function ok(_: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, {
    "content-type": "application/json",
    "request-id": "req_1",
    "anthropic-organization-id": "org-of-the-key",
  });
  res.end('{"type":"message"}');
}

const post = (url: string, token: string, init: RequestInit = {}) =>
  fetch(`${url}/v1/messages?beta=true`, {
    method: "POST",
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "a-beta,another-beta",
      ...(init.headers as Record<string, string>),
    },
    body: init.body ?? CALL,
  });

/** A model call whose one string is `text`, as bytes: they need not be UTF-8. */
const call = (text: Buffer) =>
  Buffer.concat([
    Buffer.from('{"model":"claude-sonnet-5-5","max_tokens":1000,"a":"'),
    text,
    Buffer.from('"}'),
  ]);

/** The meter charges a call once its answer has gone out: a beat after the client read its end. */
const settle = () => new Promise((done) => setTimeout(done, 20));

/** One request as its bytes, over a socket: the status line the relay answers. */
async function raw(url: string, method: string, target: string, token: string): Promise<number> {
  const { hostname, port } = new URL(url);
  const socket = connect(Number(port), hostname);
  await new Promise((done) => socket.once("connect", done));
  socket.write(
    `${method} ${target} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${CALL.length}\r\nconnection: close\r\n\r\n${CALL}`,
  );
  let head = "";
  for await (const c of socket) {
    head += c;
    if (head.includes("\r\n")) break;
  }
  socket.destroy();
  return Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
}

/** An answer as the API streams it: `message_start` with the input side, `message_delta` with the output so far. */
const sse = (usage: { input: number; output: number }, model = "claude-sonnet-5-5") => [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model, usage: { input_tokens: usage.input, output_tokens: 1 } } })}\n\n`,
  `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: usage.output } })}\n\n`,
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

describe("the model relay", () => {
  it("forwards a model call with its own key, and none of the credentials the client sent", async () => {
    const { up, relay, token } = await rig();
    const res = await post(relay.url, token, {
      headers: {
        "x-api-key": "sk-ant-api03-the-client-brought-its-own",
        cookie: "session=abc",
        "proxy-authorization": "Basic Zm9vOmJhcg==",
        "x-claude-code-session-id": "s-1",
      },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"type":"message"}');
    expect(up.hits).toHaveLength(1);
    const [hit] = up.hits as [Hit];
    expect(hit).toMatchObject({ method: "POST", url: "/v1/messages?beta=true" });
    expect(hit.body).toBe(CALL);
    expect(hit.headers["x-api-key"]).toBe(KEY);
    for (const h of ["authorization", "cookie", "proxy-authorization"])
      expect(hit.headers[h], h).toBeUndefined();
    expect(JSON.stringify(hit.headers)).not.toContain(token);
    // What the gateway protocol asks to pass on as it came.
    expect(hit.headers["anthropic-beta"]).toBe("a-beta,another-beta");
    expect(hit.headers["anthropic-version"]).toBe("2023-06-01");
    expect(hit.headers["x-claude-code-session-id"]).toBe("s-1");
    // The account behind the key is not the agent's to read.
    expect(res.headers.get("request-id")).toBe("req_1");
    expect(res.headers.get("anthropic-organization-id")).toBeNull();
  });

  it("takes the token in x-api-key too, as Claude Code sends it from ANTHROPIC_API_KEY", async () => {
    const { up, relay, token } = await rig();
    const res = await fetch(`${relay.url}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(up.hits.map((h) => [h.url, h.headers["x-api-key"]])).toEqual([
      ["/v1/messages/count_tokens", KEY],
    ]);
  });

  it("refuses a wrong, a revoked, an expired and another task's token, and nothing reaches the API", async () => {
    const { up, relay, revoke } = await rig();
    const other = await rig();
    const late = relay.issue(1, LIMITS);
    await new Promise((done) => setTimeout(done, 10));
    const tries: Array<[string, string]> = [
      ["wrong", "not-a-token"],
      ["empty", ""],
      ["another task's", other.token],
      ["expired", late.token],
    ];
    const valid = relay.issue(60_000, LIMITS);
    valid.revoke();
    tries.push(["revoked", valid.token]);
    expect(tries).toHaveLength(5);
    for (const [why, token] of tries) {
      const res = await post(relay.url, token);
      expect(res.status, why).toBe(401);
      expect(await res.text(), why).not.toContain(KEY);
    }
    revoke();
    expect((await post(relay.url, "x")).status).toBe(401);
    expect(up.hits).toEqual([]);
  });

  it("lives no longer than its cap, whatever its task asked for", async () => {
    const { up, relay } = await rig();
    const t0 = Date.now();
    const { token } = relay.issue(Number.POSITIVE_INFINITY, LIMITS);
    vi.spyOn(Date, "now").mockReturnValue(t0 + MAX_GRANT_MS + 1);
    expect((await post(relay.url, token)).status).toBe(401);
    expect(up.hits).toEqual([]);
  });

  it("answers a path or a method outside the model API with a 404 that never leaves the machine", async () => {
    const { up, relay, token } = await rig();
    const tries: Array<[string, string]> = [
      ["GET", "/v1/messages"],
      ["GET", "/v1/models"],
      ["POST", "/v1/files"],
      ["POST", "/v1/messages/batches"],
      ["POST", "/api/oauth/claude_cli/create_api_key"],
      ["DELETE", "/v1/messages"],
    ];
    expect(tries).toHaveLength(6);
    for (const [method, path] of tries) {
      const res = await fetch(`${relay.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // The warm-up probe is answered here.
    const hello = await fetch(`${relay.url}/api/hello`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(hello.status).toBe(200);
    expect(up.hits).toEqual([]);
  });

  it("normalises a raw request line itself: a dot segment, an encoded one or a host never reach another route", async () => {
    const { up, relay, token } = await rig();
    // As the client sent them: `fetch` would resolve the dot segments before they left, and test nothing here.
    const lines = [
      "/v1/messages/../files",
      "/v1/messages/%2e%2e/files",
      "/v1/messages%2F..%2Ffiles",
      "/v1/messages/../complete",
      "//example.com/v1/messages",
    ];
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(await raw(relay.url, "POST", line, token), line).toBe(404);
    expect(up.hits).toEqual([]);
  });

  it("passes an upstream error on without the key, even when the API names it", async () => {
    const { relay, token } = await rig((_, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `invalid x-api-key ${KEY}` } }));
    });
    const res = await post(relay.url, token);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toContain("invalid x-api-key");
    expect(text).not.toContain(KEY);
  });

  it("says the API cannot be reached without the hub's error, and does not follow a redirect", async () => {
    const elsewhere = await upstream(ok);
    open.push(elsewhere.server);
    const { up, relay, token } = await rig((_, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/v1/messages` });
      res.end();
    });
    const moved = await post(relay.url, token);
    expect(moved.status).toBe(502);
    expect(await moved.text()).toMatch(/redirect/);
    expect(up.hits).toHaveLength(1);
    expect(elsewhere.hits).toEqual([]);

    const dead = await startRelay({
      host: "127.0.0.1",
      allow: () => true,
      apiKey: KEY,
      upstream: "http://127.0.0.1:9",
    });
    open.push(dead);
    const res = await post(dead.url, dead.issue(60_000, LIMITS).token);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toMatch(new RegExp(`${KEY}|127\\.0\\.0\\.1:9`));
  });

  it("streams the answer as it comes, and a client's abort reaches the API", async () => {
    let closed: () => void = () => {};
    const gone = new Promise<void>((done) => {
      closed = done;
    });
    const { relay, token } = await rig((_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      // Never ends by itself: only the client's abort closes it.
      const tick = setInterval(() => res.write("event: ping\ndata: {}\n\n"), 20);
      res.once("close", () => {
        clearInterval(tick);
        closed();
      });
    });
    const stop = new AbortController();
    const res = await post(relay.url, token, {
      signal: stop.signal,
      body: CALL.replace("false", "true"),
    });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toContain("message_start");
    stop.abort();
    await expect(
      Promise.race([gone.then(() => "closed"), new Promise((d) => setTimeout(d, 5000, "open"))]),
    ).resolves.toBe("closed");
  });

  it("cuts a connection from outside its subnet before reading it", async () => {
    const up = await upstream(ok);
    const relay = await startRelay({
      host: "127.0.0.1",
      allow: (a) => inSubnet(a, "10.231.7.0/28"),
      apiKey: KEY,
      upstream: up.url,
    });
    open.push(up.server, relay);
    await expect(post(relay.url, relay.issue(60_000, LIMITS).token)).rejects.toThrow();
    expect(up.hits).toEqual([]);
  });
});

describe("what a grant may spend (#1025 review)", () => {
  // The test setup mocks the provider; these two are its own, as the dispatch reads them.
  let LIMIT_TEXT: RegExp;
  let DEAD_TEXT: RegExp;
  beforeAll(async () => {
    ({ LIMIT_TEXT, DEAD_TEXT } = await vi.importActual<
      typeof import("../../src/llm/providers/claude-agent-sdk.ts")
    >("../../src/llm/providers/claude-agent-sdk.ts"));
  });
  it("refuses a model the task's agent may not call, names it, and nothing reaches the API", async () => {
    const { up, relay, token, spent } = await rig();
    for (const model of ["claude-opus-5-5", "claude-fable-5-2", ""]) {
      const res = await post(relay.url, token, {
        body: JSON.stringify({ model, max_tokens: 10 }),
      });
      expect(res.status, model).toBe(403);
      expect(res.headers.get("x-should-retry")).toBe("false");
      const said = await res.text();
      expect(said).toContain(model || "(none)");
      // The dispatch must read it as a failure, never as the account's usage limit or a dead login.
      expect(said).not.toMatch(LIMIT_TEXT);
      expect(said).not.toMatch(DEAD_TEXT);
    }
    expect(up.hits).toEqual([]);
    expect(spent().refused).toEqual(["claude-opus-5-5", "claude-fable-5-2", "(none)"]);
    // What it may call passes: its own family, at any version and date.
    for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5-20261101"])
      expect((await post(relay.url, token, { body: JSON.stringify({ model }) })).status).toBe(200);
  });

  it("tells a family alias from an id", () => {
    expect(modelAllowed("claude-sonnet-5-6", ["sonnet"])).toBe(true);
    expect(modelAllowed("claude-sonnet-5-5-20261101", ["claude-sonnet-5-5"])).toBe(true);
    expect(modelAllowed("claude-sonnet-5-6", ["claude-sonnet-5-5"])).toBe(false);
    expect(modelAllowed("claude-opus-5-5", ["sonnet", "haiku"])).toBe(false);
    expect(modelAllowed("sonnet", ["sonnet"])).toBe(false);
    expect(modelAllowed("x-claude-sonnet-5", ["sonnet"])).toBe(false);
  });

  it("clamps max_tokens, and a thinking budget with it", async () => {
    const { up, relay, token } = await rig();
    const body = {
      model: "claude-sonnet-5-5",
      max_tokens: 10 ** 6,
      thinking: { budget_tokens: 10 ** 6 },
    };
    expect((await post(relay.url, token, { body: JSON.stringify(body) })).status).toBe(200);
    const sent = JSON.parse((up.hits[0] as Hit).body);
    expect(sent.max_tokens).toBe(MAX_OUTPUT_TOKENS);
    expect(sent.thinking.budget_tokens).toBeLessThan(MAX_OUTPUT_TOKENS);
    // Under the cap it goes as it was parsed: for a request with no repeated key, the bytes it came as.
    await post(relay.url, token);
    expect((up.hits[1] as Hit).body).toBe(CALL);
  });

  it("meters a JSON answer and a streamed one, and ends the grant once its budget is spent", async () => {
    let stream = false;
    const { up, relay, token, spent } = await rig((_, res) => {
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const e of sse({ input: 100_000, output: 100_000 })) res.write(e);
        return void res.end();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        }),
      );
    });
    // $2 a million in, $10 a million out (prices.ts).
    expect((await post(relay.url, token)).status).toBe(200);
    await settle();
    expect(spent()).toMatchObject({ calls: 1, bounded: 0 });
    expect(spent().usd).toBeCloseTo(2, 6);
    stream = true;
    const res = await post(relay.url, token, { body: CALL.replace("false", "true") });
    expect(await res.text()).toContain("message_stop");
    await settle();
    expect(spent().usd).toBeCloseTo(2 + 0.2 + 1, 6);
    expect(spent().models["claude-sonnet-5-5"]).toEqual({
      ...{ input: 1_100_000, output: 100_000, cacheRead: 0, cacheWrite: 0 },
    });
    // 12 is the grant's: past it, every call is refused before it leaves.
    stream = false;
    for (let i = 0; i < 5; i++) await (await post(relay.url, token)).text();
    await settle();
    expect(spent().usd).toBeGreaterThanOrEqual(LIMITS.maxUsd);
    const hits = up.hits.length;
    const over = await post(relay.url, token);
    expect(over.status).toBe(403);
    const said = await over.text();
    expect(said).toMatch(/ended this task's grant/);
    expect(said).not.toMatch(LIMIT_TEXT);
    expect(said).not.toMatch(DEAD_TEXT);
    expect(up.hits).toHaveLength(hits);
    expect(spent().spentOut).toBe(true);
  });

  it("passes a stream it cannot read through as it came, and charges it its bound", async () => {
    const chunks = ['event: message_start\ndata: {not json, "message_start"\n\n', "data: tail\n\n"];
    let next: () => void = () => {};
    const { relay, token, spent } = await rig((_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunks[0]);
      next = () => res.end(chunks[1]);
    });
    const body = CALL.replace("false", "true");
    const res = await post(relay.url, token, { body });
    const reader = res.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    // The first chunk arrives before the API sent the second: nothing waits on the meter.
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(chunks[0]);
    next();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read())
      rest += new TextDecoder().decode(r.value);
    expect(rest).toBe(chunks[1]);
    await settle();
    // Every byte of the request in, all of max_tokens out: never zero.
    expect(spent()).toMatchObject({ calls: 1, bounded: 1 });
    expect(spent().usd).toBeCloseTo((body.length * 2 + 1000 * 10) / 1e6, 9);
  });

  it("charges a stream cut before its message_delta all of max_tokens out", async () => {
    const { relay, token, spent } = await rig((_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        (sse({ input: 10, output: 5 })[0] as string) + (sse({ input: 0, output: 0 })[1] as string),
      );
    });
    await (await post(relay.url, token, { body: CALL.replace("false", "true") })).text();
    await settle();
    expect(spent().models["claude-sonnet-5-5"]).toMatchObject({ input: 10, output: 1000 });
  });

  it("holds how many calls a grant has open, as each is charged only when it ends", async () => {
    const held: ServerResponse[] = [];
    const { up, relay, token, spent } = await rig((_, res) => void held.push(res));
    const calls = Array.from({ length: MAX_OPEN_CALLS }, () => post(relay.url, token));
    await vi.waitFor(() => expect(held).toHaveLength(MAX_OPEN_CALLS));
    const over = await post(relay.url, token);
    expect(over.status).toBe(429);
    expect(over.headers.get("x-should-retry")).toBe("true");
    expect(up.hits).toHaveLength(MAX_OPEN_CALLS);
    // Another task's grant is not held by this one's.
    const other = post(relay.url, relay.issue(60_000, LIMITS).token);
    await vi.waitFor(() => expect(held).toHaveLength(MAX_OPEN_CALLS + 1));
    for (const res of held.splice(0)) ok({} as IncomingMessage, res);
    await Promise.all([...calls, other]);
    await settle();
    expect(spent().calls).toBe(MAX_OPEN_CALLS);
    const again = post(relay.url, token);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    ok({} as IncomingMessage, held[0] as ServerResponse);
    expect((await again).status).toBe(200);
  });

  it("charges a call its client left before the answer began, and not one the API never took", async () => {
    const { up, relay, token, spent } = await rig(() => {});
    const stop = new AbortController();
    const call = post(relay.url, token, { signal: stop.signal }).catch(() => null);
    await vi.waitFor(() => expect(up.hits).toHaveLength(1));
    stop.abort();
    await call;
    await vi.waitFor(() => expect(spent()).toMatchObject({ calls: 1, bounded: 1 }));
    expect(spent().usd).toBeGreaterThan(0);
    up.server.closeAllConnections();
    await new Promise((done) => up.server.close(done));
    expect((await post(relay.url, token)).status).toBe(502);
    expect(spent().calls).toBe(1);
  });

  it("forwards the request it checked: a repeated key goes as the one that was read", async () => {
    const { up, relay, token } = await rig();
    // `JSON.parse` keeps the last `model`: the API must not be handed the first one the grant never checked.
    const twice = '{"model":"claude-opus-5-5","model":"claude-sonnet-5-5","max_tokens":1000}';
    expect((await post(relay.url, token, { body: twice })).status).toBe(200);
    expect(up.hits).toHaveLength(1);
    expect((up.hits[0] as Hit).body).toBe('{"model":"claude-sonnet-5-5","max_tokens":1000}');
    // A `max_tokens` the meter cannot read as a number is not bounded by the cap, so it does not go.
    const text = '{"model":"claude-sonnet-5-5","max_tokens":"999999"}';
    expect((await post(relay.url, token, { body: text })).status).toBe(403);
    expect(up.hits).toHaveLength(1);
  });

  it("keeps nothing long in the spend from a model name, even for a call its client left", async () => {
    const { up, relay, token, spent } = await rig(() => {});
    // Any `claude-haiku-…` passes the haiku alias, so only the shape keeps the name short.
    const model = `claude-haiku-${"x".repeat(200)}`;
    const stop = new AbortController();
    const call = post(relay.url, token, {
      body: JSON.stringify({ model, max_tokens: 10 }),
      signal: stop.signal,
    });
    const res = await Promise.race([call, settle().then(() => null)]);
    stop.abort();
    await call.catch(() => null);
    await settle();
    expect(res?.status).toBe(403);
    expect(up.hits).toEqual([]);
    const s = spent();
    const names = [...Object.keys(s.models), ...s.unpriced, ...s.refused];
    expect(names).toHaveLength(1);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(100);
  });

  it("takes a request's slot before its body: a 17th upload is refused before a byte of it is read", async () => {
    const { up, relay, token } = await rig();
    const { hostname, port } = new URL(relay.url);
    const upload = async (target: string, body: string) => {
      const socket = connect(Number(port), hostname);
      await new Promise((done) => socket.once("connect", done));
      socket.write(
        `POST ${target} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-length: 1000000\r\n\r\n${body}`,
      );
      return socket;
    };
    // Bodies that never end; count_tokens holds a body in the hub too, so it takes a slot like a model call.
    const held = await Promise.all(
      Array.from({ length: MAX_OPEN_CALLS }, (_, i) =>
        upload(i % 2 ? "/v1/messages/count_tokens" : "/v1/messages", "{"),
      ),
    );
    expect(held).toHaveLength(MAX_OPEN_CALLS);
    await settle();
    // The 17th sends its head and not one byte of its body, and is still answered.
    const last = await upload("/v1/messages", "");
    let head = "";
    for await (const c of last) {
      head += c;
      if (head.includes("\r\n")) break;
    }
    last.destroy();
    expect(head).toMatch(/^HTTP\/1\.1 429/);
    for (const socket of held) socket.destroy();
    await settle();
    expect(up.hits).toEqual([]);
    // The slots come back when the uploads go.
    expect((await post(relay.url, token)).status).toBe(200);
  });

  it("caps the bytes a grant's open requests hold in the hub, and gives them back", async () => {
    const { up, relay, token } = await rig();
    const { hostname, port } = new URL(relay.url);
    // Five uploads of 30 MB that never end: the fifth goes past 128 MB.
    const chunk = Buffer.alloc(1 << 20, 0x20);
    const sockets = await Promise.all(
      [0, 1, 2, 3, 4].map(async () => {
        const socket = connect(Number(port), hostname);
        await new Promise((done) => socket.once("connect", done));
        socket.write(
          `POST /v1/messages HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-length: ${31 << 20}\r\n\r\n`,
        );
        let head = "";
        socket.on("data", (c) => {
          head += c;
        });
        const closed = new Promise((done) => socket.once("close", done));
        socket.on("error", () => {});
        return { socket, closed, head: () => head };
      }),
    );
    for (let i = 0; i < 30; i++)
      for (const { socket } of sockets)
        if (!socket.destroyed && !socket.write(chunk))
          await new Promise((done) => socket.once("drain", done).once("close", done));
    // Each refused one is cut or told to come back; at least one of the three was, and none reached the API.
    // The answer may come a beat after the last write, on a busy machine.
    const refused = () =>
      sockets.filter((s) => s.socket.destroyed || /^HTTP\/1\.1 429/.test(s.head()));
    await vi.waitFor(() => expect(refused().length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
    expect(up.hits).toEqual([]);
    for (const { socket } of sockets) socket.destroy();
    await Promise.all(sockets.map((s) => s.closed));
    await settle();
    expect((await post(relay.url, token)).status).toBe(200);
  });

  it("refuses a body that grows past 32 MB as the relay writes it, and one of too many values, before the API", async () => {
    const { up, relay, token } = await rig();
    // 11 MB of bytes that are not UTF-8 arrive, and each is written again as U+FFFD, 3 bytes: 33 MB would go out.
    const grows = call(Buffer.alloc(11 << 20, 0xff));
    expect(grows.length).toBeLessThan(32 << 20);
    const a = await post(relay.url, token, { body: grows });
    expect(a.status).toBe(413);
    expect(await a.text()).toMatch(/as the relay writes it/);
    // 4 million `1e20`, 20 MB: under the cap as it arrives, refused by its count of values before it is parsed.
    const many = Buffer.from(
      `{"model":"claude-sonnet-5-5","max_tokens":1000,"a":[${"1e20,".repeat(4e6)}1]}`,
    );
    const b = await post(relay.url, token, { body: many });
    expect(b.status).toBe(413);
    expect(await b.text()).toMatch(/JSON values/);
    expect(up.hits).toEqual([]);
  });

  it("passes a big request of Claude Code's shape: mostly text, commas and brackets in its strings", async () => {
    const { up, relay, token } = await rig();
    const messages = Array.from({ length: 20_000 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: [{ type: "text", text: `[{},{},{}], ${"x".repeat(1000)}` }],
    }));
    const body = Buffer.from(
      JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 1000, messages }),
    );
    expect(body.length).toBeGreaterThan(20 << 20);
    expect((await post(relay.url, token, { body })).status).toBe(200);
    expect(up.hits).toHaveLength(1);
    expect(up.hits[0]?.body.length).toBe(body.length);
  });

  it("holds against a grant's cap the body it sends, not the one that arrived, until the API answers", async () => {
    const held: ServerResponse[] = [];
    const { up, relay } = await rig((_, res) => void held.push(res));
    // An answer with no usage is charged its bound, every byte a token: 100 MB of those are far past $12.
    const { token } = relay.issue(60_000, { ...LIMITS, maxUsd: 1e6 });
    const text = (mb: number) => call(Buffer.alloc(mb << 20, 0x61));
    // 99 MB held upstream: three of 31 MB and one of 6.
    const calls = [31, 31, 31, 6].map((mb) => post(relay.url, token, { body: text(mb) }));
    await vi.waitFor(() => expect(held).toHaveLength(4), { timeout: 10_000 });
    // 10 MB arrive (109 MB held, under 128) and 30 MB would go out (129 MB): told to come back, never sent.
    const grows = call(Buffer.alloc(10 << 20, 0xff));
    const over = await post(relay.url, token, { body: grows });
    expect(over.status).toBe(429);
    expect(up.hits).toHaveLength(4);
    // Once the API answered, the grant holds nothing, and the same body goes out.
    for (const res of held.splice(0)) ok({} as IncomingMessage, res);
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const again = post(relay.url, token, { body: grows });
    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 10_000 });
    ok({} as IncomingMessage, held[0] as ServerResponse);
    expect((await again).status).toBe(200);
    // The bigger copy is the one that went: the fixture decodes by chunk, so the count is not exact.
    expect(Buffer.byteLength(up.hits[4]?.body ?? "")).toBeGreaterThan(30 << 20);
  });

  it("prices a model with no price at the dearest rate, never at zero", () => {
    const unknown = usageCost("claude-sonnet-9", { input_tokens: 1e6, output_tokens: 1e6 });
    expect(unknown.priced).toBe(false);
    expect(unknown.usd).toBe(8 + 40);
    const known = usageCost("claude-sonnet-5-5-20261101", { input_tokens: 1e6 });
    expect(known).toEqual({ usd: 2, priced: true });
    // A cache write with no split is all 1-hour, the higher rate.
    expect(usageCost("claude-sonnet-5-5", { cache_creation_input_tokens: 1e6 }).usd).toBe(4);
  });
});

describe("the hub's side of the relay", () => {
  it("reads no more of an upstream error than it passes on", async () => {
    let wrote = 0;
    let closed: () => void = () => {};
    const gone = new Promise<void>((done) => {
      closed = done;
    });
    const { relay, token } = await rig((_, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      // Never ends: a relay that reads it whole never answers.
      const pump = () => {
        while (res.write("x".repeat(64 << 10))) wrote += 64 << 10;
      };
      res.on("drain", pump);
      res.once("close", closed);
      pump();
    });
    const res = await post(relay.url, token);
    expect(res.status).toBe(500);
    expect((await res.text()).length).toBe(64 << 10);
    await expect(
      Promise.race([gone.then(() => "closed"), new Promise((d) => setTimeout(d, 5000, "open"))]),
    ).resolves.toBe("closed");
    expect(wrote).toBeLessThan(64 << 20);
  });

  it("cuts a long error only after the key is out of it", async () => {
    const at = (64 << 10) - 10;
    const { relay, token } = await rig((_, res) => {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end(`${"x".repeat(at)}${KEY}`);
    });
    const body = await (await post(relay.url, token)).text();
    expect(body.length).toBeGreaterThan(at - 1);
    expect(body).not.toContain("sk-ant");
  });

  it("keeps the path of a gateway the credential names", async () => {
    const up = await upstream(ok);
    const relay = await startRelay({
      ...{ host: "127.0.0.1", allow: () => true, apiKey: KEY, upstream: `${up.url}/anthropic/` },
    });
    open.push(up.server, relay);
    const { token } = relay.issue(60_000, LIMITS);
    expect((await post(relay.url, token)).status).toBe(200);
    expect(up.hits.map((h) => h.url)).toEqual(["/anthropic/v1/messages?beta=true"]);
  });

  it("outlives a client that hangs up in the middle of its request", async () => {
    const { relay, token } = await rig();
    const { hostname, port } = new URL(relay.url);
    const socket = connect(Number(port), hostname);
    await new Promise((done) => socket.once("connect", done));
    socket.write(
      `POST /v1/messages HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-length: 100\r\n\r\n{`,
    );
    await new Promise((done) => setTimeout(done, 100));
    socket.destroy();
    await new Promise((done) => setTimeout(done, 100));
    expect((await post(relay.url, token)).status).toBe(200);
  });
});

describe("subnets", () => {
  it("tells an address of the subnet from one outside it", () => {
    expect(inSubnet("10.231.7.2", "10.231.7.0/28")).toBe(true);
    expect(inSubnet("10.231.7.16", "10.231.7.0/28")).toBe(false);
    expect(inSubnet("10.231.8.2", "10.231.7.0/28")).toBe(false);
    expect(inSubnet("::1", "10.231.7.0/28")).toBe(false);
    expect(inSubnet("10.231.7.2", "nonsense")).toBe(false);
  });

  it("carves a pool into /28s, and nothing past its end", () => {
    expect(subnetAt("10.231.0.0/16", 28, 0)).toBe("10.231.0.0/28");
    expect(subnetAt("10.231.0.0/16", 28, 17)).toBe("10.231.1.16/28");
    expect(subnetAt("10.231.0.0/16", 28, 4096)).toBeNull();
    expect(subnetAt("10.231.0.0/29", 28, 0)).toBeNull();
  });
});

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_GRANT_MS,
  type Relay,
  inSubnet,
  startRelay,
  subnetAt,
} from "../../src/hub/model-relay.ts";

const KEY = `sk-ant-api03-${"k".repeat(40)}`;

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
  return { up, relay, ...relay.issue(60_000) };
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
    body: init.body ?? '{"stream":false}',
  });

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
    expect(hit.body).toBe('{"stream":false}');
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
    const late = relay.issue(1);
    await new Promise((done) => setTimeout(done, 10));
    const tries: Array<[string, string]> = [
      ["wrong", "not-a-token"],
      ["empty", ""],
      ["another task's", other.token],
      ["expired", late.token],
    ];
    const valid = relay.issue(60_000);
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
    const { token } = relay.issue(Number.POSITIVE_INFINITY);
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
      ["POST", "/v1/messages/../complete"],
      ["POST", "/api/oauth/claude_cli/create_api_key"],
      ["POST", "//example.com/v1/messages"],
      ["DELETE", "/v1/messages"],
    ];
    expect(tries).toHaveLength(8);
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
    const res = await post(dead.url, dead.issue(60_000).token);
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
    const res = await post(relay.url, token, { signal: stop.signal, body: '{"stream":true}' });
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
    await expect(post(relay.url, relay.issue(60_000).token)).rejects.toThrow();
    expect(up.hits).toEqual([]);
  });
});

describe("the hub's side of the relay", () => {
  it("cuts a long error only after the key is out of it", async () => {
    const at = (64 << 10) - 10;
    const { relay, token } = await rig((_, res) => {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end(`${"x".repeat(at)}${KEY}`);
    });
    const body = await (await post(relay.url, token, { body: "{}" })).text();
    expect(body.length).toBeGreaterThan(at - 1);
    expect(body).not.toContain("sk-ant");
  });

  it("keeps the path of a gateway the credential names", async () => {
    const up = await upstream(ok);
    const relay = await startRelay({
      ...{ host: "127.0.0.1", allow: () => true, apiKey: KEY, upstream: `${up.url}/anthropic/` },
    });
    open.push(up.server, relay);
    const { token } = relay.issue(60_000);
    expect((await post(relay.url, token, { body: "{}" })).status).toBe(200);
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
    expect((await post(relay.url, token, { body: "{}" })).status).toBe(200);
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

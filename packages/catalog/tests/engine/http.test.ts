import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpClient } from "../../src/engine/http.ts";
import { client } from "../../src/targets/nuvemshop/client.ts";

// Retries back off for seconds; the rules under test are about WHAT is retried, not how long it waits.
vi.mock("../../src/engine/io.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/io.ts")>()),
  sleep: () => Promise.resolve(),
}));

const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const api = () => httpClient({ base: "https://api.test/v1/s", headers: { "X-Auth": "secret-token" }, rate: 1000 });

describe("httpClient rules", () => {
  it("never retries a POST on a 5xx (the record may exist already)", async () => {
    fetchMock.mockResolvedValue(reply(502, "bad gateway"));
    await expect(api().call("POST", "/products", { a: 1 })).rejects.toThrow("HTTP 502");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never retries a POST whose connection dropped", async () => {
    fetchMock.mockRejectedValue(new TypeError("terminated"));
    await expect(api().call("POST", "/products", {})).rejects.toThrow("terminated");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a GET on a 5xx, then returns the good answer (false positive: the rule is POST-only)", async () => {
    fetchMock.mockResolvedValueOnce(reply(503)).mockResolvedValueOnce(reply(200, { ok: 1 }));
    const r = await api().call("GET", "/products");
    expect(r.json).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a 429 for any method, honouring retry-after", async () => {
    const sleeps: number[] = [];
    const io = await import("../../src/engine/io.ts");
    vi.spyOn(io, "sleep").mockImplementation(async (ms: number) => {
      sleeps.push(ms);
    });
    fetchMock
      .mockResolvedValueOnce(reply(429, {}, { "retry-after": "3" }))
      .mockResolvedValueOnce(reply(201, { id: 9 }));
    const a = api();
    const r = await a.call("POST", "/products", {});
    expect(r.status).toBe(201);
    expect(a.stats.r429).toBe(1);
    expect(sleeps).toContain(3100);
  });

  it("returns a 404 as a value, not an error", async () => {
    fetchMock.mockResolvedValue(reply(404, { code: 404 }));
    expect((await api().call("GET", "/products/1")).status).toBe(404);
  });

  it("gives up after repeated 429s", async () => {
    fetchMock.mockImplementation(async () => reply(429));
    await expect(api().call("GET", "/x")).rejects.toThrow("after retries");
  });

  it("an error message never carries the token", async () => {
    fetchMock.mockResolvedValue(reply(422, { message: "invalid" }));
    const err = await api()
      .call("PUT", "/products/1", {})
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("HTTP 422");
    expect((err as Error).message).not.toContain("secret-token");
  });
});

describe("nuvemshop client", () => {
  it("sends the token as `Authentication: bearer`, not Authorization", async () => {
    vi.stubEnv("NUVEMSHOP_ADMIN_TOKEN", "tok123");
    fetchMock.mockResolvedValue(reply(200, []));
    await client("42", 1000).call("GET", "/products");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.nuvemshop.com.br/v1/42/products");
    expect(init.headers.Authentication).toBe("bearer tok123");
    expect(init.headers.Authorization).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("refuses to start without a token", () => {
    vi.stubEnv("NUVEMSHOP_ADMIN_TOKEN", "");
    expect(() => client("42", 1)).toThrow("NUVEMSHOP_ADMIN_TOKEN missing");
    vi.unstubAllEnvs();
  });
});

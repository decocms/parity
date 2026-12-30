import { describe, expect, it, vi } from "vitest";

/** What `parity sweep` detects on the home, with the network stubbed. */
const responses: Response[] = [];
vi.mock("../../src/engine/noise.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/noise.ts")>()),
  politeFetch: async () => responses.shift() ?? new Response("", { status: 500 }),
}));

const { sweepSiteProfile } = await import("../../src/commands/sweep.ts");

describe("sweepSiteProfile", () => {
  it("a 403/503 or WAF page is not read: null, so the resolver falls to the default (commerce)", async () => {
    // A challenge page has no storefront markup: read as a page, it would say content.
    for (const status of [403, 503]) {
      responses.push(new Response("<html><body>Access denied</body></html>", { status }));
      expect(await sweepSiteProfile("https://shop.example/"), String(status)).toBeNull();
    }
  });

  it("a 200 page is read (control: the stub reaches detection)", async () => {
    responses.push(new Response("<html><body><h1>Blog</h1></body></html>", { status: 200 }));
    expect(await sweepSiteProfile("https://portal.example/")).toMatchObject({ kind: "content" });
  });
});

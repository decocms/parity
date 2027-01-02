import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The journey is decided and printed before the browser opens: stop there.
vi.mock("../../src/engine/browser.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/browser.ts")>()),
  launchBrowser: async () => {
    throw new Error("stop: no browser in this test");
  },
}));

import { benchmarkCommand } from "../../src/commands/benchmark.ts";

describe("benchmark: the printed journey says what decided it", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let net: ReturnType<typeof mockFetch>;
  beforeEach(() => {
    tmp = makeTmpDir("benchmark-journey-");
    vi.spyOn(process, "cwd").mockReturnValue(tmp.path); // no .parity of this checkout
  });
  afterEach(() => {
    net.restore();
    vi.restoreAllMocks();
    tmp.cleanup();
  });

  async function journeyLine(html: string, journey?: "commerce" | "content") {
    net = mockFetch(() => ({ status: 200, body: html }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(
      benchmarkCommand({
        prod: "https://www.example.com/", cand: "https://cand.example.com/", viewports: "mobile", warmupRuns: 0, measuredRuns: 1,
        paginations: 0, cep: "", output: tmp.path, autoSelectors: false, vitals: false, journey,
      }),
    ).rejects.toThrow("stop: no browser");
    return log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("journey:"));
  }

  it("a store on an unknown platform: commerce, with the signal", async () => {
    expect(await journeyLine('<body><h1>Mugs</h1><a href="/cart.php">Cart</a></body>')).toContain(
      "journey: commerce (platform unknown, store signal in the home HTML: cart link /cart.php)",
    );
  });

  it("a blog: content, and why", async () => {
    expect(await journeyLine("<body><article>Just words.</article></body>")).toContain(
      "journey: content (no commerce backend or storefront platform signal in the home HTML)",
    );
  });

  it("--journey needs no evidence", async () => {
    expect(await journeyLine("<body><article>Just words.</article></body>", "commerce")).toMatch(/journey: commerce(?! \()/);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A real Chromium is out of reach in unit tests (see browser.test.ts), so the launcher is
// stubbed and the subject is the DECISION: connect to the shared browser, or launch a private one.
const fake = () => ({
  newContext: vi.fn(),
  newPage: vi.fn(),
  close: vi.fn(),
  on: vi.fn(),
  contexts: () => [],
});
const connect = vi.fn();
const launch = vi.fn();
vi.mock("playwright", async (orig) => ({
  ...(await orig<typeof import("playwright")>()),
  chromium: {
    connect: (...a: unknown[]) => connect(...a),
    launch: (...a: unknown[]) => launch(...a),
  },
}));

const { launchBrowser } = await import("../../src/engine/browser.ts");

describe("launchBrowser with PARITY_BROWSER_WS", () => {
  beforeEach(() => {
    connect.mockReset().mockResolvedValue(fake());
    launch.mockReset().mockResolvedValue(fake());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    Reflect.deleteProperty(process.env, "PARITY_BROWSER_WS");
  });

  it("reuses the shared browser and does not launch one", async () => {
    process.env.PARITY_BROWSER_WS = "ws://127.0.0.1:1/abc";
    await launchBrowser();
    expect(connect).toHaveBeenCalledWith("ws://127.0.0.1:1/abc", expect.anything());
    expect(launch).not.toHaveBeenCalled();
  });

  it("launches its own browser when the variable is unset", async () => {
    await launchBrowser();
    expect(connect).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledOnce();
  });

  it("falls back to a private launch when the endpoint is dead (a crashed shared browser must not fail the command)", async () => {
    process.env.PARITY_BROWSER_WS = "ws://127.0.0.1:1/dead";
    connect.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await launchBrowser();
    expect(launch).toHaveBeenCalledOnce();
  });

  it.each([{ showScrollbars: true }, { slowMo: 50 }, { headless: false }])(
    "ignores the shared browser for %o — a running server cannot honour it",
    async (opts) => {
      process.env.PARITY_BROWSER_WS = "ws://127.0.0.1:1/abc";
      await launchBrowser(opts);
      expect(connect).not.toHaveBeenCalled();
      expect(launch).toHaveBeenCalledOnce();
    },
  );
});

describe("every browser launchBrowser hands out has a bounded close", () => {
  const hanging = () => ({ ...fake(), close: vi.fn(() => new Promise<void>(() => {})) });
  afterEach(() => {
    Reflect.deleteProperty(process.env, "PARITY_BROWSER_WS");
    vi.useRealTimers();
  });

  it.each([
    ["launched", undefined],
    ["connected via PARITY_BROWSER_WS", "ws://127.0.0.1:1/abc"],
  ])("%s: a close that never settles returns after 15s and names the kind of browser", async (how, ws) => {
    if (ws) process.env.PARITY_BROWSER_WS = ws;
    connect.mockReset().mockResolvedValue(hanging());
    launch.mockReset().mockResolvedValue(hanging());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = await launchBrowser();
    vi.useFakeTimers();
    let done = false;
    const closing = b.close().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(done).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`browser ${how}`));
  });

  it("forwards close options, and a close that rejects after the deadline is not an unhandled rejection", async () => {
    let rejectLate: (e: Error) => void = () => {};
    const rawClose = vi.fn(
      () =>
        new Promise<void>((_, rej) => {
          rejectLate = rej;
        }),
    );
    const raw = { ...fake(), close: rawClose };
    launch.mockReset().mockResolvedValue(raw);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const b = await launchBrowser();
      vi.useFakeTimers();
      const closing = b.close({ reason: "done" });
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      expect(rawClose).toHaveBeenCalledWith({ reason: "done" });
      rejectLate(new Error("target closed"));
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

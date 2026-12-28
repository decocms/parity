import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { probeTimeoutIssue } from "../../src/commands/sweep.ts";
import { probeA11y } from "../../src/engine/a11y-audit.ts";
import { probeMenuLinks } from "../../src/engine/menu-audit.ts";
import { ProbeTimeoutError, withBrowserDeadline } from "../../src/engine/probe-deadline.ts";

/** A browser whose `close()` rejects whatever the body is waiting on, as Playwright's does. */
function fakeBrowser() {
  let onClose: (() => void) | undefined;
  const close = vi.fn(async () => onClose?.());
  return {
    close,
    /** Never settles until the browser is closed, like `page.evaluate` on a frozen renderer. */
    stuck: () =>
      new Promise<never>((_, reject) => {
        onClose = () => reject(new Error("Target page, context or browser has been closed"));
      }),
  };
}

describe("withBrowserDeadline", () => {
  it("closes the browser when the body outlives the deadline and reports a ProbeTimeoutError, not the close error", async () => {
    const b = fakeBrowser();
    const err = await withBrowserDeadline(b, { label: "menu-links", ms: 30 }, () =>
      b.stuck(),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeTimeoutError);
    expect(err.label).toBe("menu-links");
    expect(b.close).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a body that ignores the closed browser, after the grace period", async () => {
    const close = vi.fn(async () => undefined);
    const never = new Promise<never>(() => undefined);
    const err = await withBrowserDeadline(
      { close },
      { label: "a11y", ms: 20, graceMs: 20 },
      () => never,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeTimeoutError);
  });

  it("does not touch the browser when the body finishes in time, and passes its own errors through", async () => {
    const b = fakeBrowser();
    await expect(withBrowserDeadline(b, { label: "x", ms: 1000 }, async () => 7)).resolves.toBe(7);
    await expect(
      withBrowserDeadline(b, { label: "x", ms: 1000 }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(b.close).not.toHaveBeenCalled();
  });
});

describe("probeTimeoutIssue", () => {
  it("is inconclusive: a probe that never finished is 'not verified', never a finding or a pass", () => {
    const i = probeTimeoutIssue(new ProbeTimeoutError("menu-links", 300_000));
    expect(i.inconclusive).toBe(true);
    expect(i.id).toBe("sweep:probe-timeout:menu-links");
    expect(i.summary).toContain("300s");
  });
});

/**
 * Real Chromium, the sweep's actual failure: the report is written, then a probe opens a page whose
 * main thread never yields and `page.evaluate` waits forever. Before the deadline existed these
 * calls never returned (the test timed out); now they reject with a ProbeTimeoutError.
 */
describe("probes against a page that freezes the renderer (real Chromium)", () => {
  let server: Server;
  let base = "";
  const hits: string[] = [];
  const freeze = "<script>setTimeout(function(){ for(;;){} }, 300)</script>";
  const page = (body: string, extra = "") =>
    `<!doctype html><html lang="en"><head><title>t</title></head><body><header><nav><a href="/">Home</a> <a href="/c/freeze">Freeze</a></nav></header><main><h1>x</h1>${body}</main>${extra}</body></html>`;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/c/freeze" ? page("<p>busy</p>", freeze) : page("<p>ok</p>"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("probeMenuLinks gives up with ProbeTimeoutError instead of hanging", async () => {
    const started = Date.now();
    const err = await probeMenuLinks(base, { deadlineMs: 20_000 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeTimeoutError);
    // The frozen page really was opened by the probe, so the deadline (not a quick failure) ended it.
    expect(hits).toContain("/c/freeze");
    expect(Date.now() - started).toBeLessThan(45_000);
  }, 60_000);

  it("probeA11y gives up with ProbeTimeoutError instead of hanging", async () => {
    const err = await probeA11y(base, "/c/freeze", { deadlineMs: 15_000 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeTimeoutError);
  }, 60_000);
});

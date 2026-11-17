import { describe, expect, it, vi } from "vitest";
import { snapshotHtml } from "../../src/engine/collect.ts";

const DOC = "<html><head><title>PLP</title></head><body><a href='/p'>p</a></body></html>";

describe("snapshotHtml", () => {
  it("retries once when the first read loses the race (budget already spent)", async () => {
    // First content() takes 50ms against a 10ms cap — what a 500ms `remaining()` floor does to a
    // big mobile PLP DOM. The retry has its own cap and gets the document.
    const content = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(DOC), 50)))
      .mockResolvedValueOnce(DOC);
    const waitForLoadState = vi.fn().mockResolvedValue(undefined);
    // biome-ignore lint/suspicious/noExplicitAny: minimal Page mock
    const html = await snapshotHtml({ content, waitForLoadState } as any, 10);
    expect(html).toBe(DOC);
    expect(content).toHaveBeenCalledTimes(2);
    expect(waitForLoadState).toHaveBeenCalledWith("load", expect.anything());
  });

  it("retries once when content() throws mid-navigation", async () => {
    const content = vi
      .fn()
      .mockRejectedValueOnce(new Error("Execution context was destroyed"))
      .mockResolvedValueOnce(DOC);
    // biome-ignore lint/suspicious/noExplicitAny: minimal Page mock
    const page = { content, waitForLoadState: vi.fn().mockResolvedValue(undefined) } as any;
    expect(await snapshotHtml(page, 1_000)).toBe(DOC);
  });

  it("does not retry a successful read", async () => {
    const content = vi.fn().mockResolvedValue(DOC);
    // biome-ignore lint/suspicious/noExplicitAny: minimal Page mock
    expect(await snapshotHtml({ content } as any, 1_000)).toBe(DOC);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it("returns '' only when both reads fail — the caller flags htmlSnapshotFailed", async () => {
    const content = vi.fn().mockRejectedValue(new Error("Target closed"));
    const waitForLoadState = vi.fn().mockRejectedValue(new Error("closed"));
    // biome-ignore lint/suspicious/noExplicitAny: minimal Page mock
    const page = { content, waitForLoadState } as any;
    expect(await snapshotHtml(page, 1_000)).toBe("");
    expect(content).toHaveBeenCalledTimes(2);
  });
});

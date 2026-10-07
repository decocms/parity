import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { acceptCookieBanner } from "../../src/engine/cookie-banner.ts";

function pageWith(visible: string[]) {
  const click = vi.fn().mockResolvedValue(undefined);
  const locator = vi.fn((sel: string) => ({
    first: () => ({
      isVisible: async () => visible.includes(sel),
      click: (...a: unknown[]) => click(sel, ...a),
    }),
  }));
  const page = { locator, waitForTimeout: async () => undefined } as unknown as Page;
  return { page, click };
}

describe("acceptCookieBanner", () => {
  it("clicks the OneTrust accept button when it is visible", async () => {
    const { page, click } = pageWith(["#onetrust-accept-btn-handler"]);
    expect(await acceptCookieBanner(page)).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0]?.[0]).toBe("#onetrust-accept-btn-handler");
  });

  it("does nothing when there is no banner", async () => {
    const { page, click } = pageWith([]);
    expect(await acceptCookieBanner(page)).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });

  it("does not click a bare 'Aceitar' button unless asked (false-positive guard)", async () => {
    const bare = 'button:has-text("Aceitar")';
    const strict = pageWith([bare]);
    expect(await acceptCookieBanner(strict.page)).toBe(false);
    expect(strict.click).not.toHaveBeenCalled();

    const loose = pageWith([bare]);
    expect(await acceptCookieBanner(loose.page, { loose: true })).toBe(true);
  });
});

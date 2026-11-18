import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { openEmailPasswordForm } from "../../../src/engine/login/io-form.ts";

/** A page whose inputs appear only after the option whose label is `option` is clicked. */
function ioPage(option: string | null, label = option) {
  let open = false;
  const click = vi.fn(async () => {
    open = true;
  });
  const loc = (role: string) => (query: { name?: RegExp } | RegExp) => {
    const re = query instanceof RegExp ? query : query.name;
    const shown = role === "button" && !!label && !!re?.test(label);
    return { first: () => ({ isVisible: async () => shown, click }) };
  };
  const page = {
    evaluate: async () => open,
    getByRole: (role: string, q: { name: RegExp }) => loc(role)(q),
    getByText: (re: RegExp) => loc("text")(re),
    waitForTimeout: async () => undefined,
  } as unknown as Page;
  return { page, click, isOpen: () => open, option };
}

describe("openEmailPasswordForm", () => {
  it.each([
    "Entrar com email e senha",
    "Entrar com e-mail e senha",
    "E-mail e senha",
    "Email and password",
    "Sign in with email and password",
  ])("clicks %p and the inputs appear", async (label) => {
    const t = ioPage(label);
    expect(await openEmailPasswordForm(t.page)).toBe(true);
    expect(t.click).toHaveBeenCalledTimes(1);
  });

  it("does not click anything when the inputs are already there", async () => {
    const t = ioPage("Entrar com email e senha");
    await t.click();
    t.click.mockClear();
    expect(await openEmailPasswordForm(t.page)).toBe(true);
    expect(t.click).not.toHaveBeenCalled();
  });

  it("a storefront page with no such option (newsletter 'Cadastre seu email') stays closed", async () => {
    const t = ioPage(null, "Cadastre seu email");
    expect(await openEmailPasswordForm(t.page)).toBe(false);
    expect(t.click).not.toHaveBeenCalled();
  });
});

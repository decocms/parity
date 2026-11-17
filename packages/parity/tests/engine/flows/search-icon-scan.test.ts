import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { revealByIconScan } from "../../../src/engine/flows/search.ts";

type Btn = {
  text?: string;
  name?: string;
  submit?: boolean;
  inLink?: boolean;
  navigates?: boolean;
};

/** A header with these buttons; clicking one with `navigates` changes the URL. */
function fakePage(btns: Btn[]) {
  const state = { url: "https://shop.example/", clicked: [] as number[], wentBack: false };
  const loc = {
    filter: () => loc,
    count: async () => btns.length,
    nth: (i: number) => ({
      evaluate: async () => ({
        text: btns[i]?.text ?? "",
        name: btns[i]?.name ?? "",
        submit: !!btns[i]?.submit,
        inLink: !!btns[i]?.inLink,
      }),
      click: async () => {
        state.clicked.push(i);
        if (btns[i]?.navigates) state.url = "https://shop.example/cart";
      },
    }),
  };
  const page = {
    locator: () => loc,
    url: () => state.url,
    waitForTimeout: async () => undefined,
    goBack: async () => {
      state.wentBack = true;
      state.url = "https://shop.example/";
    },
    keyboard: { press: async () => undefined },
    viewportSize: () => ({ width: 1440, height: 900 }),
  } as unknown as Page;
  return { page, state };
}

const offscreen = { boundingBox: async () => ({ x: 0, y: 930, width: 100, height: 30 }) };

describe("revealByIconScan", () => {
  it("a click that navigates is undone and the scan reports navigated (step not judged)", async () => {
    const { page, state } = fakePage([{ navigates: true }, {}]);
    const r = await revealByIconScan(page, offscreen);
    expect(r.navigated).toBe(true);
    expect(state.wentBack).toBe(true);
    expect(state.clicked).toEqual([0]); // stopped: the second button is never tried
  });

  it("never clicks links, form submits or cart/account/close controls", async () => {
    const { page, state } = fakePage([
      { inLink: true },
      { submit: true },
      { name: "Abrir carrinho" },
      { name: "icon-account" },
      { name: "btn-close" },
      { text: "Entrar na conta" },
    ]);
    const r = await revealByIconScan(page, offscreen);
    expect(state.clicked).toEqual([]);
    expect(r).toEqual({ clicked: null, navigated: false });
  });
});

import { describe, expect, it } from "vitest";
import {
  attachPageErrorCollector,
  errorKey,
  isErrorPageText,
} from "../../../src/engine/flows/sweep-probe.ts";

/** A page that only knows how to emit events — all the collector uses. */
function fakePage() {
  const handlers: Record<string, ((arg: unknown) => void)[]> = {};
  return {
    on(event: string, fn: (arg: unknown) => void) {
      (handlers[event] ??= []).push(fn);
    },
    emit(event: string, arg: unknown) {
      for (const fn of handlers[event] ?? []) fn(arg);
    },
  };
}

describe("errorKey", () => {
  it("ignores urls, numbers and case so one bug on many pages is one key", () => {
    expect(
      errorKey("Minified React error #418; visit https://react.dev/errors/418?args[]=HTML"),
    ).toBe(errorKey("minified react error #321; visit https://react.dev/errors/321"));
    expect(errorKey("readCookieClient is not defined")).not.toBe(errorKey("foo is not defined"));
  });
});

describe("attachPageErrorCollector", () => {
  it("only reports errors the site did not already throw on a benign load", () => {
    const page = fakePage();
    const errors = attachPageErrorCollector(page as never);
    page.emit("pageerror", new Error("readCookieClient is not defined"));
    page.emit(
      "pageerror",
      new Error("Minified React error #418; visit https://react.dev/errors/418"),
    );
    expect(errors.novel()).toHaveLength(2); // nothing is baseline yet
    errors.markBaseline();
    expect(errors.pageErrors).toEqual([]);

    page.emit("pageerror", new Error("readCookieClient is not defined"));
    page.emit(
      "pageerror",
      new Error("Minified React error #321; visit https://react.dev/errors/321"),
    );
    page.emit(
      "pageerror",
      new Error("TypeError: Cannot read properties of null (reading 'total')"),
    );
    expect(errors.novel()).toEqual(["TypeError: Cannot read properties of null (reading 'total')"]);
    errors.reset();
    expect(errors.novel()).toEqual([]);
  });

  it("dismisses dialogs but remembers them — an alert from a search term is the XSS finding", () => {
    const page = fakePage();
    const errors = attachPageErrorCollector(page as never);
    let dismissed = false;
    page.emit("dialog", {
      type: () => "alert",
      message: () => "parity-xss",
      dismiss: async () => {
        dismissed = true;
      },
    });
    expect(dismissed).toBe(true);
    expect(errors.dialogs).toEqual(["alert: parity-xss"]);
  });
});

describe("isErrorPageText", () => {
  it("a price or free-shipping threshold with 500 is not an error page", () => {
    for (const t of [
      "frete grátis acima de r$ 500",
      "camiseta básica r$ 500,00 em até 10x",
      "mais de 500 produtos em oferta",
    ])
      expect(isErrorPageText(t)).toBe(false);
  });

  it("real error screens still are", () => {
    for (const t of [
      "500 internal server error",
      "error 500 — something broke",
      "erro 500",
      "http 500",
      "500 | erro no servidor",
      "application error: a client-side exception has occurred",
      "algo deu errado. tente novamente",
    ])
      expect(isErrorPageText(t)).toBe(true);
  });
});

import { afterEach, beforeEach, vi } from "vitest";

/** A configured target and silenced output, for tests that drive a command end to end. */
export function useTarget(): void {
  beforeEach(() => {
    process.env.VTEX_CMS_ACCOUNT = "acme";
    process.env.VTEX_CMS_STORE = "store1";
    process.env.VTEX_CMS_TOKEN = "tok";
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    // `= undefined` would store the string "undefined", which the env fallback reads as a value.
    delete process.env.VTEX_CMS_ACCOUNT;
    delete process.env.VTEX_CMS_STORE;
    delete process.env.VTEX_CMS_TOKEN;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
}

/** Everything the command printed to stdout, joined. */
export function stdout(): string {
  return vi
    .mocked(console.log)
    .mock.calls.map((c) => c.join(" "))
    .join("\n");
}

export function stderr(): string {
  return vi
    .mocked(console.error)
    .mock.calls.map((c) => c.join(" "))
    .join("\n");
}

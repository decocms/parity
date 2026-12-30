import { readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/hub-config.ts";
import { DEFAULT_SETTINGS_FILE } from "../src/server/hub-settings.ts";

describe("test setup", () => {
  it("runs each file in an empty HOME of its own, so a default path never reaches this machine's files", () => {
    expect(homedir().startsWith(tmpdir())).toBe(true);
    expect(readdirSync(homedir())).toEqual([]);
    expect(process.env.USERPROFILE).toBe(process.env.HOME);
    expect(process.env).not.toHaveProperty("XDG_CONFIG_HOME");
    // Computed at import: they must already see the fake HOME.
    expect(DEFAULT_SETTINGS_FILE.startsWith(homedir())).toBe(true);
    expect(DEFAULT_CONFIG.startsWith(homedir())).toBe(true);
  });
});

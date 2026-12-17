import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordedProfile } from "../../src/learned/platform.ts";

describe("recordedProfile", () => {
  const dir = (state: unknown) => {
    const d = mkdtempSync(join(tmpdir(), "profile-"));
    if (state !== undefined) writeFileSync(join(d, "migration.json"), JSON.stringify(state));
    return d;
  };
  it("reads the migration's decision", () => {
    expect(recordedProfile(dir({ siteProfile: "content" }))).toBe("content");
    expect(recordedProfile(dir({ siteProfile: "commerce" }))).toBe("commerce");
  });
  it("absent, unknown or unreadable is null: detection decides, as before", () => {
    expect(recordedProfile(dir({ siteProfile: null }))).toBeNull();
    expect(recordedProfile(dir({ siteProfile: "blog" }))).toBeNull();
    expect(recordedProfile(dir(undefined))).toBeNull();
  });
});

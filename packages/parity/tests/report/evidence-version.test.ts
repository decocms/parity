import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  evidenceMeta,
  evidenceVersion,
  withStaleBanner,
} from "../../src/report/evidence-version.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("evidence version + stale banner (#783)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-ev-");
  });
  afterEach(() => tmp.cleanup());
  const at = (file: string, sec: number) => {
    writeFileSync(join(tmp.path, file), "x");
    utimesSync(join(tmp.path, file), sec, sec);
  };
  const render = () => `<html><head>${evidenceMeta(tmp.path)}</head><body><main/></body></html>`;

  it("touching the run's evidence after render flips the stale banner", () => {
    at("report.json", 1_000);
    const html = render();
    at("report.html", 3_000); // writing the report itself is not new evidence
    expect(withStaleBanner(html, tmp.path)).not.toContain("stale-banner");
    at("report.json", 2_000);
    expect(withStaleBanner(html, tmp.path)).toContain("stale-banner");
  });

  it("a report with no stamp is left alone, and an unreadable dir is version 0", () => {
    at("report.json", 2_000);
    expect(withStaleBanner("<body></body>", tmp.path)).toBe("<body></body>");
    expect(evidenceVersion(join(tmp.path, "nope"))).toBe(0);
  });
});

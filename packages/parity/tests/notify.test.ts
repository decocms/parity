import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../src/events.ts";
import { deliverForTest, loadSinks, maskUrl, refuseUrl } from "../src/notify.ts";
import { makeTmpDir } from "./helpers/tmp-dir.ts";

describe("notify (#784)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-notify-");
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });
  const cfg = (c: unknown) =>
    writeFileSync(join(tmp.path, "notify.json"), typeof c === "string" ? c : JSON.stringify(c));
  const url = "https://hooks.example.com/services/T0/SECRET";

  it("is off by default: no file, enabled missing or false, unparseable file", () => {
    expect(loadSinks(tmp.path)).toEqual([]);
    cfg({ sinks: [{ url }] });
    expect(loadSinks(tmp.path)).toEqual([]);
    cfg({ enabled: false, sinks: [{ url }] });
    expect(loadSinks(tmp.path)).toEqual([]);
    cfg("{nope");
    expect(loadSinks(tmp.path)).toEqual([]);
  });

  it("a broken events filter sends everything, never silence", () => {
    cfg({
      enabled: true,
      sinks: [
        { url, events: "halt-start" },
        { url, events: [] },
        { url, events: [1, 2] },
        { url, events: ["halt-start"] },
      ],
    });
    expect(loadSinks(tmp.path).map((s) => s.events)).toEqual([null, null, null, ["halt-start"]]);
  });

  it("refuses non-https, localhost and private/loopback/link-local literals", () => {
    for (const bad of [
      "http://hooks.example.com/x",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://10.1.2.3/x",
      "https://192.168.0.1/x",
      "https://172.20.0.1/x",
      "https://169.254.169.254/latest",
      "https://[::1]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://[fd00::1]/x",
      "not a url",
    ]) {
      expect(refuseUrl(bad), bad).not.toBeNull();
    }
    // False positive guard: a public https host and a 172.x outside 16-31 pass.
    expect(refuseUrl(url)).toBeNull();
    expect(refuseUrl("https://172.32.0.1/x")).toBeNull();
  });

  it("masks the secret part of a webhook URL", () => {
    expect(maskUrl(url)).toBe("https://hooks.example.com/***");
  });

  it("refuses a public-looking name that resolves to loopback, without fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const log = join(tmp.path, "notify.log");
    await deliverForTest({ url: "https://localhost/x", masked: "m", log, body: "{}" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readFileSync(log, "utf8")).toContain("refused: resolves to a private address");
  });

  it("the emit path never throws, and a refused sink is logged masked", () => {
    cfg({ enabled: true, sinks: [{ url: "http://hooks.example.com/SECRET" }, { url: 42 }] });
    expect(() => emitEvent(tmp.path, "halt-start", { reason: "auth" })).not.toThrow();
    const log = readFileSync(join(tmp.path, "notify.log"), "utf8");
    expect(log).toContain("refused: not https");
    expect(log).not.toContain("SECRET");
    expect(readFileSync(join(tmp.path, "events.jsonl"), "utf8")).toContain('"halt-start"');
  });
});

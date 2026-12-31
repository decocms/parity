import { afterEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../src/events.ts";
import { readEvents } from "../src/hub/data.ts";
import { makeTmpDir } from "./helpers/tmp-dir.ts";

afterEach(() => vi.unstubAllEnvs());

describe("emitEvent", () => {
  it("names the hub dispatch it was written under, and nothing when there is none", () => {
    const tmp = makeTmpDir("events-");
    try {
      vi.stubEnv("PARITY_DISPATCH_ID", "");
      emitEvent(tmp.path, "status", { name: "Menu" });
      vi.stubEnv("PARITY_DISPATCH_ID", "d-1");
      emitEvent(tmp.path, "status", { name: "Footer" });
      // A writer that knows its dispatch better says so itself.
      emitEvent(tmp.path, "approval-resolved", { dispatchId: "d-2" });
      const events = readEvents(tmp.path);
      expect(events).toHaveLength(3);
      expect(events.map((e) => e.dispatchId)).toEqual([undefined, "d-1", "d-2"]);
    } finally {
      tmp.cleanup();
    }
  });
});

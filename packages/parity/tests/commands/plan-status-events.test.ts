import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planSetPageStatusCommand, planSetStatusCommand } from "../../src/commands/plan.ts";
import { setComponent, setPage } from "../../src/server/cockpit-actions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const plan = {
  url: "https://shop.example",
  timestamp: "2026-09-01T00:00:00Z",
  source: { kind: "vtex-io", label: "VTEX IO", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [{ path: "/", kind: "home", status: "pending", components: ["header"] }],
  components: [{ name: "header", scope: "global", status: "pending", origin: "capture" }],
};

describe("status events from plan moves", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());
  const seed = () => {
    tmp = makeTmpDir();
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(plan));
    return tmp.path;
  };
  const status = (dir: string) => {
    let raw = "";
    try {
      raw = readFileSync(join(dir, "events.jsonl"), "utf8");
    } catch {}
    return raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "status");
  };

  it("CLI component and page moves emit once each, with from/to/by", () => {
    const dir = seed();
    planSetStatusCommand(dir, "header", "done");
    planSetPageStatusCommand(dir, "/", "code");
    const ev = status(dir);
    expect(ev).toHaveLength(2); // floor: the enumeration is not empty
    expect(ev[0]).toMatchObject({
      kind: "component",
      name: "header",
      from: "pending",
      to: "done",
      by: "cli",
    });
    expect(ev[1]).toMatchObject({
      kind: "page",
      name: "/",
      from: "pending",
      to: "code",
      by: "cli",
    });
  });

  it("emits nothing when the status does not change (false-positive fixture)", () => {
    const dir = seed();
    planSetStatusCommand(dir, "header", "pending");
    planSetPageStatusCommand(dir, "/", "pending");
    planSetStatusCommand(dir, "header", "done");
    planSetStatusCommand(dir, "header", "done");
    expect(status(dir)).toHaveLength(1);
  });

  it("a created row reports from: null; a failed call reports nothing", () => {
    const dir = seed();
    planSetStatusCommand(dir, "popup", "pending", { create: "global" });
    planSetStatusCommand(dir, "ghost", "done");
    const ev = status(dir);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ name: "popup", from: null, to: "pending" });
  });

  it("cockpit moves are attributed to the cockpit", () => {
    const dir = seed();
    setComponent(dir, "header", "as-is");
    setPage(dir, "/", "done");
    expect(status(dir).map((e) => [e.kind, e.from, e.to, e.by])).toEqual([
      ["component", "pending", "as-is", "cockpit"],
      ["page", "pending", "done", "cockpit"],
    ]);
  });
});

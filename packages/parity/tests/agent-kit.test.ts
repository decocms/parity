import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agentKitRoot } from "../src/agent-kit.ts";

describe("agentKitRoot", () => {
  it("is the repository root in a checkout, so an edited prompt is live without a build", () => {
    // A stale dist/agent-kit from an earlier build must not win over the repository.
    expect(agentKitRoot()).toBe(resolve(import.meta.dirname, "../../.."));
    expect(existsSync(join(agentKitRoot(), "agents", "runner.md"))).toBe(true);
  });
});

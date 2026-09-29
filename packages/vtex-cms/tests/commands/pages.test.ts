import { describe, expect, it } from "vitest";
import type { Config, ManageCaller, ManageRequest } from "../../src/client.ts";
import { rmCommand } from "../../src/commands/pages.ts";
import { useTarget } from "./env.ts";

useTarget();

function recorder() {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    return {} as T;
  };
  return { calls, call };
}

describe("rm", () => {
  it("dry run nao manda o DELETE", async () => {
    const { calls, call } = recorder();
    expect(await rmCommand({ entry: "e1" }, call)).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("--yes apaga a entry, uma chamada", async () => {
    const { calls, call } = recorder();
    expect(await rmCommand({ entry: "e1", yes: true }, call)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "DELETE" });
    expect(calls[0]?.path).toContain("e1");
  });
});

import { describe, expect, it } from "vitest";
import { runLimits } from "../../src/hub/page-loop.ts";
import { said } from "../../src/hub/target-repo.ts";

const MIN = 60_000;
const pages = (n: number) => Array.from({ length: n }, (_, i) => `/p${i}`).join(",");

describe("the time a `parity run` of the hub may take", () => {
  it("follows its pages on both clocks, and the process's is the longer one", () => {
    const r = runLimits(["run", "--pages", pages(42), "--record", "x"]);
    expect(r.args.slice(-2)).toEqual(["--timeout", "156"]);
    expect(r.timeoutMs).toBe(161 * MIN);
  });

  it("keeps a limit the caller chose", () => {
    const args = ["run", "--pages", "/", "--timeout", "10"];
    expect(runLimits(args)).toEqual({ args, timeoutMs: 15 * MIN });
  });

  it("leaves every other command alone: most have no `--timeout`", () => {
    const args = ["capture", "--pages", pages(42)];
    expect(runLimits(args)).toEqual({ args });
  });

  it("says that the time ran out, whatever the process printed last", () => {
    const err = "it took too long\n✔ 168 screenshot(s)\n- Running checks…";
    expect(said({ out: "", err })).toBe("it took too long and was stopped");
  });
});

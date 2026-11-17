import { describe, expect, it } from "vitest";
import {
  type ProbeStep,
  runSteps,
  splitRole,
  splitTarget,
  stepCollector,
  validateSteps,
} from "../../src/engine/probe-steps.ts";

describe("stepCollector", () => {
  it("keeps argument order across different step options", () => {
    const c = stepCollector();
    // commander calls each option's parser in the order the flags appear on the command line
    c.collect("click")("#buy");
    c.collect("type")("input=rel");
    c.collect("click")(".drawer .plus");
    c.collect("select-option")("select=asc");
    expect(c.steps.map((s) => `${s.kind}:${s.arg}`)).toEqual([
      "click:#buy",
      "type:input=rel",
      "click:.drawer .plus",
      "select-option:select=asc",
    ]);
  });
});

describe("argument parsing", () => {
  it("splits css=value at the first = outside brackets", () => {
    expect(splitTarget("input[name=q]=a=b")).toEqual({ target: "input[name=q]", value: "a=b" });
    expect(splitTarget("select.sort=Menor preço")).toEqual({
      target: "select.sort",
      value: "Menor preço",
    });
    expect(splitTarget("input[name=q]")).toBeNull();
  });
  it("splits role:name at the first colon", () => {
    expect(splitRole("button:Open: menu")).toEqual({ role: "button", name: "Open: menu" });
    expect(splitRole("nameless")).toBeNull();
  });
  it("rejects a malformed step before any browser starts", () => {
    expect(validateSteps([{ kind: "type", arg: "no-equals" }])).toMatch(/--type/);
    expect(validateSteps([{ kind: "click-role", arg: "button" }])).toMatch(/--click-role/);
    expect(validateSteps([{ kind: "type", arg: "input=x" }])).toBeNull();
  });
});

/** A page whose locators run `act`; no browser. */
function fakePage(act: (what: string) => Promise<void>, urls: string[] = ["http://s.test/a"]) {
  let u = 0;
  const loc = (what: string) => ({
    first: () => ({
      click: () => act(`click ${what}`),
      pressSequentially: () => act(`type ${what}`),
      selectOption: () => act(`select ${what}`),
    }),
  });
  return {
    url: () => urls[Math.min(u, urls.length - 1)] as string,
    locator: (s: string) => {
      const l = loc(s);
      return {
        first: () => ({
          ...l.first(),
          click: async () => {
            await act(`click ${s}`);
            u++;
          },
        }),
      };
    },
    getByText: (s: string) => loc(s),
    getByRole: (r: string) => loc(r),
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
  };
}

describe("runSteps", () => {
  const steps: ProbeStep[] = [
    { kind: "click", arg: "#a" },
    { kind: "type", arg: "input=x" },
    { kind: "click-text", arg: "Ordenar" },
  ];
  it("runs every step in order and records a navigation a step caused", async () => {
    const seen: string[] = [];
    const page = fakePage(
      async (w) => void seen.push(w),
      ["http://s.test/a", "http://s.test/b?x=1"],
    );
    const r = await runSteps(page as never, steps);
    expect(seen).toEqual(["click #a", "type input", "click Ordenar"]);
    expect(r).toMatchObject({ ran: 3, navigations: [{ atStep: 1, from: "/a", to: "/b?x=1" }] });
    expect(r.failed).toBeUndefined();
  });
  it("stops at the first failing step and says which", async () => {
    const page = fakePage(async (w) => {
      if (w.startsWith("type")) throw new Error("Timeout 5000ms exceeded\n  waiting for locator");
    });
    const r = await runSteps(page as never, steps);
    expect(r.ran).toBe(1);
    expect(r.failed).toEqual({
      index: 2,
      step: "--type input=x",
      error: "Timeout 5000ms exceeded",
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  flag,
  intIn,
  oneOf,
  pickFrom,
  readParam,
  setOf,
  text,
  withParam,
} from "../../../cockpit/src/lib/url-state.ts";

const DEVICES = ["mobile", "tablet", "desktop"] as const;

describe("url-state codecs", () => {
  it("oneOf keeps a known value and falls back on anything else", () => {
    const c = oneOf(DEVICES, "desktop");
    expect(c.parse("tablet")).toBe("tablet");
    for (const bad of [null, "", "watch", "Mobile", "mobile "])
      expect(c.parse(bad)).toBe("desktop");
  });

  it("oneOf writes the default too: a computed default must not decide what a shared link opens", () => {
    expect(oneOf(DEVICES, "mobile").format("mobile")).toBe("mobile");
    // ...but a filter's "any" leaves no key behind.
    expect(oneOf(["", "no"] as const, "").format("")).toBeNull();
  });

  it("intIn clamps to the range and drops what is not an integer", () => {
    const w = intIn(320, 2560);
    expect(w.parse("1280")).toBe(1280);
    expect(w.parse("10")).toBe(320);
    expect(w.parse("99999")).toBe(2560);
    for (const bad of [null, "", "abc", "12.5", "-400", "1e3"]) expect(w.parse(bad)).toBeNull();
    expect(w.format(null)).toBeNull();
  });

  it("flag is presence, the shape `?chat` links already use", () => {
    expect(flag.parse("")).toBe(true);
    expect(flag.parse(null)).toBe(false);
    expect(flag.format(false)).toBeNull();
  });

  it("text is absent when empty", () => {
    expect(text.parse(null)).toBe("");
    expect(text.format("")).toBeNull();
  });

  it("setOf drops unknown members and round-trips in a stable order", () => {
    const c = setOf(["component", "task", "hunter"] as const);
    expect([...c.parse("task,bogus,,hunter")].sort()).toEqual(["hunter", "task"]);
    expect(c.format(new Set(["task", "component"] as const))).toBe("component,task");
    expect(c.format(new Set())).toBeNull();
  });

  it("pickFrom reads a value missing from the options as any", () => {
    expect(pickFrom("parity:fixer", ["parity:fixer"])).toBe("parity:fixer");
    // Options not loaded yet: reads as any, and the caller never wrote it away.
    expect(pickFrom("parity:fixer", [])).toBe("");
  });
});

describe("readParam / withParam", () => {
  it("reads through the codec, so a hand-edited URL never yields an invalid value", () => {
    expect(readParam("?v=side&vp=tablet", "vp", oneOf(DEVICES, "desktop"))).toBe("tablet");
    expect(readParam("?vp=%3Cscript%3E", "vp", oneOf(DEVICES, "desktop"))).toBe("desktop");
  });

  it("keeps the migration path, the other params and the hash", () => {
    const href = "http://localhost:4479/m/abc/?v=side&page=%2F#card=Header";
    const out = new URL(withParam(href, "vp", "mobile"));
    expect(out.pathname).toBe("/m/abc/");
    expect(out.hash).toBe("#card=Header");
    expect(out.searchParams.get("v")).toBe("side");
    expect(out.searchParams.get("page")).toBe("/");
    expect(out.searchParams.get("vp")).toBe("mobile");
  });

  it("removes the key on null and round-trips a path with query characters", () => {
    expect(new URL(withParam("http://h/?v=side&w=1280", "w", null)).search).toBe("?v=side");
    const page = "/busca?q=a&b=1#x";
    expect(readParam(new URL(withParam("http://h/", "page", page)).search, "page", text)).toBe(
      page,
    );
  });
});

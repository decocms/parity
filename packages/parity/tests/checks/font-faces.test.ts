import { describe, expect, it } from "vitest";
import { fontParity } from "../../src/checks/font-parity.ts";
import type { FontFacesProbe, NetworkEntry } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const HOME = "https://x.com/";
const fontReq = (url: string): NetworkEntry => ({
  url,
  method: "GET",
  status: 200,
  resourceType: "font",
  fromCache: false,
  bytes: 1000,
  durationMs: 10,
  cacheControl: null,
  serverTiming: null,
  decoSection: null,
});

const el = (
  role: "heading" | "body" | "button",
  family: string,
  kind: "web" | "system" | "generic" = "web",
) => ({
  role,
  tag: role === "heading" ? "h1" : role === "button" ? "button" : "p",
  text: `${role} text`,
  declared: `${family}, sans-serif`,
  weight: "400",
  style: "normal",
  face: { family, kind },
});
const probe = (...elements: FontFacesProbe["elements"]): FontFacesProbe => ({
  elements,
  loadedFamilies: elements.filter((e) => e.face.kind === "web").map((e) => e.face.family),
});

function run(
  prod?: FontFacesProbe,
  cand?: FontFacesProbe,
  prodNet: NetworkEntry[] = [],
  candNet = prodNet,
) {
  const { prod: p, cand: c } = makePairedPages({
    url: HOME,
    prodOver: { fontFaces: prod, network: prodNet },
    candOver: { fontFaces: cand, network: candNet },
  });
  return fontParity(makeContext({ prodPages: [p], candPages: [c] }));
}

describe("font-parity: the rendered face", () => {
  const lato = probe(el("heading", "Lato"), el("body", "Lato"), el("button", "Lato"));

  it("same face delivered through a different file URL is not an issue", () => {
    const r = run(
      lato,
      lato,
      [fontReq("https://cdn.vtex.com/arquivos/Lato-Regular.woff2")],
      [fontReq("https://cand.x.com/assets/lato-latin-400-normal-3f9a1c2b.woff2")],
    );
    expect(r.issues).toEqual([]);
    expect(r.data).toMatchObject({ facesCompared: 3 });
  });

  it("a fallback face on cand is an issue naming the element and both faces, though a font file loaded", () => {
    const cand = probe(
      el("heading", "serif", "generic"),
      el("body", "serif", "generic"),
      el("button", "Lato"),
    );
    const net = [fontReq("https://fonts.gstatic.com/s/lato/v1.woff2")];
    const r = run(lato, cand, net);
    expect(r.status).toBe("fail");
    const h = r.issues.find((i) => i.id === "font:face-differs:heading");
    expect(h?.severity).toBe("high");
    expect(h?.summary).toContain("<h1>");
    expect(h?.summary).toContain("Lato (web font)");
    expect(h?.summary).toContain("serif (generic fallback)");
    expect(r.issues.map((i) => i.id)).toContain("font:face-differs:body");
    expect(r.issues.map((i) => i.id)).not.toContain("font:face-differs:button");
  });

  it("family names compare case-insensitively", () => {
    const r = run(lato, probe(el("heading", "lato"), el("body", "LATO"), el("button", "Lato")));
    expect(r.issues).toEqual([]);
  });

  it("a side that was not probed is not judged: nothing compared, not 'same face'", () => {
    const r = run(lato, undefined);
    expect(r.issues).toEqual([]);
    expect(r.data).toMatchObject({ facesCompared: 0 });
  });

  it("a role present on one side only is not compared", () => {
    const r = run(lato, probe(el("heading", "Lato")));
    expect(r.data).toMatchObject({ facesCompared: 1 });
  });
});

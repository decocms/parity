import type { FixedElement, FixedElementsProbe } from "../../src/types/schema.ts";

/** A 1200x80 header bar, opaque white, no backdrop: the baseline every fixture varies one thing on. */
export function makeFixedElement(over: Partial<FixedElement> = {}): FixedElement {
  return {
    position: "fixed",
    rect: { x: 0, y: 0, width: 1200, height: 80 },
    top: "0px",
    bottom: "auto",
    zIndex: "50",
    opacity: 1,
    visibility: "visible",
    pointerEvents: "auto",
    backgroundColor: "rgb(255, 255, 255)",
    hasBackgroundImage: false,
    backdropFilter: "none",
    hasBoxShadow: false,
    borderBottomWidth: 0,
    borderBottomColor: "rgb(0, 0, 0)",
    landmark: { tag: "header", role: "", label: "Acme Store" },
    ...over,
  };
}

export function makeFixedProbe(...elements: FixedElement[]): FixedElementsProbe {
  return { viewportWidth: 1200, viewportHeight: 800, elements, truncated: false };
}

import type {
  FirstViewportProbe,
  FirstViewportSection,
  SectionContent,
} from "../../src/types/schema.ts";

export const content = (text: number, links = 0, images = 0, inputs = 0): SectionContent => ({
  text,
  links,
  images,
  inputs,
});

/** A header-like section: 14% of the viewport, 99 links, a search input, 400 chars. */
export const HEADER_FINAL = content(400, 99, 3, 1);

export function section(over: Partial<FirstViewportSection> = {}): FirstViewportSection {
  return {
    name: "Header",
    keys: ["site/sections/Header.tsx"],
    landmark: "header",
    share: 0.14,
    final: HEADER_FINAL,
    server: HEADER_FINAL,
    ...over,
  };
}

/** The same section as a skeleton: nothing but an empty wrapper in the server HTML. */
export const deferred = (over: Partial<FirstViewportSection> = {}): FirstViewportSection =>
  section({ server: content(0), ...over });

export function probe(
  sections: FirstViewportSection[],
  over: Partial<FirstViewportProbe> = {},
): FirstViewportProbe {
  return { viewportWidth: 1000, viewportHeight: 1000, serverChars: 50_000, sections, ...over };
}

/** Hero below the header: the "first content block", server-rendered everywhere unless said. */
export const hero = (over: Partial<FirstViewportSection> = {}): FirstViewportSection =>
  section({
    name: "Hero",
    keys: ["site/sections/Hero.tsx"],
    landmark: null,
    share: 0.5,
    final: content(120, 2, 1),
    server: content(120, 2, 1),
    ...over,
  });

export const deferredHero = (): FirstViewportSection => hero({ server: content(0) });

import { describe, expect, it } from "vitest";
import { localeSwitch } from "../src/authoring.ts";
import { validateEntry } from "../src/validate.ts";

/** The shape `content-types/{ct}` publishes: a sections whitelist whose branches carry the full component schema. */
const landingPage = {
  type: "object",
  required: ["slug"],
  properties: {
    slug: { type: "string" },
    sections: {
      type: "array",
      uniqueItems: false,
      items: {
        anyOf: [
          {
            $componentKey: "RichText",
            type: "object",
            required: ["content"],
            properties: { content: { type: "string" } },
          },
          {
            $componentKey: "Services",
            type: "object",
            properties: {
              layout: { type: "string", enum: ["grid", "list"] },
              items: {
                type: "array",
                items: { type: "object", properties: { title: { type: "string" } } },
              },
            },
          },
        ],
      },
    },
  },
};

/** Authoring shape, as `pull` writes it: locale switches on every leaf, `{values}` collections. */
function entry(richText: Record<string, unknown>) {
  return {
    slug: localeSwitch("/page"),
    sections: {
      $fnType: "collection",
      values: {
        "200": {
          id: 200,
          $position: 1,
          $componentKey: "Services",
          layout: localeSwitch("grid"),
          items: { values: { "1": { id: 1, $position: 0, title: localeSwitch("A") } } },
        },
        "100": { id: 100, $position: 0, $componentKey: "RichText", ...richText },
      },
    },
  };
}

describe("validateEntry", () => {
  it("passes a valid multi-section payload in the authoring shape (false-positive guard)", () => {
    expect(validateEntry(entry({ content: localeSwitch("<p>hi</p>") }), landingPage)).toEqual([]);
  });

  it("does not flag a locale switch that only has per-locale cases (false-positive guard)", () => {
    const content = { $fnType: "switch", varyByKeys: ["locale"], cases: { "pt-BR": "<p>oi</p>" } };
    expect(validateEntry(entry({ content }), landingPage)).toEqual([]);
  });

  it("treats null on an optional property as absent (false-positive guard)", () => {
    const data = entry({ content: "x" });
    const services = (data.sections.values as Record<string, Record<string, unknown>>)[
      "200"
    ] as Record<string, unknown>;
    services.layout = null;
    expect(validateEntry(data, landingPage)).toEqual([]);
    // ...but not on a required one.
    expect(validateEntry(entry({ content: null }), landingPage)).toEqual([
      { path: "sections[0] RichText.content", message: "expected string, got null" },
    ]);
  });

  it("names the failing section by $position order and component key", () => {
    const problems = validateEntry(entry({ content: localeSwitch(42) }), landingPage);
    expect(problems).toEqual([
      { path: "sections[0] RichText.content", message: "expected string, got integer" },
    ]);
  });

  it("reports a missing required property on the section", () => {
    expect(validateEntry(entry({}), landingPage)).toEqual([
      { path: "sections[0] RichText", message: 'missing required property "content"' },
    ]);
  });

  it("checks enums and nested collections", () => {
    const data = entry({ content: localeSwitch("x") });
    const services = (data.sections.values as Record<string, Record<string, unknown>>)[
      "200"
    ] as Record<string, unknown>;
    services.layout = localeSwitch("carousel");
    services.items = { values: { "1": { id: 1, $position: 0, title: localeSwitch(7) } } };
    expect(validateEntry(data, landingPage).map((p) => p.path)).toEqual([
      "sections[1] Services.layout",
      "sections[1] Services.items[0].title",
    ]);
  });

  it("flags a section key outside the whitelist instead of 'matches none'", () => {
    const data = { slug: "/p", sections: [{ $componentKey: "Ghost" }] };
    expect(validateEntry(data, landingPage)).toEqual([
      {
        path: "sections[0] Ghost",
        message: "Ghost is not in this content type's section whitelist",
      },
    ]);
  });

  it("reports a missing required root property", () => {
    expect(validateEntry({ sections: [] }, landingPage)).toEqual([
      { path: "", message: 'missing required property "slug"' },
    ]);
  });
});

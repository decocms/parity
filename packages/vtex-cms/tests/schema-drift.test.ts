import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ContentType } from "../src/client.ts";
import {
  localComponentSchemas,
  parseJsonc,
  propertyDrift,
  publishedComponentSchemas,
  suggestNextSchemaVersion,
} from "../src/schema-drift.ts";

/** A repo with cms/faststore/components/*.jsonc, JSONC quirks (comments, trailing commas) included. */
function repoWithComponents(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "parity-schema-"));
  const componentsDir = join(dir, "cms", "faststore", "components");
  mkdirSync(componentsDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(componentsDir, name), content);
  }
  return dir;
}

function published(
  componentKey: string,
  properties: string[],
  required: string[] = [],
): ContentType {
  return {
    properties: {
      sections: {
        items: {
          anyOf: [
            {
              $componentKey: componentKey,
              properties: Object.fromEntries(properties.map((p) => [p, { type: "string" }])),
              required,
            },
          ],
        },
      },
    },
  };
}

/**
 * #399: the stripper was a regex over raw text, so the `//` in a URL read as a line comment and
 * truncated the line — leaving an unterminated string and a "Bad control character" error on a file
 * `JSON.parse` accepts unaided. FastStore's generated base schema contains exactly that text, so it
 * reached every project.
 */
describe("parseJsonc", () => {
  it("does not treat the // inside a string as a comment", () => {
    const raw = `{ "description": "a full URL (e.g., https://example.com/publisher)." }`;
    expect(parseJsonc(raw)).toEqual({
      description: "a full URL (e.g., https://example.com/publisher).",
    });
  });

  it("still strips real line comments", () => {
    expect(parseJsonc(`{\n  // a note\n  "a": 1\n}`)).toEqual({ a: 1 });
  });

  it("strips block comments", () => {
    expect(parseJsonc(`{ /* a note */ "a": 1 }`)).toEqual({ a: 1 });
  });

  it("strips trailing commas", () => {
    expect(parseJsonc(`{ "a": 1, "b": [1, 2,], }`)).toEqual({ a: 1, b: [1, 2] });
  });

  it("leaves a comma inside a string alone, even before a brace", () => {
    expect(parseJsonc(`{ "note": "foo, }" }`)).toEqual({ note: "foo, }" });
  });

  it("does not mistake an escaped quote for the end of a string", () => {
    expect(parseJsonc(`{ "note": "he said \\" // not a comment" }`)).toEqual({
      note: 'he said " // not a comment',
    });
  });

  it("reads a file that mixes real comments with a URL", () => {
    const raw = `{
      // the component key
      "$componentKey": "Banner",
      "properties": { "href": { "default": "https://example.com/x" } },
    }`;
    expect(parseJsonc(raw)).toEqual({
      $componentKey: "Banner",
      properties: { href: { default: "https://example.com/x" } },
    });
  });
});

describe("localComponentSchemas", () => {
  it("parseia jsonc com comentario e virgula sobrando", () => {
    const repo = repoWithComponents({
      "cms_component__bannerfull.jsonc": `{
        // a comment that would break JSON.parse
        "$componentKey": "BannerFull",
        "required": ["title"],
        "properties": {
          "title": { "type": "string", },
          "overlay": { "type": "boolean", },
        },
      }`,
    });
    const schemas = localComponentSchemas(repo);
    expect(schemas.BannerFull).toEqual({ properties: ["title", "overlay"], required: ["title"] });
  });

  it("devolve vazio quando a pasta de componentes nao existe", () => {
    expect(localComponentSchemas(mkdtempSync(join(tmpdir(), "parity-empty-")))).toEqual({});
  });

  it("pula arquivo malformado sem quebrar os outros", () => {
    const repo = repoWithComponents({
      "cms_component__broken.jsonc": "{ not json at all",
      "cms_component__ok.jsonc": `{ "$componentKey": "Ok", "properties": { "x": {} } }`,
    });
    expect(Object.keys(localComponentSchemas(repo))).toEqual(["Ok"]);
  });
});

describe("publishedComponentSchemas", () => {
  it("le properties/required direto do anyOf publicado", () => {
    const schemas = publishedComponentSchemas(published("BannerFull", ["title"], ["title"]));
    expect(schemas.BannerFull).toEqual({ properties: ["title"], required: ["title"] });
  });
});

describe("propertyDrift", () => {
  it("acusa propriedade nova no repo que a conta ainda nao tem — #344", () => {
    const repo = repoWithComponents({
      "cms_component__bannerfull.jsonc": `{
        "$componentKey": "BannerFull",
        "properties": { "title": {}, "overlay": {} },
      }`,
    });
    const drift = propertyDrift({ landingPage: published("BannerFull", ["title"]) }, repo);
    expect(drift).toEqual([
      {
        contentType: "landingPage",
        componentKey: "BannerFull",
        missingProps: ["overlay"],
        newlyRequiredProps: [],
      },
    ]);
  });

  it("acusa prop que virou obrigatoria no repo mas e opcional na conta — entries antigas quebram", () => {
    const repo = repoWithComponents({
      "cms_component__electroluxservices.jsonc": `{
        "$componentKey": "ElectroluxServices",
        "properties": { "variant": {} },
        "required": ["variant"],
      }`,
    });
    const drift = propertyDrift(
      { landingPage: published("ElectroluxServices", ["variant"], []) },
      repo,
    );
    expect(drift).toEqual([
      {
        contentType: "landingPage",
        componentKey: "ElectroluxServices",
        missingProps: [],
        newlyRequiredProps: ["variant"],
      },
    ]);
  });

  it("fica quieto quando repo e conta batem", () => {
    const repo = repoWithComponents({
      "cms_component__x.jsonc": `{ "$componentKey": "X", "properties": { "a": {} }, "required": ["a"] }`,
    });
    expect(propertyDrift({ landingPage: published("X", ["a"], ["a"]) }, repo)).toEqual([]);
  });

  it("ignora componente que o content type nem publica — schemaDrift ja cobre isso", () => {
    const repo = repoWithComponents({
      "cms_component__notpublished.jsonc": `{ "$componentKey": "NotPublished", "properties": { "a": {} } }`,
    });
    expect(propertyDrift({ landingPage: published("Other", ["a"]) }, repo)).toEqual([]);
  });
});

describe("suggestNextSchemaVersion", () => {
  it("sugere 1.0.0 quando nao ha nada publicado", () => {
    expect(suggestNextSchemaVersion([])).toBe("1.0.0");
  });

  it("sobe o minor da maior versao publicada, zerando o patch", () => {
    expect(suggestNextSchemaVersion([{ version: "1.2.3" }, { version: "1.5.0" }])).toBe("1.6.0");
  });

  it("ignora a prerelease tag na comparacao", () => {
    expect(suggestNextSchemaVersion([{ version: "2.0.0-beta.1" }])).toBe("2.1.0");
  });

  it("usa major/minor/patch quando a linha nao tem a string de versao", () => {
    expect(suggestNextSchemaVersion([{ major: 3, minor: 1, patch: 0 }])).toBe("3.2.0");
  });
});

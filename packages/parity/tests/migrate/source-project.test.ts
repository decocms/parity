import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifyImports,
  extractPropsBlock,
  readDecoPages,
  readSourceProject,
} from "../../src/migrate/sources/project.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("extractPropsBlock", () => {
  it("extracts an exported interface verbatim", () => {
    const src = `import x from "y";\nexport interface Props {\n  title: string;\n}\nexport default function C() {}`;
    const { block, truncated } = extractPropsBlock(src);
    expect(block).toBe("export interface Props {\n  title: string;\n}");
    expect(truncated).toBe(false);
  });

  // A regex to the first `}` truncates every schema with a nested object — which
  // is every non-trivial deco section — and the result LOOKS complete, so the
  // porter silently designs the missing half itself.
  it("brace-counts through nested objects", () => {
    const src =
      "export interface Props {\n  banner: { src: string; alt: string };\n  items: Array<{ a: number }>;\n}\n";
    expect(extractPropsBlock(src).block).toContain("items");
    expect(extractPropsBlock(src).block?.trimEnd().endsWith("}")).toBe(true);
  });

  it("handles a type alias as well as an interface", () => {
    expect(extractPropsBlock("export type Props = {\n a: 1\n}\n").block).toContain("export type Props");
  });

  it("returns null when there is no exported Props", () => {
    expect(extractPropsBlock("export interface Other { a: string }").block).toBeNull();
    expect(extractPropsBlock("const Props = 1;").block).toBeNull();
  });

  it("flags a block cut at the cap instead of pretending it is whole", () => {
    const big = `export interface Props {\n${"  field: string;\n".repeat(500)}}\n`;
    const { block, truncated } = extractPropsBlock(big);
    expect(truncated).toBe(true);
    expect(block?.length).toBeLessThanOrEqual(4000);
  });

  it("flags unbalanced braces rather than scanning to EOF silently", () => {
    const { block, truncated } = extractPropsBlock("export interface Props {\n a: string;\n");
    expect(block).toContain("a: string");
    expect(truncated).toBe(true);
  });
});

describe("classifyImports", () => {
  it("resolves relative imports against the importing file's directory", () => {
    const { imports } = classifyImports(
      `import A from "./parts/A.tsx";\nimport B from "../shared/B.ts";`,
      "sections/Header/Header.tsx",
    );
    expect(imports).toEqual(["sections/Header/parts/A.tsx", "sections/shared/B.ts"]);
  });

  it("maps deco's local aliases to repo-relative paths", () => {
    const { imports } = classifyImports(
      `import x from "$store/components/ui/Icon.tsx";\nimport y from "site/sdk/cart.ts";`,
      "sections/A.tsx",
    );
    expect(imports).toEqual(["components/ui/Icon.tsx", "sdk/cart.ts"]);
  });

  // Framework and package specifiers are replaced by the target, not ported, so
  // mixing them into the follow-these list sends a porter reading node_modules.
  it("keeps package and framework specifiers out of the local list", () => {
    const { imports, externalImports } = classifyImports(
      `import { h } from "preact";\nimport { useSignal } from "@preact/signals";\nimport A from "./A.tsx";`,
      "sections/A.tsx",
    );
    expect(imports).toEqual(["sections/A.tsx"]);
    expect(externalImports).toEqual(["@preact/signals", "preact"]);
  });

  it("catches side-effect imports and dedupes", () => {
    const { imports } = classifyImports(
      `import "./styles.css";\nimport A from "./styles.css";`,
      "sections/A.tsx",
    );
    expect(imports).toEqual(["sections/styles.css"]);
  });
});

describe("readDecoPages", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const write = (rel: string, body: unknown) => {
    const p = join(tmp.path, rel);
    mkdirSync(resolve(p, ".."), { recursive: true });
    writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  };

  beforeEach(() => {
    tmp = makeTmpDir("parity-source-project-");
  });
  afterEach(() => tmp.cleanup());

  it("returns nothing when the repo has no decofiles", () => {
    expect(readDecoPages(tmp.path)).toEqual({ pages: [], total: 0 });
  });

  it("reads a page's section order and prop keys", () => {
    write(".deco/blocks/pages-Home-home.json", {
      name: "Home",
      path: "/",
      sections: [
        { __resolveType: "site/sections/Header.tsx", logo: "x", nav: [] },
        { __resolveType: "site/sections/Hero.tsx", title: "t" },
      ],
    });
    const { pages, total } = readDecoPages(tmp.path);
    expect(total).toBe(1);
    expect(pages[0]?.path).toBe("/");
    expect(pages[0]?.sections.map((s) => s.type)).toEqual([
      "site/sections/Header.tsx",
      "site/sections/Hero.tsx",
    ]);
    expect(pages[0]?.sections[0]?.propKeys).toEqual(["logo", "nav"]);
  });

  // Prop VALUES are the client's content and run to megabytes; keys are what a
  // porter needs so the translated schema has somewhere to put them. The values
  // move separately, via `parity cms`.
  it("records prop keys, never prop values", () => {
    write(".deco/blocks/pages-A-a.json", {
      name: "A",
      path: "/a",
      sections: [{ __resolveType: "S", secret: "a very long content string" }],
    });
    expect(JSON.stringify(readDecoPages(tmp.path))).not.toContain("very long content");
  });

  it("skips non-page blocks and malformed files", () => {
    write(".deco/blocks/Header-x.json", { name: "Header" });
    write(".deco/blocks/pages-Broken-b.json", "{ not json");
    write(".deco/blocks/pages-NoSections-c.json", { name: "C", path: "/c" });
    expect(readDecoPages(tmp.path).pages).toEqual([]);
  });

  it("caps pages and sections, and says when it did", () => {
    for (let i = 0; i < 70; i++) {
      write(`.deco/blocks/pages-P${i}-p${i}.json`, {
        name: `P${i}`,
        path: `/p${i}`,
        sections: Array.from({ length: 50 }, () => ({ __resolveType: "S" })),
      });
    }
    const { pages, total } = readDecoPages(tmp.path);
    expect(total).toBe(70);
    expect(pages).toHaveLength(60);
    expect(pages[0]?.sections).toHaveLength(40);
    expect(pages[0]?.sectionsTruncated).toBe(true);
  });
});

describe("readSourceProject", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const write = (rel: string, body: string) => {
    const p = join(tmp.path, rel);
    mkdirSync(resolve(p, ".."), { recursive: true });
    writeFileSync(p, body);
  };

  beforeEach(() => {
    tmp = makeTmpDir("parity-source-project-");
  });
  afterEach(() => tmp.cleanup());

  it("pairs detail to the inventory it was given, not to a fresh scan", () => {
    write("sections/Hero.tsx", `export interface Props { title: string }\nimport A from "./A.tsx";`);
    write("sections/Unlisted.tsx", "export interface Props { x: 1 }");
    const p = readSourceProject(tmp.path, [{ name: "Hero", file: "sections/Hero.tsx" }]);
    expect(Object.keys(p.components)).toEqual(["Hero"]);
    expect(p.components.Hero?.propsBlock).toContain("title");
    expect(p.components.Hero?.imports).toEqual(["sections/A.tsx"]);
  });

  it("skips inventory rows with no file, and files that cannot be read", () => {
    const p = readSourceProject(tmp.path, [
      { name: "LiveOnly", file: null },
      { name: "Gone", file: "sections/Gone.tsx" },
    ]);
    expect(p.components).toEqual({});
    expect(p.totals.components).toBe(0);
  });

  it("finds the real token files and says to translate them", () => {
    write("tailwind.config.ts", "export default {}");
    write("tailwind.css", ":root{}");
    const p = readSourceProject(tmp.path, []);
    expect(p.tokenFiles).toEqual(["tailwind.config.ts", "tailwind.css"]);
    expect(p.notes.join(" ")).toContain("rather than the theme elected from the capture");
  });

  it("says the Props block IS the CMS schema, so it is translated not redesigned", () => {
    write("sections/A.tsx", "export interface Props { a: string }");
    const p = readSourceProject(tmp.path, [{ name: "A", file: "sections/A.tsx" }]);
    expect(p.notes.join(" ")).toContain("do not redesign");
  });

  it("counts pages before the cap, so a truncated read cannot read as complete", () => {
    for (let i = 0; i < 65; i++) {
      write(
        `.deco/blocks/pages-P${i}-p${i}.json`,
        JSON.stringify({ name: `P${i}`, path: `/p${i}`, sections: [] }),
      );
    }
    const p = readSourceProject(tmp.path, []);
    expect(p.totals.pages).toBe(65);
    expect(p.pages).toHaveLength(60);
    expect(p.notes.join(" ")).toContain("absence here is not proof");
  });
});

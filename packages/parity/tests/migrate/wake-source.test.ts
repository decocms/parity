import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectSource, getSource, SOURCE_KINDS } from "../../src/migrate/sources/index.ts";
import { scribanCalls, wake } from "../../src/migrate/sources/wake.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("parity-wake-");
});
afterEach(() => tmp.cleanup());

function write(rel: string, content: string): void {
  const abs = join(tmp.path, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

const SETTINGS = {
  components_registry: [
    {
      component: "promo_bar",
      scope: "global",
      props: { text: { type: "text", label: "Text" } },
    },
    {
      component: "hero_carousel",
      scope: "page",
      props: { slides: { type: "array", props: { image: { type: "image" } } } },
    },
  ],
  layout: {
    home: {
      sections: [
        {
          component: "hero_carousel",
          values: { slides: [{ image: { value: "https://cdn.example/a.webp" } }] },
        },
      ],
    },
    global: {
      sections: [{ component: "promo_bar", values: { text: { value: "Free shipping" } } }],
    },
    "collection/summer": { sections: [{ component: "hero_carousel", values: { slides: [] } }] },
  },
};

/** The smallest tree Wake's CLI would upload, plus one of each moving part. */
function writeTheme(opts: { bom?: boolean } = {}): void {
  write("Configs/settings.json", `${opts.bom ? "﻿" : ""}${JSON.stringify(SETTINGS)}`);
  write("Queries/home.graphql", "query { shop { name } }");
  write("Queries/product.graphql", "query { product { name } }");
  write(
    "Pages/home.html",
    `{{ site_editor }}
<html><head>{{ head store: store }}</head>
<body>{{ header }}<main>{{ title }}</main>{{ footer }}</body></html>`,
  );
  write(
    "Pages/product.html",
    "<html><head>{{ head store: store }}</head><body>{{ header }}{{ product_view product: data.product }}{{ footer }}</body></html>",
  );
  write("Pages/search.html", "<html><body>{{ header }}{{ footer }}</body></html>");
  write(
    "Pages/checkout/checkout.html",
    "<html><body>{{ header_checkout }}{{ head store: store }}</body></html>",
  );
  write("Components/head.html", "<title>{{ store.store_name }}</title>");
  write("Components/header.html", "<header>{{ navbar items: menu }}{{ mini_cart }}</header>");
  write("Components/emails/header.html", "<table>e-mail header</table>");
  write("Components/navbar.html", "<nav></nav>");
  write("Components/mini_cart.html", "<aside></aside>");
  write("Components/footer.html", "<footer></footer>");
  write("Components/header_checkout.html", "<header></header>");
  write("Components/product/product_view.html", "{{ spot p: product }}");
  write("Components/spot.html", "<div></div>");
  write("Components/home/hero_carousel.html", "<section>{{ spot p: x }}</section>");
  write("Components/promo_bar.html", "<div></div>");
  write("Components/site-editor/site_editor.html", "{{ site_editor_components section: s }}");
  write("Components/site-editor/site_editor_components.html", "{{ hero_carousel values: v }}");
  write("Snippets/mini_cart_snippet.html", "{{ spot p: item }}");
  write("tailwind.config.js", "module.exports = {}");
}

describe("scribanCalls", () => {
  it("reads a call with named args, with no args, and inside trim markers", () => {
    expect(
      scribanCalls(
        '{{ banner values: v priority: true }}{{ footer }}{{- spot "x" -}}{{~ navbar ~}}',
      ),
    ).toEqual(["banner", "footer", "spot", "navbar"]);
  });

  it("skips assignments, member access, pipes and keywords", () => {
    const src = `{{ priority = true }}{{ store.urls.base }}{{ name | string.upcase }}
      {{ if x }}{{ else }}{{ end }}{{ for p in products }}{{ when "a" }}{{ data?.x }}{{ list[0] }}`;
    expect(scribanCalls(src)).toEqual([]);
  });

  // A component call inside a multi-line code block is still a call; missing it
  // drops an edge from the import graph with nothing to show it was there.
  it("splits a multi-line block into statements and skips # comments", () => {
    const src = `{{
      # the banner, unless hidden
      if show
        banner values: v
      end
      x = 1; footer
    }}`;
    expect(scribanCalls(src)).toEqual(["banner", "footer"]);
  });
});

describe("wake.detect", () => {
  it("matches Wake's theme layout", () => {
    writeTheme();
    expect(wake.detect(tmp.path)).toBe(true);
    expect(detectSource(tmp.path).kind).toBe("wake");
  });

  it("rejects a tree that has Pages/ and Components/ but no Configs/settings.json", () => {
    write("Pages/home.html", "");
    write("Components/header.html", "");
    write("Queries/home.graphql", "");
    expect(wake.detect(tmp.path)).toBe(false);
    expect(detectSource(tmp.path).kind).toBe("live-only");
  });

  it("is selectable as --source-kind wake", () => {
    expect(SOURCE_KINDS).toContain("wake");
    expect(getSource("wake")).toBe(wake);
  });
});

describe("wake.inventory", () => {
  it("lists registry sections, page-called components and snippets", () => {
    writeTheme();
    const inv = wake.inventory(tmp.path);
    const rows = Object.fromEntries(inv.components.map((c) => [c.name, c]));

    expect(inv.components.map((c) => c.name)).toEqual([
      // registry, in registry order
      "promo_bar",
      "hero_carousel",
      // called from Pages/, sorted
      "footer",
      "head",
      "header",
      "header_checkout",
      "product_view",
      // Snippets/
      "mini_cart_snippet",
    ]);
    expect(rows.promo_bar).toMatchObject({ role: "section", scope: "global" });
    expect(rows.hero_carousel).toMatchObject({
      role: "section",
      scope: "page",
      file: "Components/home/hero_carousel.html",
    });
    // Called by every storefront page → global, whatever its name.
    expect(rows.head?.scope).toBe("global");
    // Called by one page of three → page.
    expect(rows.product_view?.scope).toBe("page");
    // The e-mail partial shares the basename; the storefront file must win.
    expect(rows.header?.file).toBe("Components/header.html");
    expect(rows.mini_cart_snippet).toMatchObject({
      file: "Snippets/mini_cart_snippet.html",
      scope: "page",
    });
  });

  // The dispatcher is the site editor's own plumbing; a row for it is work
  // nobody can finish, and `{{ title }}` is a variable, not a component.
  it("does not list the site-editor dispatcher or names with no component file", () => {
    writeTheme();
    const names = wake.inventory(tmp.path).components.map((c) => c.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain("site_editor");
    expect(names).not.toContain("site_editor_components");
    expect(names).not.toContain("title");
  });

  it("says out loud which templates are Wake-hosted checkout/account/login flows", () => {
    writeTheme();
    const notes = wake.inventory(tmp.path).notes.join("\n");
    expect(notes).toContain("checkout/checkout.html");
    expect(notes).toMatch(/proxies them to Wake or rebuilds them/);
  });

  it("still inventories templates when settings.json is unreadable", () => {
    writeTheme();
    write("Configs/settings.json", "{ not json");
    const names = wake.inventory(tmp.path).components.map((c) => c.name);
    expect(names).toContain("header");
    expect(names).not.toContain("promo_bar");
    // Without the note a corrupt file reads as "never used the site editor".
    const note = /Configs\/settings\.json unreadable: .+; site-editor schema and pages not read/;
    const inv = wake.inventory(tmp.path);
    expect(inv.notes.join("\n")).toMatch(note);
    const project = wake.readProject?.(tmp.path, inv.components);
    expect(project?.notes.join("\n")).toMatch(note);
  });

  // A dangling symlink is listed by the directory walk but cannot be read.
  it("notes a page template it cannot read instead of dropping its calls silently", () => {
    writeTheme();
    symlinkSync(join(tmp.path, "missing.html"), join(tmp.path, "Pages/broken.html"));
    const notes = wake.inventory(tmp.path).notes.join("\n");
    expect(notes).toMatch(/1 page template\(s\) could not be read.*broken\.html/);
  });

  it("lists a component file it cannot read instead of dropping it", () => {
    writeTheme();
    const project = wake.readProject?.(tmp.path, [
      { name: "ghost", file: "Components/ghost.html" },
      { name: "header", file: "Components/header.html" },
    ]);
    expect(project?.components.ghost).toBeUndefined();
    expect(project?.components.header).toBeDefined();
    expect(project?.notes.join("\n")).toMatch(
      /1 component file\(s\) could not be read.*Components\/ghost\.html/,
    );
  });
});

describe("wake.readProject", () => {
  it("reads the registry schema, the call graph and the site-editor layout through a BOM", () => {
    writeTheme({ bom: true });
    const inv = wake.inventory(tmp.path);
    const project = wake.readProject?.(tmp.path, inv.components);
    if (!project) throw new Error("wake must supply readProject");

    expect(project.components.hero_carousel?.propsBlock).toContain('"slides"');
    expect(project.components.header?.propsBlock).toBeNull();
    expect(project.components.header?.imports).toEqual([
      "Components/navbar.html",
      "Components/mini_cart.html",
    ]);
    expect(project.components.product_view?.imports).toEqual(["Components/spot.html"]);
    expect(project.tokenFiles).toEqual(["tailwind.config.js"]);

    expect(project.pages.map((p) => [p.path, p.name])).toEqual([
      ["/", "home"],
      ["*", "global"],
      ["/collection/summer", "collection/summer"],
    ]);
    expect(project.pages[0]?.sections).toEqual([{ type: "hero_carousel", propKeys: ["slides"] }]);
    expect(project.totals).toEqual({ components: inv.components.length, pages: 3 });
  });

  // Keys, not values: values are the merchant's content (and image URLs).
  it("records layout prop keys without their values", () => {
    writeTheme();
    const project = wake.readProject?.(tmp.path, wake.inventory(tmp.path).components);
    const json = JSON.stringify(project?.pages);
    expect(json).toContain("text");
    expect(json).not.toContain("Free shipping");
    expect(json).not.toContain("cdn.example");
  });

  it("warns that settings.json layout is a development copy", () => {
    writeTheme();
    const project = wake.readProject?.(tmp.path, wake.inventory(tmp.path).components);
    expect(project?.notes.join("\n")).toMatch(/development copy/);
  });
});

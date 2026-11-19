import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { designImportCommand } from "../../src/commands/design.ts";
import { detectSource, findSourceCandidates, getSource, SOURCE_KINDS } from "../../src/migrate/sources/index.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { at, figKiwi, g, pi, solid, zip } from "../design/fixture.ts";

const frame = (id: number, parent: number, name: string, extra = {}) => ({
  guid: g(id),
  parentIndex: pi(parent, "a"),
  type: "FRAME",
  name,
  size: { x: 100, y: 50 },
  transform: at(0, 0),
  fillPaints: [solid(1, 1, 1)],
  ...extra,
});
const node = (id: number, parent: number, type: string, name: string) => ({
  guid: g(id),
  parentIndex: pi(parent, String.fromCharCode(96 + id)),
  type,
  name,
  size: { x: 10, y: 10 },
  transform: at(0, 0),
});

// Home = Header + two Button instances; a Button component set with two variants; one plain component.
const nodes = [
  { guid: g(0), type: "DOCUMENT" },
  { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Pages" },
  { guid: g(2), parentIndex: pi(0, "b"), type: "CANVAS", name: "Library" },
  // Screens are viewport-wide; the board is not, so it is no page unless picked.
  frame(10, 1, "Home", { size: { x: 1440, y: 900 } }),
  frame(11, 1, "Product Page", { size: { x: 390, y: 844 } }),
  frame(16, 1, "Drafts board", { size: { x: 600, y: 400 } }),
  // The same route at another viewport merges into one page; a working page is skipped.
  frame(17, 1, "mobile/Home", { size: { x: 390, y: 844 } }),
  { guid: g(3), parentIndex: pi(0, "c"), type: "CANVAS", name: "Drafts" },
  frame(30, 3, "Old home", { size: { x: 1440, y: 900 } }),
  node(12, 10, "INSTANCE", "Header"),
  node(13, 10, "INSTANCE", "Button"),
  node(14, 10, "INSTANCE", "Button"),
  node(15, 11, "INSTANCE", "Button"),
  frame(20, 2, "Button"),
  node(21, 20, "SYMBOL", "Size=S"),
  node(22, 20, "SYMBOL", "Size=L"),
  node(23, 2, "SYMBOL", "Header"),
];

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("parity-figma-src-");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

const importInto = async () => {
  const src = join(tmp.path, "in.fig");
  writeFileSync(src, zip({ "canvas.fig": figKiwi(nodes) }));
  expect(await designImportCommand(src, { dir: join(tmp.path, ".parity") })).toBe(0);
};

describe("figma source", () => {
  it("is registered, and detected only on a .parity dir pointed at directly", async () => {
    expect(SOURCE_KINDS).toContain("figma");
    expect(getSource("figma")?.kind).toBe("figma");
    expect(detectSource(tmp.path).kind).toBe("live-only");
    await importInto();
    // migrate --source <target>/.parity
    expect(detectSource(join(tmp.path, ".parity")).kind).toBe("figma");
    // A repo staging its design under .parity/ is a migration TARGET: the source hunt must not
    // score it as a figma source (find.ts gives a detected kind +5).
    expect(detectSource(tmp.path).kind).toBe("live-only");
    // ...while the pipeline's explicit `--source <target> --source-kind figma` still reads it.
    const s = getSource("figma")!;
    expect(s.inventory(tmp.path).components.length).toBeGreaterThan(0);
    expect(s.readProject!(tmp.path, s.inventory(tmp.path).components).pages.length).toBeGreaterThan(0);
  });

  it("the source hunt does not score the migration's own target as a figma source", async () => {
    const target = join(tmp.path, "acme");
    mkdirSync(target);
    const src = join(tmp.path, "in.fig");
    writeFileSync(src, zip({ "canvas.fig": figKiwi(nodes) }));
    expect(await designImportCommand(src, { dir: join(target, ".parity") })).toBe(0);
    const r = findSourceCandidates({ url: "https://acme.example", roots: [tmp.path] });
    const self = r.candidates.find((c) => c.dir === target);
    expect(self).toBeDefined(); // a floor: the hunt did look at the target
    expect(self?.kind).toBe("live-only");
    expect(self?.why).not.toContain("detected as");
  });

  it("folds variants into their set in the inventory", async () => {
    await importInto();
    const inv = getSource("figma")!.inventory(tmp.path);
    // Expected from the fixture: Button (2 variants -> 1 row) + Header; the set frame is not a component.
    expect(inv.components.map((c) => c.name).sort()).toEqual(["Button", "Header"]);
    expect(inv.components.find((c) => c.name === "Header")?.scope).toBe("global");
    expect(inv.notes.join(" ")).toContain("Button (2 variants)");
  });

  it("reads frames as pages with their instance names", async () => {
    await importInto();
    const s = getSource("figma")!;
    const inv = s.inventory(tmp.path);
    const project = s.readProject!(tmp.path, inv.components);
    expect(project.pages.map((p) => p.path)).toEqual(["/", "/product-page"]);
    expect(project.pages[0]?.sections.map((x) => x.type)).toEqual(["Header", "Button"]);
    expect(project.pages[1]?.sections.map((x) => x.type)).toEqual(["Button"]);
    expect(project.totals).toEqual({ components: 2, pages: 2 });
  });

  it("leaves non-viewport frames out, says how many, and honours an explicit pick", async () => {
    await importInto();
    const s = getSource("figma")!;
    const inv = s.inventory(tmp.path);
    const auto = s.readProject!(tmp.path, inv.components);
    expect(auto.pages.map((p) => p.name)).not.toContain("Drafts board");
    expect(auto.pages.map((p) => p.name)).not.toContain("Old home");
    expect(auto.pages.filter((p) => p.path === "/")).toHaveLength(1); // "Home" + "mobile/Home"
    expect(auto.notes.join(" ")).toMatch(/3 screen frame\(s\) read as 2 page\(s\)/);
    expect(auto.notes.join(" ")).toMatch(/2 frame\(s\) left out — on working pages/);
    // The intake's pick wins over the heuristic, in both directions.
    writeFileSync(
      join(tmp.path, ".parity", "intake.json"),
      JSON.stringify({ source: { design: { file: "x.fig", frames: ["0:16"] } } }),
    );
    const picked = s.readProject!(tmp.path, inv.components);
    expect(picked.pages.map((p) => p.name)).toEqual(["Drafts board"]);
    expect(picked.notes.join(" ")).toMatch(/4 frame\(s\) left out — not in source.design.frames/);
    // A frame picked by NAME (the intake schema allows ids or names) is picked too.
    writeFileSync(
      join(tmp.path, ".parity", "intake.json"),
      JSON.stringify({ source: { design: { file: "x.fig", frames: ["Drafts board", "0:11"] } } }),
    );
    const byName = s.readProject!(tmp.path, inv.components);
    expect(byName.pages.map((p) => p.name).sort()).toEqual(["Drafts board", "Product Page"]);
  });

  it("routes drop the viewport prefix and accents, keeping the path's segments", () => {
    // The adapter reads only index.json, so the case is written there directly.
    const d = join(tmp.path, ".parity", "design");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "source.fig"), "");
    const frame = (id: string, name: string) => ({ id, name, width: 1440, height: 900 });
    writeFileSync(
      join(d, "index.json"),
      JSON.stringify({
        pages: [{ id: "0:1", name: "Pages", frames: [frame("1:1", "desktop/Promoções"), frame("1:2", "mobile/Lojas/São Paulo")] }],
        components: [],
      }),
    );
    const s = getSource("figma")!;
    const paths = s.readProject!(tmp.path, s.inventory(tmp.path).components).pages.map((p) => p.path);
    expect(paths).toEqual(["/promocoes", "/lojas/sao-paulo"]);
  });

  it("an empty read says so instead of an empty inventory that looks complete", () => {
    const inv = getSource("figma")!.inventory(tmp.path);
    expect(inv.components).toEqual([]);
    expect(inv.notes[0]).toMatch(/run `parity design import`/);
  });
});

describe("parity design plan", () => {
  it("writes the plan from the design: components, pages with their instances, decisions kept", async () => {
    const { designPlanCommand } = await import("../../src/commands/design.ts");
    const { loadPlan, savePlan } = await import("../../src/migrate/plan.ts");
    await importInto();
    const dir = join(tmp.path, ".parity");
    expect(designPlanCommand({ dir })).toBe(0);
    const plan = loadPlan(dir);
    expect(plan?.components.map((c) => c.name).sort()).toEqual(["Button", "Header"]);
    expect(plan?.pages.map((p) => [p.path, p.components])).toEqual([
      ["/", ["Header", "Button"]],
      ["/product-page", ["Button"]],
    ]);
    // A decision survives a re-plan.
    const edited = plan!;
    edited.components.find((c) => c.name === "Button")!.status = "done";
    savePlan(dir, edited);
    expect(designPlanCommand({ dir })).toBe(0);
    expect(loadPlan(dir)?.components.find((c) => c.name === "Button")?.status).toBe("done");
  });

  it("no design imported is an error, not an empty plan", async () => {
    const { designPlanCommand } = await import("../../src/commands/design.ts");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(designPlanCommand({ dir: join(tmp.path, ".parity") })).toBe(1);
  });
});

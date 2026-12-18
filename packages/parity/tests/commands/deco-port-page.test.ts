import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CheckProblem,
  type CheckReport,
  type Json,
  isPrunedVariant,
  parsePath,
  portPage,
  portPageCommand,
  runDecoCheck,
  tidy,
  unset,
} from "../../src/commands/deco-port-page.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const LAZY = "website/sections/Rendering/Lazy.tsx";
const PAGE = "pages-Home-1.json";
const PAGE_REL = `.deco/blocks/${PAGE}`;

// A generic site, not a client's: a page, a named header that references a named menu, an unreferenced footer.
const sourceBlocks: Record<string, Json> = {
  [PAGE]: {
    __resolveType: "website/pages/Page.tsx",
    name: "Home",
    path: "/",
    sections: [
      { __resolveType: LAZY, section: { __resolveType: "Header - Desktop" } },
      {
        __resolveType: "site/sections/Hero.tsx",
        title: "Welcome",
        subtitle: { "0": "H", "1": "i" },
        legacyFlag: true,
      },
      {
        __resolveType: LAZY,
        section: {
          __resolveType: "site/sections/Shelf.tsx",
          products: {
            __resolveType: "vtex/loaders/intelligentSearch/productList.ts",
            ids: [null],
            count: 4,
          },
        },
      },
    ],
  },
  "Header%20-%20Desktop.json": {
    __resolveType: "site/sections/Header.tsx",
    logo: "/logo.svg",
    menu: { __resolveType: "Menu" },
  },
  "Menu.json": {
    __resolveType: "site/sections/Menu.tsx",
    items: [
      { __resolveType: LAZY, section: { __resolveType: "site/sections/Link.tsx", href: "/a" } },
    ],
  },
  "Footer.json": { __resolveType: "site/sections/Footer.tsx", text: "bye" },
};

const tmps: { cleanup: () => void }[] = [];
afterEach(() => {
  for (const t of tmps.splice(0)) t.cleanup();
});
function tree(blocks: Record<string, Json> = sourceBlocks) {
  const a = makeTmpDir("port-src-");
  const b = makeTmpDir("port-tgt-");
  tmps.push(a, b);
  mkdirSync(join(a.path, ".deco", "blocks"), { recursive: true });
  for (const [f, v] of Object.entries(blocks))
    writeFileSync(join(a.path, ".deco", "blocks", f), JSON.stringify(v, null, 2));
  return {
    src: a.path,
    tgt: b.path,
    read: (f: string) =>
      JSON.parse(readFileSync(join(b.path, ".deco", "blocks", f), "utf8")) as any,
  };
}

/** A `deco check` that finds the given problems on its first call and none after (they were pruned). */
function checkStub(first: CheckProblem[]) {
  let calls = 0;
  return {
    runCheck: (): CheckReport => ({ problems: calls++ === 0 ? first : [] }),
    calls: () => calls,
  };
}
const unknown = (path: string, file = PAGE_REL): CheckProblem => ({
  file,
  path,
  message: "unknown field",
  severity: "error",
});

describe("tidy", () => {
  const run = (v: Json, dropNullIds = false, keepNullIds = false) => {
    const ctx = {
      file: "f.json",
      dropNullIds,
      keepNullIds,
      changes: [] as any[],
      refs: new Set<string>(),
    };
    return { out: tidy(v, "", ctx), changes: ctx.changes, refs: ctx.refs };
  };

  it("unwraps nested Lazy wrappers and keeps the paths deco check will print", () => {
    const { out, changes } = run({
      sections: [
        {
          __resolveType: LAZY,
          section: { __resolveType: LAZY, section: { __resolveType: "x.tsx" } },
        },
      ],
    });
    expect(out).toEqual({ sections: [{ __resolveType: "x.tsx" }] });
    expect(changes.map((c) => [c.kind, c.path])).toEqual([
      ["lazy-unwrapped", "sections[0]"],
      ["lazy-unwrapped", "sections[0]"],
    ]);
  });

  it("a Lazy with no section is left and flagged, not guessed at", () => {
    const { out, changes } = run({ a: { __resolveType: LAZY } });
    expect(out).toEqual({ a: { __resolveType: LAZY } });
    expect(changes[0]?.kind).toBe("lazy-without-section");
  });

  const WR = (n: string) => `website/sections/Rendering/${n}.tsx`;
  it("SingleDeferred and Deferred unwrap too; in a list a Deferred gives way to ALL its sections", () => {
    const { out, changes } = run({
      sections: [
        {
          __resolveType: WR("SingleDeferred"),
          section: { __resolveType: "a.tsx" },
          loading: "lazy",
        },
        {
          __resolveType: WR("Deferred"),
          sections: [{ __resolveType: "b.tsx" }, "junk", { __resolveType: "c.tsx" }],
        },
        { __resolveType: "d.tsx" },
      ],
    });
    expect(out).toEqual({
      sections: [
        { __resolveType: "a.tsx" },
        { __resolveType: "b.tsx" },
        { __resolveType: "c.tsx" },
        { __resolveType: "d.tsx" },
      ],
    });
    expect(changes.filter((c) => c.kind === "lazy-unwrapped")).toHaveLength(2);
  });

  it("outside a list a Deferred holding two sections stays and is flagged; holding one it unwraps", () => {
    const two = run({
      x: {
        __resolveType: WR("Deferred"),
        sections: [{ __resolveType: "a.tsx" }, { __resolveType: "b.tsx" }],
      },
    });
    expect(two.changes.map((c) => c.kind)).toEqual(["lazy-without-section"]);
    expect((two.out as any).x.__resolveType).toBe(WR("Deferred"));
    expect(
      run({ x: { __resolveType: WR("Deferred"), sections: [{ __resolveType: "a.tsx" }] } }).out,
    ).toEqual({ x: { __resolveType: "a.tsx" } });
  });

  it("does not touch a section that merely has a similar name", () => {
    const v = {
      __resolveType: "site/sections/Rendering/Lazy.tsx",
      section: { __resolveType: "a.tsx" },
    };
    expect(run({ s: [v] }).out).toEqual({ s: [v] });
  });

  it.each([
    ["website/flags/multivariate/image.ts", "website/flags/multivariate.ts"],
    ["website/flags/multivariate/message.ts", "website/flags/multivariate.ts"],
    ["website/flags/multivariate/page.ts", "website/flags/multivariate.ts"],
    ["$live/flags/multivariate.ts", "website/flags/multivariate.ts"],
    ["$live/matchers/MatchAlways.ts", "website/matchers/always.ts"],
  ])("renames the legacy type %s", (from, to) => {
    const { out, changes } = run({
      flag: { __resolveType: from, variants: [{ value: { __resolveType: from } }] },
    });
    expect(JSON.stringify(out)).not.toContain(from);
    expect((out as any).flag.__resolveType).toBe(to);
    expect(changes.filter((c) => c.kind === "type-renamed")).toHaveLength(2);
    expect(changes.some((c) => c.kind === "date-matcher")).toBe(false);
  });

  it.each(["website/matchers/date.ts", "$live/matchers/MatchDate.ts"])(
    "%s becomes `date` and is flagged: v8 has no such block",
    (from) => {
      const { out, changes } = run({ m: { __resolveType: from, start: "x" } });
      expect((out as any).m.__resolveType).toBe("date");
      expect(changes.map((c) => c.kind)).toEqual(["type-renamed", "date-matcher"]);
    },
  );

  it("--keep-null-ids lists ids: [null] as kept, and leaves it in place", () => {
    const { out, changes } = run({ ids: [null] }, false, true);
    expect(out).toEqual({ ids: [null] });
    expect(changes.map((c) => c.kind)).toEqual(["ids-null-kept"]);
  });

  it("rejoins a string spread into numeric keys", () => {
    expect(run({ t: { "0": "a", "1": "b", "2": "c" } }).out).toEqual({ t: "abc" });
  });

  it.each([
    ["one key", { "0": "x" }],
    ["a gap", { "0": "a", "2": "b" }],
    ["a multi-character value", { "0": "ab", "1": "c" }],
    ["a non-string value", { "0": "a", "1": 2 }],
    ["a named key", { "0": "a", "1": "b", title: "t" }],
  ])("false-positive guard: %s is real content, not a spread string", (_n, obj) => {
    expect(run({ t: obj as Json }).out).toEqual({ t: obj });
  });

  it("reports ids: [null] and leaves it; --drop-null-ids empties it", () => {
    const v = { __resolveType: "vtex/loaders/intelligentSearch/productList.ts", ids: [null, "5"] };
    const kept = run(v);
    expect(kept.out).toEqual(v);
    expect(kept.changes[0]).toMatchObject({ kind: "ids-null", path: "ids" });
    expect(kept.changes[0].detail).toContain("productList.ts");
    const dropped = run(v, true);
    expect(dropped.out).toEqual({ ...v, ids: ["5"] });
    expect(dropped.changes[0]?.kind).toBe("ids-null-dropped");
  });

  it("does not touch ids that hold no null", () => {
    expect(run({ ids: ["1", "2"] }).changes).toEqual([]);
  });

  it("collects __resolveType strings, and does not modify its input", () => {
    const input = { __resolveType: "Header", n: { __resolveType: "Menu" } } as Json;
    const copy = JSON.stringify(input);
    expect([...run(input).refs]).toEqual(["Header", "Menu"]);
    expect(JSON.stringify(input)).toBe(copy);
  });
});

describe("parsePath / unset / isPrunedVariant", () => {
  it("parses bracketed key and index forms, and removes such a key", () => {
    expect(parsePath("a[\"my key\"].b[0]['x y']")).toEqual(["a", "my key", "b", 0, "x y"]);
    const v: Json = { a: { "my key": 1, keep: 2 } };
    expect(unset(v, 'a["my key"]')).toBe(true);
    expect(v).toEqual({ a: { keep: 2 } });
  });

  it("parses deco check paths", () => {
    expect(parsePath("sections[2].props.title")).toEqual(["sections", 2, "props", "title"]);
  });
  it("removes an object key and says so when it is not there", () => {
    const j = { sections: [{ a: 1 }, { b: 2, c: 3 }] } as Json;
    expect(unset(j, "sections[1].b")).toBe(true);
    expect(j).toEqual({ sections: [{ a: 1 }, { c: 3 }] });
    expect(unset(j, "sections[1].b")).toBe(false);
    expect(unset(j, "sections[5].x")).toBe(false);
    expect(unset(j, "sections[0]")).toBe(false); // an array item is never deleted
  });
  it("a file with keys removed is a pruned variant; a changed value or a new key is not", () => {
    const fresh = { a: 1, b: { c: 2, d: 3 }, l: [{ x: 1, y: 2 }] } as Json;
    expect(isPrunedVariant(fresh, { a: 1, b: { c: 2 }, l: [{ x: 1 }] })).toBe(true);
    expect(isPrunedVariant(fresh, { a: 9, b: { c: 2, d: 3 }, l: [{ x: 1, y: 2 }] })).toBe(false);
    expect(isPrunedVariant(fresh, { a: 1, z: 1, b: { c: 2, d: 3 }, l: [{ x: 1, y: 2 }] })).toBe(
      false,
    );
    expect(isPrunedVariant(fresh, { a: 1, b: { c: 2, d: 3 }, l: [] })).toBe(false);
  });
});

describe("portPage", () => {
  it("ports the page: unwraps, rejoins, copies referenced blocks by name, prunes unknown fields", () => {
    const t = tree();
    const stub = checkStub([unknown("sections[1].legacyFlag")]);
    const { report, code } = portPage(join(t.src, ".deco", "blocks", PAGE), { into: t.tgt }, stub);

    const page = t.read(PAGE);
    expect(page.sections[0]).toEqual({ __resolveType: "Header - Desktop" });
    expect(page.sections[1]).toEqual({
      __resolveType: "site/sections/Hero.tsx",
      title: "Welcome",
      subtitle: "Hi",
    });
    expect(page.sections[2].__resolveType).toBe("site/sections/Shelf.tsx");
    expect(page.sections[2].products.ids).toEqual([null]); // reported, not rewritten

    expect(report.copied.map((c) => [c.file, c.status])).toEqual([
      [".deco/blocks/Header%20-%20Desktop.json", "copied"],
      [".deco/blocks/Menu.json", "copied"],
    ]);
    expect(existsSync(join(t.tgt, ".deco", "blocks", "Footer.json"))).toBe(false);
    // Hygiene applies to the copied blocks too.
    expect(t.read("Menu.json").items[0]).toEqual({
      __resolveType: "site/sections/Link.tsx",
      href: "/a",
    });

    const kinds = report.changes.map((c) => c.kind);
    expect(kinds.filter((k) => k === "lazy-unwrapped")).toHaveLength(3);
    expect(kinds).toContain("numeric-keys-joined");
    expect(kinds).toContain("unknown-field-removed");
    expect(report.check).toEqual({ source: "deco-check", remaining: 0 });
    expect(stub.calls()).toBe(2); // once to learn the unknown fields, once to confirm after pruning
    expect(code).toBe(1); // ids: [null] is waiting for a decision
  });

  it("exit 0 only when written, checked clean and nothing awaits a decision", () => {
    const t = tree();
    const { code, report } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[1].legacyFlag")]),
    );
    expect(t.read(PAGE).sections[2].products.ids).toEqual([]);
    expect(report.changes.map((c) => c.kind)).toContain("ids-null-dropped");
    expect(code).toBe(0);
  });

  it("is idempotent: a second run over the same schema ends exactly where it was, and says so", () => {
    const t = tree();
    const block = join(t.src, ".deco", "blocks", PAGE);
    portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[1].legacyFlag")]),
    );
    // The real check flags the freshly rewritten file again: the rerun prunes it again, to the same bytes.
    const again = portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[1].legacyFlag")]),
    );
    expect(again.report.page?.status).toBe("unchanged");
    expect(again.report.copied.every((c) => c.status === "unchanged")).toBe(true);
    expect(again.report.changes).toEqual([]); // no "Lazy wrapper removed" narrated for work not done
    expect(again.code).toBe(0);
  });

  it("a key pruned under a stale schema comes back once the schema is fixed", () => {
    const t = tree();
    const block = join(t.src, ".deco", "blocks", PAGE);
    portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[1].legacyFlag")]),
    );
    expect(t.read(PAGE).sections[1]).not.toHaveProperty("legacyFlag");
    // Schema fixed: the check no longer flags it.
    const again = portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      { runCheck: () => ({ problems: [] }) },
    );
    expect(t.read(PAGE).sections[1].legacyFlag).toBe(true);
    expect(again.report.page?.status).toBe("written");
    expect(again.code).toBe(0);
  });

  it("a key the source gained since the last run is ported, not called unchanged", () => {
    const t = tree();
    const block = join(t.src, ".deco", "blocks", PAGE);
    portPage(block, { into: t.tgt, dropNullIds: true }, { runCheck: () => ({ problems: [] }) });
    const grown = structuredClone(sourceBlocks[PAGE]) as any;
    grown.sections[1].tagline = "new";
    writeFileSync(join(t.src, ".deco", "blocks", PAGE), JSON.stringify(grown));
    const again = portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      { runCheck: () => ({ problems: [] }) },
    );
    expect(t.read(PAGE).sections[1].tagline).toBe("new");
    expect(again.report.page?.status).toBe("written");
  });

  it("keeps a different file the target already has, reports the conflict, and never prunes it", () => {
    const t = tree();
    mkdirSync(join(t.tgt, ".deco", "blocks"), { recursive: true });
    const mine = { __resolveType: "site/sections/Menu.tsx", items: ["hand edited"] };
    writeFileSync(join(t.tgt, ".deco", "blocks", "Menu.json"), JSON.stringify(mine));
    const { report, code } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("items", ".deco/blocks/Menu.json")]),
    );
    expect(report.copied.find((c) => c.file.endsWith("Menu.json"))?.status).toBe("conflict");
    expect(t.read("Menu.json")).toEqual(mine);
    expect(report.changes.some((c) => c.kind === "unknown-field-removed")).toBe(false);
    expect(code).toBe(1);
  });

  it("false-positive guard: only error-level `unknown field` problems in files it wrote are pruned", () => {
    const t = tree();
    const { report } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt, dropNullIds: true },
      checkStub([
        { ...unknown("sections[1].title"), severity: "warning" },
        { file: PAGE_REL, path: "sections[1].title", message: "required", severity: "error" },
        unknown("title", ".deco/blocks/Other.json"),
      ]),
    );
    expect(t.read(PAGE).sections[1].title).toBe("Welcome");
    expect(report.changes.some((c) => c.kind === "unknown-field-removed")).toBe(false);
  });

  it("NO CHECK IS NOT A PASS: without deco the run is unchecked and exits 1, however clean the content", () => {
    const t = tree({ [PAGE]: { __resolveType: "website/pages/Page.tsx", sections: [] } });
    const { report, code } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt },
      { runCheck: () => null },
    );
    expect(report.check).toEqual({ source: "unavailable", remaining: null, reason: "no-binary" });
    expect(report.changes).toEqual([]);
    expect(code).toBe(1);
  });

  it("a problem that survives pruning keeps the exit at 1", () => {
    const t = tree();
    let n = 0;
    const runCheck = (): CheckReport => ({
      problems:
        n++ === 0
          ? []
          : [{ file: PAGE_REL, path: "sections[0]", message: "required", severity: "error" }],
    });
    const { report, code } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt, dropNullIds: true },
      { runCheck },
    );
    expect(report.check.remaining).toBe(1);
    expect(code).toBe(1);
  });

  it("--prune-from reads a saved report, and says it did not re-check", () => {
    const t = tree();
    const reportFile = join(t.tgt, "check.json");
    writeFileSync(reportFile, JSON.stringify({ problems: [unknown("sections[1].legacyFlag")] }));
    const { report, code } = portPage(join(t.src, ".deco", "blocks", PAGE), {
      into: t.tgt,
      pruneFrom: reportFile,
      dropNullIds: true,
    });
    expect(t.read(PAGE).sections[1]).not.toHaveProperty("legacyFlag");
    expect(report.check).toEqual({ source: "report-file", remaining: null });
    expect(code).toBe(1);
  });

  it("finds the block by its name under --source, decoded", () => {
    const t = tree();
    const { report } = portPage(
      "Header - Desktop",
      { into: t.tgt, source: t.src },
      { runCheck: () => null },
    );
    expect(report.page?.file).toBe(".deco/blocks/Header%20-%20Desktop.json");
    expect(report.copied.map((c) => c.file)).toEqual([".deco/blocks/Menu.json"]);
  });

  it("exit 2 and nothing written: unknown block, bad target, unreadable JSON", () => {
    const t = tree();
    expect(portPage("Nope", { into: t.tgt, source: t.src }).code).toBe(2);
    expect(
      portPage(join(t.src, ".deco", "blocks", PAGE), { into: join(t.tgt, "missing") }).code,
    ).toBe(2);
    writeFileSync(join(t.src, ".deco", "blocks", "Bad.json"), "{nope");
    expect(portPage(join(t.src, ".deco", "blocks", "Bad.json"), { into: t.tgt }).code).toBe(2);
    expect(existsSync(join(t.tgt, ".deco"))).toBe(false);
  });
});

describe("portPageCommand report", () => {
  it("lists EVERY ids: [null] with its page or block file and path, not '… N more'", () => {
    const loader = "vtex/loaders/intelligentSearch/productList.ts";
    const shelf = (n: number) => ({ __resolveType: loader, ids: [null], count: n });
    const t = tree({
      [PAGE]: {
        __resolveType: "website/pages/Page.tsx",
        sections: [1, 2, 3, 4, 5, 6, 7]
          .map((n) => ({ __resolveType: "site/sections/Shelf.tsx", products: shelf(n) }))
          .concat([{ __resolveType: "Rail" } as never]),
      },
      "Rail.json": { __resolveType: "site/sections/Rail.tsx", products: shelf(9) },
    });
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((s: string) => void lines.push(String(s)));
    try {
      portPageCommand(join(t.src, ".deco", "blocks", PAGE), { into: t.tgt });
    } finally {
      spy.mockRestore();
    }
    const text = lines.join("\n");
    expect(text).toContain("8 `ids: [null]` left as is");
    for (let i = 0; i < 7; i++) expect(text).toContain(`${PAGE_REL} sections[${i}].products.ids`);
    expect(text).toContain(".deco/blocks/Rail.json products.ids"); // the referenced block, not only the page
    expect(text).not.toMatch(/\d+ more/);
  });
});

describe("port-page, a failed or unchecked run leaves the target as it was", () => {
  it("an invalid referenced source block is exit 2 and NOTHING is written, not even the page", () => {
    const t = tree();
    writeFileSync(join(t.src, ".deco", "blocks", "Menu.json"), "{ nope");
    const { report, code } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt },
      { runCheck: () => ({ problems: [] }) },
    );
    expect(code).toBe(2);
    expect(report.error).toMatch(/source .*Menu\.json/);
    expect(existsSync(join(t.tgt, ".deco"))).toBe(false);
  });

  it("a rerun with a deco that gives no report keeps the pruned file, does not restore its key", () => {
    const t = tree();
    const block = join(t.src, ".deco", "blocks", PAGE);
    portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[1].legacyFlag")]),
    );
    const before = readFileSync(join(t.tgt, PAGE_REL), "utf8");
    const again = portPage(block, { into: t.tgt, dropNullIds: true }, { runCheck: () => null });
    expect(readFileSync(join(t.tgt, PAGE_REL), "utf8")).toBe(before);
    expect(again.report.page?.status).toBe("kept");
    expect(again.code).toBe(1);
  });

  it("a restored key is listed, and the wrapper removal is not narrated again on a rewrite", () => {
    const t = tree();
    const block = join(t.src, ".deco", "blocks", PAGE);
    portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[1].legacyFlag")]),
    );
    const again = portPage(
      block,
      { into: t.tgt, dropNullIds: true },
      { runCheck: () => ({ problems: [] }) },
    );
    expect(
      again.report.changes.filter((c) => c.kind === "key-restored").map((c) => [c.file, c.path]),
    ).toEqual([[PAGE_REL, "sections[1].legacyFlag"]]);
    expect(again.report.changes.some((c) => c.kind === "lazy-unwrapped")).toBe(false);
  });
});

describe("port-page, the options and the report file", () => {
  it("--keep-null-ids zeroes the exit that `ids: [null]` otherwise holds at 1, and the report still lists it", () => {
    const t = tree();
    const block = join(t.src, ".deco", "blocks", PAGE);
    const stub = () => ({ runCheck: () => ({ problems: [] }) });
    expect(portPage(block, { into: t.tgt }, stub()).code).toBe(1);
    const kept = portPage(block, { into: t.tgt, keepNullIds: true }, stub());
    expect(kept.code).toBe(0);
    expect(kept.report.changes.some((c) => c.kind === "ids-null-kept")).toBe(true);
    expect(
      portPage(block, { into: t.tgt, keepNullIds: true, dropNullIds: true }, stub()).code,
    ).toBe(2);
  });

  it("--prune-from without a `problems` array is exit 2 with a message, before anything is written", () => {
    const t = tree();
    const f = join(t.tgt, "r.json");
    writeFileSync(f, "{}");
    const { report, code } = portPage(join(t.src, ".deco", "blocks", PAGE), {
      into: t.tgt,
      pruneFrom: f,
    });
    expect(code).toBe(2);
    expect(report.error).toMatch(/problems/);
    expect(existsSync(join(t.tgt, ".deco"))).toBe(false);
  });

  it("an unknown field it cannot locate is reported, not silently skipped", () => {
    const t = tree();
    const { report } = portPage(
      join(t.src, ".deco", "blocks", PAGE),
      { into: t.tgt, dropNullIds: true },
      checkStub([unknown("sections[9].nope")]),
    );
    expect(report.changes.find((c) => c.kind === "unresolved-path")?.path).toBe("sections[9].nope");
  });

  it("a deco that exists but gives no report is `failed`, not `no-binary`", () => {
    const t = tree({ [PAGE]: { __resolveType: "website/pages/Page.tsx", sections: [] } });
    const bin = join(t.tgt, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "deco"), "#!/bin/sh\necho not json\n");
    chmodSync(join(bin, "deco"), 0o755);
    const { report, code } = portPage(join(t.src, ".deco", "blocks", PAGE), { into: t.tgt });
    expect(report.check).toMatchObject({ source: "unavailable", reason: "failed" });
    expect(code).toBe(1);
  });
});

describe("runDecoCheck", () => {
  it("null when the target has no deco binary", () => {
    expect(runDecoCheck(makeTmpDir("no-deco-").path)).toBeNull();
  });
  it("reads the report from stdout even when deco exits 1 (problems found)", () => {
    const d = makeTmpDir("fake-deco-");
    tmps.push(d);
    mkdirSync(join(d.path, "node_modules", ".bin"), { recursive: true });
    const bin = join(d.path, "node_modules", ".bin", "deco");
    writeFileSync(
      bin,
      `#!/bin/sh\necho '{"ok":false,"problems":[{"file":"f","path":"a","message":"unknown field","severity":"error"}]}'\nexit 1\n`,
    );
    chmodSync(bin, 0o755);
    expect(runDecoCheck(d.path)?.problems).toHaveLength(1);
  });
});

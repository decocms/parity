/**
 * Two ports in parallel on a target where every port registers its section in the same files (#1078): real git
 * repositories, as `porting.rig.ts` builds them; only the porter is scripted, and it registers as the target's
 * playbook says (an import and an entry in each registry, then the generator).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertionsOf, linesOf, unionOfAdditions } from "../../src/hub/porting-merge.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { git } from "./dispatch.rig.ts";
import { OK, type Porter, commit, store } from "./porting.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");
vi.setConfig({ testTimeout: 120_000 });

const INDEX = ".deco/index.ts";
const VIEWS = "src/sdk/deco/sections.ts";
const SCHEMA = ".deco/schema.gen.json";
/** A stand-in for `deco schema`: what it writes depends on the whole registry, so neither side's copy is right. */
const SCHEMA_OF = `{ echo "sections: $(grep -c '^  "site/sections/' ${INDEX})"; grep -o '^  "site/sections/[A-Za-z]*.tsx' ${INDEX} | cut -d'"' -f2 | sort; }`;
/** Its first line counts them: two sides' copies merged as text would say a count neither is. */
const GENERATE = `${SCHEMA_OF} > ${SCHEMA}`;
/** As `check:deco`: the committed schema is what the generator writes from the tree. */
const CHECK = `${SCHEMA_OF} | cmp -s - ${SCHEMA}`;
const schema = (keys: string[]) => [`sections: ${keys.length}`, ...keys].join("\n");

let s: ReturnType<typeof store>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  s = store({
    conventions: { packageManager: "bun", gates: ["test ! -e broken", "bun run check:deco"] },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  s.cleanup();
});

/** The decofile target's three files, as its template has them, on the target's branch; `names` pending. */
function template(names: string[], target = "faststore-deco-file", generate = GENERATE) {
  s.plan(
    {
      target: { name: target },
      pages: [{ path: "/", kind: "home", status: "pending", components: names }],
    },
    names.map((n) => s.row(n)),
  );
  const pkg = JSON.parse(readFileSync(join(s.work, "package.json"), "utf8"));
  // In files: `bun run` reads a script with a shell of its own, not `sh`.
  pkg.scripts = { ...pkg.scripts, generate: "sh generate.sh", "check:deco": "sh check.sh" };
  writeFileSync(join(s.work, "package.json"), JSON.stringify(pkg));
  commit(s.work, {
    "generate.sh": `${generate}\n`,
    "check.sh": `${CHECK}\n`,
    [INDEX]: [
      'import { section } from "@decocms/blocks";',
      'import type { HeaderProps } from "../src/components/sections/Header";',
      "",
      "export default {",
      '  "site/sections/Header.tsx": section<HeaderProps>("site/sections/Header.tsx"),',
      "};",
      "",
    ].join("\n"),
    [VIEWS]: [
      "import Header from 'src/components/sections/Header'",
      "",
      "export const SECTIONS = {",
      "  'site/sections/Header.tsx': Header,",
      "}",
      "",
    ].join("\n"),
  });
  execFileSync("sh", ["-c", GENERATE], { cwd: s.work });
  git(s.work, "add", "-A");
  git(s.work, "commit", "-qm", "schema");
  git(s.work, "push", "-q", "origin", "trunk");
}

/** After the last import, and before the closing brace of the one object literal. */
function register(cwd: string, name: string) {
  const add = (file: string, imp: string, entry: string) => {
    const lines = readFileSync(join(cwd, file), "utf8").split("\n");
    const lastImport = lines.map((l) => l.startsWith("import ")).lastIndexOf(true);
    lines.splice(lastImport + 1, 0, imp);
    lines.splice(
      lines.findIndex((l) => /^}/.test(l)),
      0,
      entry,
    );
    writeFileSync(join(cwd, file), lines.join("\n"));
  };
  const key = `site/sections/${name}.tsx`;
  add(
    INDEX,
    `import type { ${name}Props } from "../src/components/sections/${name}";`,
    `  "${key}": section<${name}Props>("${key}"),`,
  );
  add(VIEWS, `import ${name} from 'src/components/sections/${name}'`, `  '${key}': ${name},`);
}

/** The playbook's port: the section, its registration, the generator, one commit. Waits for `together` at work. */
const porter =
  (o: { together?: number; also?: string[]; edit?: (cwd: string) => void } = {}): Porter =>
  async ({ cwd, file, component }) => {
    if (o.together) await waitFor(() => s.load.max === o.together);
    for (const name of [component, ...(o.also ?? [])]) register(cwd, name);
    o.edit?.(cwd);
    execFileSync("sh", ["-c", GENERATE], { cwd });
    commit(cwd, { [file]: `export default function ${component}() { return null }\n` });
    return OK;
  };

const outcomes = () => s.ends("land").map((e) => e.outcome);
/** Each key as often as the file registers it: a duplicate shows. */
const keysIn = (file: string) =>
  [...(s.at(s.batch(), file) ?? "").matchAll(/["'](site\/sections\/\w+\.tsx)["']\s*:/g)].map(
    (m) => m[1] as string,
  );

describe("ports in parallel on the same registry", () => {
  it("lands both, each registered once, with the schema made again from the merged tree", async () => {
    template(["Hero", "Card"]);
    expect(await s.run(porter({ together: 2 }))).toMatchObject({ end: "waiting" });
    expect(s.load.max).toBe(2);
    expect(outcomes()).toEqual(["ok", "ok"]);
    // Nothing was ported twice.
    expect(s.seen).toHaveLength(2);
    expect(s.status()).toEqual({ Hero: "done", Card: "done" });
    const want = ["Card", "Header", "Hero"].map((n) => `site/sections/${n}.tsx`);
    for (const f of [INDEX, VIEWS]) expect(keysIn(f).sort()).toEqual(want);
    // Both imports, each once.
    const index = s.at(s.batch(), INDEX) as string;
    expect(index.match(/^import type/gm)).toHaveLength(3);
    expect((s.at(s.batch(), VIEWS) as string).match(/^import /gm)).toHaveLength(3);
    // Neither side's schema: the generator's, on the merged tree.
    expect(s.at(s.batch(), SCHEMA)).toBe(schema(want));
    // A killed loop still finds it by its trailer.
    const head = git(s.remote, "log", "-1", "--format=%B", s.batch());
    expect(head).toMatch(/^Parity-Port: d-/m);
  });

  it("lands three in a row", async () => {
    s.cleanup();
    s = store({
      budget: { maxParallel: 3 },
      conventions: { packageManager: "bun", gates: ["test ! -e broken", "bun run check:deco"] },
    });
    // One that imports nothing: `Shelf` would wait for `Card`, and three would never be at work at once.
    writeFileSync(join(s.source, "sections/Banner.tsx"), "export default () => null;\n");
    template(["Hero", "Card", "Banner"]);
    await s.run(porter({ together: 3 }));
    expect(s.load.max).toBe(3);
    expect(outcomes()).toEqual(["ok", "ok", "ok"]);
    expect(s.seen).toHaveLength(3);
    const want = ["Banner", "Card", "Header", "Hero"].map((n) => `site/sections/${n}.tsx`);
    for (const f of [INDEX, VIEWS]) expect(keysIn(f).sort()).toEqual(want);
    expect(s.at(s.batch(), SCHEMA)).toBe(schema(want));
  });

  it("registers a section both sides added once", async () => {
    template(["Hero", "Card"]);
    await s.run(porter({ together: 2, also: ["Icon"] }));
    expect(outcomes()).toEqual(["ok", "ok"]);
    const want = ["Card", "Header", "Hero", "Icon"].map((n) => `site/sections/${n}.tsx`);
    for (const f of [INDEX, VIEWS]) expect(keysIn(f).sort()).toEqual(want);
    expect((s.at(s.batch(), INDEX) as string).match(/IconProps }/g)).toHaveLength(1);
  });
});

describe("what stays a conflict", () => {
  /** The retry fails: these tests are about the first landing, not the porter's merge. */
  const once =
    (first: Porter): Porter =>
    (o) =>
      o.prompt.includes("it conflicts with")
        ? 'PARITY_RESULT: {"ok": false, "notes": "stopped here"}'
        : first(o);

  it("a side that changed a line the base had", async () => {
    template(["Hero", "Card"]);
    const edit = (cwd: string) => {
      const f = join(cwd, INDEX);
      writeFileSync(f, readFileSync(f, "utf8").replace("section<HeaderProps>", "section<Header2>"));
    };
    let n = 0;
    await s.run(once((o) => porter({ together: 2, edit: n++ ? edit : undefined })(o)));
    const conflict = s.ends("land").find((e) => e.outcome === "conflict");
    expect(conflict?.reason).toContain(INDEX);
    expect(outcomes().filter((x) => x === "ok")).toHaveLength(1);
  });

  it("an ordinary file both sides only added lines to", async () => {
    template(["Hero", "Card"]);
    commit(s.work, { "src/list.ts": "export const list = [\n];\n" });
    git(s.work, "push", "-q", "origin", "trunk");
    const append = (name: string) => (cwd: string) => {
      const f = join(cwd, "src/list.ts");
      writeFileSync(f, readFileSync(f, "utf8").replace("];", `  "${name}",\n];`));
    };
    await s.run(once((o) => porter({ together: 2, edit: append(o.component) })(o)));
    const conflict = s.ends("land").find((e) => e.outcome === "conflict");
    expect(conflict?.reason).toContain("src/list.ts");
    // The registries were settled: the file nobody declared is what refused it.
    expect(outcomes().filter((x) => x === "ok")).toHaveLength(1);
  });

  it("on a target that declares nothing, exactly as before", async () => {
    template(["Hero", "Card"], "faststore-v4");
    await s.run(once(porter({ together: 2 })));
    const conflict = s.ends("land").find((e) => e.outcome === "conflict");
    expect(conflict?.reason).toContain(INDEX);
    expect(conflict?.reason).toContain(VIEWS);
    expect(outcomes().filter((x) => x === "ok")).toHaveLength(1);
  });
});

describe("the generator", () => {
  it("that fails on the merged tree refuses the landing, and nothing stale reaches the batch", async () => {
    // Fails only where both are registered: each port alone passes.
    template(
      ["Hero", "Card"],
      "faststore-deco-file",
      `if grep -q Hero ${INDEX} && grep -q Card ${INDEX}; then echo boom; exit 3; fi; ${GENERATE}`,
    );
    await s.run(porter({ together: 2 }));
    const refused = s.ends("land").find((e) => e.outcome === "rejected");
    expect(refused?.reason).toContain("generator");
    expect(refused?.reason).toContain("boom");
    // Whatever landed holds one of them, never both.
    expect(keysIn(INDEX).filter((k) => /Hero|Card/.test(k))).toHaveLength(1);
  });
});

describe("unionOfAdditions", () => {
  const ins = (side: string, diff: string) => {
    const got = insertionsOf(diff, linesOf(side));
    expect(got).not.toBeNull();
    return got ?? [];
  };

  it("keeps a multi-line entry both sides wrote alike once, and their own lines whole", () => {
    const base = ["export default {", "};"];
    const a = [{ after: 1, lines: ['  "a": {', "    x: 1,", "  },"] }];
    const b = [{ after: 1, lines: ['  "b": {', "    x: 1,", "  },"] }, ...a];
    // The `x: 1,` and `},` of b are not dropped for being in a: only a whole item is told by its key.
    expect(unionOfAdditions(base, a, b)).toEqual([
      "export default {",
      ...['  "a": {', "    x: 1,", "  },"],
      ...['  "b": {', "    x: 1,", "  },"],
      "};",
    ]);
  });

  it("refuses one key added with two different lines", () => {
    const base = ["export default {", "};"];
    const a = [{ after: 1, lines: ['  "k": one(),'] }];
    const b = [{ after: 1, lines: ['  "k": two(),'] }];
    expect(unionOfAdditions(base, a, b)).toBeNull();
    const ia = [{ after: 0, lines: ["import X from './a'"] }];
    const ib = [{ after: 0, lines: ["import X from './b'"] }];
    expect(unionOfAdditions(base, ia, ib)).toBeNull();
  });

  it("reads a changed line as no addition", () => {
    expect(insertionsOf("@@ -2 +2 @@\n-a\n+b", ["x", "b"])).toBeNull();
    expect(ins("a\nb\n", "@@ -1,0 +2 @@\n+b")).toEqual([{ after: 1, lines: ["b"] }]);
  });
});

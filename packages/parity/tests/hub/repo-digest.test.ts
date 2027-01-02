import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { portingGit } from "../../src/hub/porting-git.ts";
import {
  DIGEST_BOUNDS,
  type RepoTree,
  digestFor,
  exportsOf,
  propsOf,
  registryKeys,
  repoDigest,
} from "../../src/hub/repo-digest.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SHA = "a".repeat(40);

/** A commit in memory, counting what is read from it. */
function fakeTree(files: Record<string, string>) {
  const reads = { files: 0, show: 0 };
  const tree: RepoTree = {
    files: async () => {
      reads.files++;
      return Object.keys(files);
    },
    show: async (_sha, f) => {
      reads.show++;
      return files[f] ?? null;
    },
  };
  return { tree, reads };
}

const STORE = {
  "package.json": JSON.stringify({
    packageManager: "bun@1.2.0",
    scripts: { build: "vite build", check: "tsc --noEmit", lint: "biome check ." },
  }),
  "bun.lock": "",
  "AGENTS.md":
    "# acme storefront\n\nSome prose nobody needs.\n\n## Rules\n- Tailwind only, no CSS modules\n- One section per file\n",
  ".deco/index.ts": [
    'import type { Blocks } from "@decocms/blocks";',
    "export default {",
    '  "site/sections/Hero.tsx": () => import("../src/sections/Hero.tsx"),',
    '  "site/sections/Shelf.tsx": () => import("../src/sections/Shelf.tsx"),',
    "} satisfies Blocks;",
  ].join("\n"),
  "src/components/ui/Button.tsx": [
    "export interface ButtonProps {",
    "  /** The look. */",
    '  variant?: "primary" | "ghost";',
    "  onClick?: () => void;",
    "  children: React.ReactNode;",
    "}",
    "export function Button(p: ButtonProps) { return null; }",
  ].join("\n"),
  "src/components/sections/Hero.tsx": "export default function Hero() {}",
  "src/components/Price.gen.tsx": "export const Price = 1;",
  "src/routes/__parity.bench.tsx": "export const Route = 1;",
  "src/sections/Hero.tsx": "export default function Hero() {}",
};

describe("repoDigest", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp?.cleanup());

  it("copies the gates, registries, conventions and shared components out of one commit", async () => {
    tmp = makeTmpDir();
    const { tree } = fakeTree(STORE);
    const d = await repoDigest(tmp.path, tree, SHA, { target: "tanstack-deco" });
    const text = readFileSync(d.path, "utf8");
    expect(d.path).toBe(join(tmp.path, "briefs", "repo", `${SHA}.md`));
    expect(text).toContain(`# The target repository at ${SHA}`);
    expect(text).toContain("lockfile: bun (bun.lock)");
    expect(text).toContain("package.json: 3 scripts, packageManager bun@1.2.0");
    expect(text).toContain("- check: tsc --noEmit");
    expect(text).toContain(".deco/index.ts (5 lines, 2 keys)");
    expect(text).toContain("keys: site/sections/Hero.tsx, site/sections/Shelf.tsx");
    expect(text).toContain("- Tailwind only, no CSS modules");
    expect(text).not.toContain("Some prose nobody needs");
    expect(text).toContain(
      '- src/components/ui/Button.tsx: exports Button · ButtonProps { variant?: "primary" | "ghost"; onClick?: () => void; children: React.ReactNode }',
    );
    // A section is ported by its own task, and a generated file is not reused: neither is a shared component.
    expect(text).toContain("1 files under src/components/");
    expect(text).not.toContain("sections/Hero.tsx: exports");
    expect(text).not.toContain("Price.gen.tsx");
    expect(d.benchRoute).toBe("src/routes/__parity.bench.tsx");
    expect(text.length).toBeLessThanOrEqual(DIGEST_BOUNDS.total + 100);
  });

  it("is made once per commit: the second task reads the file, not the commit", async () => {
    tmp = makeTmpDir();
    const { tree, reads } = fakeTree(STORE);
    const first = await repoDigest(tmp.path, tree, SHA);
    const before = { ...reads };
    const second = await repoDigest(tmp.path, tree, SHA);
    expect(before.files).toBe(1);
    expect(reads).toEqual(before);
    expect(second).toEqual(first);
    const other = await repoDigest(tmp.path, tree, "b".repeat(40));
    expect(other.path).not.toBe(first.path);
    expect(reads.files).toBe(2);
  });

  it("says in words what a repository lacks, and finds no bench route where there is none", async () => {
    tmp = makeTmpDir();
    // False positive: a file that only mentions a bench, outside a `__parity` route.
    const { tree } = fakeTree({
      "README.md": "# x",
      "src/bench-utils.tsx": "export const b = 1;",
      "src/routes/bench.tsx": "",
    });
    const d = await repoDigest(tmp.path, tree, SHA);
    const text = readFileSync(d.path, "utf8");
    expect(d.benchRoute).toBeNull();
    expect(text).toContain("bench_route: none");
    expect(text).toContain("No package.json at the root.");
    expect(text).toContain("None of .deco/index.ts");
    expect(text).toContain("No AGENTS.md, CLAUDE.md");
    expect(text).toContain("No shared component");
  });

  it("stays within its bounds and says how much it left out", async () => {
    tmp = makeTmpDir();
    const many: Record<string, string> = {};
    for (let i = 0; i < 200; i++)
      many[`src/components/ui/Widget${i}.tsx`] =
        `export interface Widget${i}Props { ${"field: string; ".repeat(60)} }\nexport const Widget${i} = 1;`;
    const { tree, reads } = fakeTree(many);
    const d = await repoDigest(tmp.path, tree, SHA);
    const text = readFileSync(d.path, "utf8");
    expect(reads.show).toBeLessThanOrEqual(DIGEST_BOUNDS.components);
    expect(text).toContain(
      `200 files under src/components/ outside sections/, the first ${DIGEST_BOUNDS.components} read`,
    );
    expect(text).toMatch(/\(\d+ more lines left out: open the file\)/);
    expect(text.length).toBeLessThanOrEqual(DIGEST_BOUNDS.total + 100);
  });

  it("a commit that cannot be read is a line saying why, never a missing line", async () => {
    tmp = makeTmpDir();
    const { tree } = fakeTree({});
    expect((await digestFor(tmp.path, tree, SHA)).line).toMatch(
      /^repo_digest: not made \(the commit a{12} lists no file\)/,
    );
    expect((await digestFor(tmp.path, tree, null)).line).toMatch(/^repo_digest: not made/);
    const ok = await digestFor(tmp.path, fakeTree(STORE).tree, SHA);
    expect(ok.line).toContain(`repo_digest: ${join(tmp.path, "briefs", "repo", `${SHA}.md`)}`);
  });

  it("reads a real commit through portingGit, not the working tree", async () => {
    tmp = makeTmpDir();
    const repo = join(tmp.path, "repo");
    const put = (f: string, t: string) => {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), t);
    };
    mkdirSync(repo);
    const git = (...a: string[]) =>
      execFileSync(
        "git",
        ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", ...a],
        {
          encoding: "utf8",
        },
      ).trim();
    git("init", "-q");
    for (const [f, t] of Object.entries(STORE)) put(f, t);
    git("add", "-A");
    git("commit", "-qm", "store");
    const sha = git("rev-parse", "HEAD");
    // Uncommitted: not what the task starts from.
    put("src/components/ui/Draft.tsx", "export const Draft = 1;");
    const d = await repoDigest(join(tmp.path, ".parity"), portingGit(repo), sha);
    const text = readFileSync(d.path, "utf8");
    expect(text).toContain("exports Button");
    expect(text).not.toContain("Draft");
    expect(d.benchRoute).toBe("src/routes/__parity.bench.tsx");
  });
});

describe("the readers", () => {
  it("registryKeys: quoted keys first, else bare ones", () => {
    expect(registryKeys('{ "a/b.tsx": x, "c": y }')).toEqual(["a/b.tsx", "c"]);
    expect(registryKeys("export default {\n  Hero,\n  Shelf: ShelfSection,\n}")).toEqual([
      "Hero",
      "Shelf",
    ]);
  });
  it("exportsOf and propsOf read what is written", () => {
    expect(
      exportsOf("export default function Card() {}\nexport { a as B, c };\nexport const d = 1"),
    ).toEqual(["Card", "d", "B", "c"]);
    expect(
      propsOf(
        "type CardProps = { title: string; items: Array<{ id: number }>; on: (x: number) => void }",
      ),
    ).toEqual([
      "CardProps { title: string; items: Array<{ id: number }>; on: (x: number) => void }",
    ]);
  });
});

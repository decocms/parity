import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultSearchRoots,
  findSourceCandidates,
  formatSourceHunt,
  slugFromUrl,
} from "../../src/migrate/sources/find.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("slugFromUrl", () => {
  it("takes the brand label, skipping generic host prefixes", () => {
    expect(slugFromUrl("https://www.acme.com.br/")).toBe("acme");
    expect(slugFromUrl("https://acme.com")).toBe("acme");
    expect(slugFromUrl("https://loja.acme.com.br")).toBe("acme");
    expect(slugFromUrl("https://m.acme.com/p/x")).toBe("acme");
    expect(slugFromUrl("https://store.acme.co.uk")).toBe("acme");
  });

  // A slug that is not a brand sends the sweep looking for the wrong thing, and
  // a wrong candidate is worse than none: the caller offers it and someone says
  // yes.
  it("returns null when the host carries no usable label", () => {
    expect(slugFromUrl("http://localhost:3000")).toBeNull();
    expect(slugFromUrl("http://127.0.0.1:8080")).toBeNull();
    expect(slugFromUrl("not a url")).toBeNull();
    expect(slugFromUrl("https://www.")).toBeNull();
  });
});

describe("findSourceCandidates", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let root: string;

  const repo = (name: string, files: Record<string, string> = {}) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
      const p = join(dir, rel);
      mkdirSync(resolve(p, ".."), { recursive: true });
      writeFileSync(p, body);
    }
    return dir;
  };

  /** The markers `decoFresh.detect` looks for. */
  const decoFreshFiles = {
    "deno.json": JSON.stringify({ imports: { "@deco/deco": "jsr:@deco/deco@1" } }),
    "fresh.gen.ts": "export default {};",
  };
  /** The markers `vtexIo.detect` looks for. */
  const vtexIoFiles = {
    "manifest.json": JSON.stringify({ builders: { store: "0.x" }, dependencies: {} }),
  };

  beforeEach(() => {
    tmp = makeTmpDir("parity-find-source-");
    root = tmp.path;
  });
  afterEach(() => tmp.cleanup());

  it("finds a sibling repo whose name matches the brand slug", () => {
    repo("acme", decoFreshFiles);
    repo("unrelated-thing", decoFreshFiles);
    const { candidates } = findSourceCandidates({ url: "https://www.acme.com.br", roots: [root] });
    expect(candidates.map((c) => c.dir)).toEqual([join(root, "acme")]);
    expect(candidates[0]?.kind).toBe("deco-fresh");
  });

  it("matches a prefixed name and normalizes case and separators", () => {
    repo("AcmeBR", decoFreshFiles);
    const { candidates } = findSourceCandidates({ url: "https://www.acme.com.br", roots: [root] });
    expect(candidates.map((c) => c.dir)).toEqual([join(root, "AcmeBR")]);
  });

  it("ranks a detected source above a name-only match", () => {
    repo("acme-legacy", decoFreshFiles);
    repo("acme-docs");
    const { candidates } = findSourceCandidates({ url: "https://acme.com", roots: [root] });
    expect(candidates[0]?.dir).toBe(join(root, "acme-legacy"));
    expect(candidates[0]?.why).toContain("deco-fresh");
  });

  // Pointing --source at the candidate makes the plan reconcile the target
  // against itself, which reads as "everything already done" — the worst
  // possible wrong answer, so it has to be ranked last rather than merely
  // ranked lower.
  it("ranks a migration TARGET last and says why", () => {
    repo("acme-faststore", vtexIoFiles);
    repo("acme", decoFreshFiles);
    const { candidates } = findSourceCandidates({ url: "https://acme.com", roots: [root] });
    expect(candidates[0]?.dir).toBe(join(root, "acme"));
    const target = candidates.find((c) => c.dir.endsWith("acme-faststore"));
    expect(target?.why).toContain("TARGET");
    expect(target?.score).toBeLessThan(0);
  });

  it("never proposes an excluded directory", () => {
    const cand = repo("acme", decoFreshFiles);
    const { candidates } = findSourceCandidates({
      url: "https://acme.com",
      roots: [root],
      exclude: [cand],
    });
    expect(candidates).toEqual([]);
  });

  it("skips node_modules, build output and dotfiles", () => {
    for (const name of ["node_modules", "dist", ".acme-backup"]) repo(name, decoFreshFiles);
    repo("node_modules/acme", decoFreshFiles);
    const { candidates } = findSourceCandidates({ url: "https://acme.com", roots: [root] });
    expect(candidates).toEqual([]);
  });

  it("reports the roots it listed even when nothing matched", () => {
    const { roots, candidates } = findSourceCandidates({
      url: "https://acme.com",
      roots: [root, join(root, "does-not-exist")],
    });
    expect(roots).toEqual([resolve(root)]);
    expect(candidates).toEqual([]);
  });

  it("returns nothing, without throwing, when the URL has no brand slug", () => {
    repo("acme", decoFreshFiles);
    expect(findSourceCandidates({ url: "http://localhost:3000", roots: [root] }).candidates).toEqual(
      [],
    );
  });

  it("dedupes a directory reachable from two roots", () => {
    repo("acme", decoFreshFiles);
    const { candidates } = findSourceCandidates({
      url: "https://acme.com",
      roots: [root, root, join(root, "..", tmp.path.split("/").pop() ?? "")],
    });
    expect(candidates).toHaveLength(1);
  });

  it("caps the number of candidates", () => {
    for (let i = 0; i < 8; i++) repo(`acme-${i}`, decoFreshFiles);
    expect(findSourceCandidates({ url: "https://acme.com", roots: [root], max: 3 }).candidates)
      .toHaveLength(3);
  });
});

describe("defaultSearchRoots", () => {
  it("sweeps beside the cwd and beside the target, one level up each", () => {
    const roots = defaultSearchRoots({ cwd: "/a/b/c", targetDir: "/x/y/z" });
    expect(roots).toEqual(["/a/b", "/a", "/x/y", "/x"]);
  });

  it("dedupes when the target sits beside the cwd", () => {
    expect(defaultSearchRoots({ cwd: "/a/b/c", targetDir: "/a/b/d" })).toEqual(["/a/b", "/a"]);
  });
});

describe("formatSourceHunt", () => {
  // The message has one job: make a live-only fallback hard to walk past. If it
  // does not name what was searched, "no source code" is indistinguishable from
  // nobody having looked.
  it("names the roots when nothing was found", () => {
    const out = formatSourceHunt({ roots: ["/a", "/b"], candidates: [] });
    expect(out).toContain("/a");
    expect(out).toContain("/b");
    expect(out).toContain("live-only");
  });

  it("lists candidates with the flag to re-run behind", () => {
    const out = formatSourceHunt({
      roots: ["/a"],
      candidates: [{ dir: "/a/acme", kind: "deco-fresh", label: "Deco", score: 8, why: "exact" }],
    });
    expect(out).toContain("/a/acme");
    expect(out).toContain("deco-fresh");
    expect(out).toContain("--source");
  });
});

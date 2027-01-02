/**
 * The batch's branch, and what a component's branch has to hold to land on it (#967 a). Everything is read from
 * git: what the porter says is not asked here. Nothing is checked out: the merge is made from the two commits, so
 * the target's own clone, which a person may be working in, stays as it is.
 */
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { git, plainEnv } from "./dispatch-git.ts";
import { insertionsOf, linesOf, unionOfAdditions } from "./porting-merge.ts";

export type Landing =
  /**
   * The commit that would be the batch's next head. Nothing is on the batch's branch yet. `regenerate`: its generated
   * files are stale (`LandingFiles`), and the check makes them again before it lands.
   */
  | { merge: string; file: string; regenerate?: boolean }
  /** An earlier loop pushed it and was killed before it wrote that down. */
  | { landed: string; file: string }
  | { rejected: string }
  | { conflict: string };

/**
 * The target's files that every port of a section writes (`Target.landing`), by path. Empty = a conflict on any file
 * is a conflict, as before #1078.
 */
export interface LandingFiles {
  registries: string[];
  generated: string[];
}

/** Which port a merge commit landed: how a killed loop's landing is told from a port with nothing new. */
const TRAILER = "Parity-Port";

export function portingGit(repoDir: string) {
  const must = async (args: string[], timeout?: number) => {
    const r = await git(repoDir, args, timeout);
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
    return r.out;
  };
  /** For what reads stdin (`mktree`, `hash-object --stdin`, `commit-tree -F -`): `git` has no input. */
  const feed = (args: string[], input: string | Buffer) =>
    new Promise<string>((done, fail) => {
      const child = execFile(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-C", repoDir, ...args],
        { env: { ...plainEnv(process.env), GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 16 << 20 },
        (e, out, err) =>
          e ? fail(new Error(`git ${args[0]}: ${err || e.message}`)) : done(out.trim()),
      );
      child.stdin?.end(input);
    });
  const isAncestor = async (a: string, b: string) =>
    (await git(repoDir, ["merge-base", "--is-ancestor", a, b])).ok;

  /** Where the remote has the branch, with that commit in the clone; null = the remote has no such branch. */
  async function remote(branch: string): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const sha = (await must(["ls-remote", "origin", ref], 60_000)).split("\t")[0] || null;
    if (sha && !(await git(repoDir, ["cat-file", "-e", `${sha}^{commit}`])).ok)
      // No tracking ref is written: a worker may be fetching them in this same clone.
      await must(["fetch", "-q", "--refmap=", "--no-write-fetch-head", "origin", ref], 120_000);
    return sha;
  }

  /** `force` is for a branch nobody works on. Without it git refuses to lose what somebody pushed meanwhile. */
  const push = (sha: string, branch: string, force = false) =>
    must(
      ["push", "-q", "--no-verify", "origin", `${force ? "+" : ""}${sha}:refs/heads/${branch}`],
      120_000,
    );

  /**
   * Takes branches off the remote in one push: one each was two seconds a branch, with the whole run waiting. Only
   * those that are there: git sends nothing at all when one it is told to delete is not.
   */
  async function remove(branches: string[]): Promise<void> {
    const refs = branches.map((b) => `refs/heads/${b}`);
    const there = (await must(["ls-remote", "origin", ...refs], 60_000)).split("\n").map((l) => l.split("\t")[1]);
    const gone = refs.filter((r) => there.includes(r));
    if (gone.length)
      await must(["push", "-q", "--no-verify", "origin", ...gone.map((r) => `:${r}`)], 120_000);
  }

  /** What the branch holds: the remote's commit, or the clone's when the agent committed on top and did not push. */
  async function tip(branch: string): Promise<string | null> {
    const there = await remote(branch);
    const here = await git(repoDir, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]);
    const ahead = here.ok && (!there || (await isAncestor(there, here.out)));
    return ahead ? here.out : there;
  }

  const size = async (sha: string, file: string) =>
    Number((await git(repoDir, ["cat-file", "-s", `${sha}:${file}`])).out) || 0;

  /** A file's text at `sha`; null = it has none there. */
  const show = async (sha: string, file: string) => {
    const r = await git(repoDir, ["show", `${sha}:${file}`]);
    return r.ok ? r.out : null;
  };

  /** Every file `sha` tracks, from the repository's root (`repo-digest.ts`). */
  const files = async (sha: string) =>
    (await must(["ls-tree", "-r", "-z", "--name-only", sha])).split("\0").filter(Boolean);

  /** The merge of `branch` into the batch, when the facts allow one. `file` = where the target keeps the component. */
  async function prepare(o: {
    batch: string;
    branch: string;
    port: string;
    component: string;
    file: string | null;
    /** It landed before, and its review or a person sent it back: a fix may be in another of its files only. */
    again?: boolean;
    /** Absent = the target declares none. */
    files?: LandingFiles;
  }): Promise<Landing> {
    const from = await tip(o.branch);
    if (!from) return { rejected: `the branch ${o.branch} does not exist` };
    const format = `--format=%H %(trailers:key=${TRAILER},valueonly,separator=%x2C)`;
    const log = await must(["log", "--merges", "-n", "500", format, o.batch]);
    const before = log.split("\n").find((l) => l.split(" ")[1] === o.port);
    if (before) return { landed: o.batch, file: o.file ?? "" };
    const base = await must(["merge-base", o.batch, from]);
    const args = ["diff", "--name-only", "--diff-filter=d", "-z", base, from];
    const files = (await must(args)).split("\0").filter(Boolean);
    if (!files.length)
      return { rejected: "nothing was committed on the component's branch: no file changed" };
    // The target's own rules may put it in another directory. Under another name it is another component.
    const file = o.file
      ? files.includes(o.file)
        ? o.file
        : (files.find((f) => f.startsWith("src/") && basename(f) === basename(o.file as string)) ??
          // Its own file is there from the first time: `size` below still wants it on the branch, with something in it.
          (o.again ? o.file : undefined))
      : files.find((f) => /\.[jt]sx?$/.test(f));
    const some = files.slice(0, 10).join(", ");
    if (!file)
      return {
        rejected: `${o.file ?? "a component file"} is not in the commits, which change ${some}`,
      };
    if (!(await size(from, file))) return { rejected: `${file} is empty` };

    // Exit 1 with a tree is a conflict; the names of the files follow the tree, up to an empty line.
    const merge = await git(
      repoDir,
      ["merge-tree", "--write-tree", "--name-only", o.batch, from],
      60_000,
    );
    const [merged = "", ...rest] = merge.out.split("\n");
    if (!/^[0-9a-f]{40,64}$/.test(merged))
      throw new Error(`git merge-tree: ${merge.err || merge.out}`);
    let tree = merged;
    const known = o.files ?? { registries: [], generated: [] };
    if (!merge.ok) {
      const end = rest.indexOf("");
      const conflicted = [...new Set(end < 0 ? rest : rest.slice(0, end))];
      const resolved = await resolve(known, conflicted, {
        tree,
        base,
        ours: o.batch,
        theirs: from,
      });
      if (!resolved) return { conflict: conflicted.join(", ") };
      tree = resolved;
    }
    // Something landed since the port began, and the port touched what the generator reads or writes: the generated
    // file on either side was made from a tree that is not this one.
    const touched = files.some((f) => known.registries.includes(f) || known.generated.includes(f));
    const regenerate = known.generated.length > 0 && base !== o.batch && touched;
    const text = ["-m", `port: ${o.component}`, "-m", `${TRAILER}: ${o.port}`];
    const sha = await must(["commit-tree", tree, "-p", o.batch, "-p", from, ...text]);
    return { merge: sha, file, ...(regenerate ? { regenerate } : {}) };
  }

  /**
   * The merged tree with each conflicted file settled by the target's own rules, or null when any of them is a real
   * conflict: a file the target declares nothing about, or a registry where a side did more than add lines. A
   * generated file keeps the batch's copy here; the check makes it again from the merged tree before it lands.
   */
  async function resolve(
    known: LandingFiles,
    conflicted: string[],
    at: { tree: string; base: string; ours: string; theirs: string },
  ): Promise<string | null> {
    if (!conflicted.length) return null;
    const put: Record<string, string> = {};
    for (const f of conflicted) {
      if (known.generated.includes(f)) {
        const ours = await show(at.ours, f);
        if (ours === null) return null;
        put[f] = ours;
        continue;
      }
      if (!known.registries.includes(f)) return null;
      const [base, ours, theirs] = await Promise.all([
        show(at.base, f),
        show(at.ours, f),
        show(at.theirs, f),
      ]);
      // Removed on a side is more than an addition. No base: both created it, every line an addition.
      if (ours === null || theirs === null) return null;
      const mine = await added(base ?? "", ours);
      const yours = mine && (await added(base ?? "", theirs));
      if (!mine || !yours) return null;
      const union = unionOfAdditions(linesOf(base ?? ""), mine, yours);
      if (!union) return null;
      put[f] = union.length ? `${union.join("\n")}\n` : "";
    }
    return withFiles(at.tree, put);
  }

  /** Where `side` adds lines to `base`, by git's own diff; null = it changed or removed one. */
  async function added(base: string, side: string) {
    const a = await feed(["hash-object", "-w", "--stdin"], base);
    const b = await feed(["hash-object", "-w", "--stdin"], side);
    // Without a final newline the last line differs from itself with one: that is a change, so a conflict.
    const diff = await must(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", a, b]);
    return insertionsOf(diff, linesOf(side));
  }

  /** `tree` with each file's text in `put`; a path in a directory the tree lacks gets that directory. */
  async function withFiles(tree: string, put: Record<string, string | Buffer>): Promise<string> {
    let out = tree;
    for (const [path, body] of Object.entries(put))
      out = await placed(out, path.split("/"), await feed(["hash-object", "-w", "--stdin"], body));
    return out;
  }
  async function placed(tree: string | null, path: string[], blob: string): Promise<string> {
    const [name = "", ...rest] = path;
    const entries = tree ? (await must(["ls-tree", "-z", tree])).split("\0").filter(Boolean) : [];
    const was = entries.find((e) => e.slice(e.indexOf("\t") + 1) === name);
    const kept = entries.filter((e) => e !== was);
    const sha = was?.split(/\s/)[2] ?? null;
    const entry = rest.length
      ? `040000 tree ${await placed(was?.includes(" tree ") ? sha : null, rest, blob)}\t${name}`
      : // Its mode as it was: an executable stays one.
        `${was?.includes(" blob ") ? was.split(" ")[0] : "100644"} blob ${blob}\t${name}`;
    return feed(["mktree", "-z"], `${[...kept, entry].join("\0")}\0`);
  }

  /**
   * `sha` again with `put` in its tree: the same parents and message, so its `Parity-Port` trailer still says which
   * port it lands. `sha` itself when nothing changed.
   */
  async function rewrite(sha: string, put: Record<string, Buffer>): Promise<string> {
    const was = await tree(sha);
    const now = await withFiles(was, put);
    if (now === was) return sha;
    const parents = (await must(["rev-list", "--parents", "-n", "1", sha])).split(" ").slice(1);
    const message = await must(["log", "-1", "--format=%B", sha]);
    return feed(["commit-tree", now, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], message);
  }

  /** `sha` is in `head`'s history. `head` is fetched when the clone lacks it (a branch deleted with its PR). */
  async function contains(head: string, sha: string): Promise<boolean> {
    if (!(await git(repoDir, ["cat-file", "-e", `${head}^{commit}`])).ok)
      await git(
        repoDir,
        ["fetch", "-q", "--refmap=", "--no-write-fetch-head", "origin", head],
        120_000,
      );
    // Still unknown is "not in it": the component lands again, which is never wrong, only slower.
    return isAncestor(sha, head);
  }

  /** What the target's gates judge: two commits with one tree get one verdict, a merge made again after a kill too. */
  const tree = (sha: string) => must(["rev-parse", `${sha}^{tree}`]);

  return { remote, push, remove, tip, size, show, files, prepare, contains, tree, rewrite };
}

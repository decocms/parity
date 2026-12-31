/**
 * The batch's branch, and what a component's branch has to hold to land on it (#967 a). Everything is read from
 * git: what the porter says is not asked here. Nothing is checked out: the merge is made from the two commits, so
 * the target's own clone, which a person may be working in, stays as it is.
 */
import { basename } from "node:path";
import { git } from "./dispatch-git.ts";

export type Landing =
  /** The commit that would be the batch's next head. Nothing is on the batch's branch yet. */
  | { merge: string; file: string }
  /** An earlier loop pushed it and was killed before it wrote that down. */
  | { landed: string; file: string }
  | { rejected: string }
  | { conflict: string };

/** Which port a merge commit landed: how a killed loop's landing is told from a port with nothing new. */
const TRAILER = "Parity-Port";

export function portingGit(repoDir: string) {
  const must = async (args: string[], timeout?: number) => {
    const r = await git(repoDir, args, timeout);
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
    return r.out;
  };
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

  /** The merge of `branch` into the batch, when the facts allow one. `file` = where the target keeps the component. */
  async function prepare(o: {
    batch: string;
    branch: string;
    port: string;
    component: string;
    file: string | null;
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
        : files.find((f) => f.startsWith("src/") && basename(f) === basename(o.file as string))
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
    const [tree = "", ...rest] = merge.out.split("\n");
    if (!/^[0-9a-f]{40,64}$/.test(tree))
      throw new Error(`git merge-tree: ${merge.err || merge.out}`);
    if (!merge.ok) {
      const end = rest.indexOf("");
      return { conflict: (end < 0 ? rest : rest.slice(0, end)).join(", ") };
    }
    const text = ["-m", `port: ${o.component}`, "-m", `${TRAILER}: ${o.port}`];
    return { merge: await must(["commit-tree", tree, "-p", o.batch, "-p", from, ...text]), file };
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

  return { remote, push, tip, size, show, prepare, contains, tree };
}

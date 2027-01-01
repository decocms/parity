/**
 * The one place where a brief's hub paths become a container's (#1009's review). Every loop builds its briefs
 * with the hub's paths, and a container has none of the hub's disk. So before an agent's container starts:
 *
 *   - every path the brief names under the migration's `.parity/` or its runs' folder (`parity-output/`) goes in
 *     with the task, and so does every path those files name in turn (the porter's capture names its run);
 *   - a path in the source repository is read at the migration's cut (`source.snapshot.sha`), which goes in as
 *     a `git archive`. That is the same tree the transpiler copies, without the history and never an `.env*`;
 *   - the brief and those files are rewritten to where both land (`HERE`, which the entry replaces with its own root);
 *   - the golden recording goes in whole, as a tar of its own: it is a full `run --record`, over what the line holds,
 *     and what reads it finds its files beside it, whatever machine recorded them;
 *   - any other path of this machine that the brief names refuses the task, with the path. A new path in a brief
 *     then fails loudly. It does not leave an agent reading files that are not there while its push still counts.
 *
 * What an agent was asked to write into `.parity/` (`WRITES`) is the one thing taken back, at the path the hub
 * named, with the paths in its text turned back into the hub's (`unmap`). A path the container names is never
 * written to.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { defaultOutput, readJson } from "./data.ts";

/** The task's root as a shipped brief writes it. Inside, `worker-task.ts` puts its own root in its place. */
export const HERE = "/parity-task";
/** Where `.parity/`, the runs and the source land under the task's root. */
export const PARITY_AT = ".parity";
/** The recording's folder, under `.parity/` on both sides (`goldenDir`). */
export const GOLDEN_AT = "golden";
const OUTPUT_AT = "parity-output";
export const SOURCE_AT = "source";

/**
 * A file a worker gives back, and the text of a result: what keeps its one line under the hub's cap. Here and not in
 * `worker-task.ts`: the hub's side reads it while it loads, and that module is inside an import cycle with it.
 */
export const GIVEN_CAP = 4 << 20;
/** The commits a joined worker gives back, as a bundle: the hub reads no more than this of one. */
export const COMMITS_CAP = 64 << 20;
/** What an agent writes into `.parity/` for the hub to read next: the brief's line that names it. */
const WRITES: Record<string, string[]> = {
  triager: ["issues_path"],
  "card-reviewer": ["review_path"],
};
/**
 * It travels in one JSON line, in base64, held in memory on both ends. A capture of a store with 42 templates is 80 MB,
 * half of it the images of its content: under 64, no page of such a store ever left the hub's own computer.
 * ponytail: each task carries the whole capture again. A joined worker could keep one copy of it, as it does of the
 * recording (`golden-copy.ts`), once a capture's paths no longer have to be rewritten per task.
 */
const MAX_SHIP = 256 << 20;
/** A recording's cap: ten pages at three viewports, twice, are some hundred MB. It is held in memory on both ends. */
const MAX_GOLDEN = 512 << 20;
/** A file this big is data (a bundle, an image), not a brief: shipped as it is, never read for paths. */
const MAX_SCANNED = 4 << 20;

export interface Shipment {
  prompt: string;
  /** Files of `.parity/` and of the runs, by their path under the task's root, in base64. */
  files: Record<string, string>;
  /** Paths under `.parity/` the hub takes back after the task. */
  back: string[];
  /** What comes back names the container's paths: the same text with the hub's. */
  unmap: (text: string) => string;
  /** The brief names the golden recording: the hub's `.parity/golden`, sent as a tar. */
  golden: boolean;
  /** Set when the brief names a path in the source repository. */
  source?: { repo: string; sha: string };
}

const END = `[^\\s"'\`,;)\\]}>]*`;
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const under = (root: string, p: string) => p === root || p.startsWith(root + sep);

/**
 * An absolute path of this machine that a brief names: two segments or more, so a page path (`/`, `/p/shoe`) that
 * happens to exist is not one, and under the home or the temporary directory, where a migration's files are.
 */
const HUB_PATH = /(?<![\w.:~/-])\/[\w.@+~-]+(?:\/[\w.@+~-]+)+/g;
const onThisMachine = (p: string) =>
  // Both by either name: a Mac's `/var` is a link to `/private/var`.
  [homedir(), tmpdir()].some((d) => under(d, p) || under(realpathSync(d), p)) &&
  !!lstatSync(p, { throwIfNoEntry: false });
/**
 * The text with every path of this machine taken out. For a file the hub writes from a command's output and then
 * names in a brief (`card-pack.ts`): `shipBrief` would ship every `.parity/` or runs path in it (a whole run's folder
 * is over `MAX_SHIP`), and refuse the task for any other.
 */
export const withoutHubPaths = (text: string) =>
  text.replace(HUB_PATH, (p) => (onThisMachine(p) ? "<hub path>" : p));

/**
 * The brief and what goes with it, or why it cannot go to a container. `maxGolden`: the recording's cap, for a task
 * that carries it; a joined worker keeps its own copy (`golden-copy.ts`), and its task carries none.
 */
export function shipBrief(
  brief: string,
  agent: string,
  dirIn: string,
  maxGolden = MAX_GOLDEN,
): Shipment | { refused: string } {
  const dir = resolve(dirIn);
  const recording = join(dir, GOLDEN_AT);
  // The run records every page of the plan, which can pass what a container is sent: its agent then reads production
  // itself (`prod_url`), where a refusal would stop every agent of the migration.
  const prompt =
    existsSync(recording) && maxGolden < Number.POSITIVE_INFINITY && sizeOf(recording) > maxGolden
      ? brief.replace(/^golden_dir: .*\n?/m, "")
      : brief;
  const state = readJson<{ source?: { repo?: unknown; snapshot?: { sha?: unknown } } }>(
    join(dir, "migration.json"),
  );
  const repo = typeof state?.source?.repo === "string" ? resolve(state.source.repo) : null;
  const sha = state?.source?.snapshot?.sha;
  const output = resolve(defaultOutput(dir));
  // The longer root first: a source checked out inside the target's folder is still the source.
  const roots = [
    { hub: dir, at: PARITY_AT },
    ...(under(dir, output) ? [] : [{ hub: output, at: OUTPUT_AT }]),
    ...(repo && !under(dir, repo) ? [{ hub: repo, at: SOURCE_AT }] : []),
  ].sort((a, b) => b.hub.length - a.hub.length);
  const pattern = new RegExp(
    `(${roots.map((r) => literal(r.hub)).join("|")})(?=[/\\s"'\`,;)\\]}>]|$)(${END})`,
    "g",
  );
  const files: Record<string, string> = {};
  let size = 0;
  let source = false;
  let golden = false;
  let outside = "";
  const queue: Array<{ path: string; r: (typeof roots)[number] }> = [];
  const seen = new Set<string>();
  /** The text with each root's paths rewritten; what they name under `.parity/` is queued. */
  const map = (text: string) =>
    text.replace(pattern, (_, root: string, rest: string) => {
      const r = roots.find((x) => x.hub === root) as (typeof roots)[number];
      // A container writes files the hub sends on: `<.parity>/../.env` in one would be read here and shipped. A `..`
      // that stays inside is the path it resolves to, and the container is given that one: it is what is shipped.
      // `resolve`, not `join`: `join` keeps a last slash, and `<.parity>/` (or `<.parity>/qa/../`) is then not the
      // root the walk below refuses, so every worktree's files went in. A folder named with its slash still ships.
      const path = resolve(r.hub, `.${rest}`);
      if (!under(r.hub, path)) {
        outside ||= `${root}${rest}`;
        return `${HERE}/${r.at}${rest}`;
      }
      if (r.at === SOURCE_AT) source = true;
      // A brief's list says `- <path>: what it holds`, and a sentence ends in a dot: read as part of the name, the file
      // was not there and was left behind with nothing said (the porter's ready facts never reached a joined computer).
      else queue.push({ path: existsSync(path) ? path : path.replace(/[:.]+$/, ""), r });
      return `${HERE}/${r.at}${path.slice(r.hub.length)}`;
    });
  /** The first path of this machine that is not under a root, or that climbs out of one, in text already mapped. */
  const left = (text: string) => outside || text.match(HUB_PATH)?.find((p) => onThisMachine(p));

  const out = map(prompt);
  const stray = left(out);
  if (stray)
    return { refused: `the brief names ${stray}, which is on the hub's disk and is not sent` };
  while (queue.length) {
    const { path, r } = queue.pop() as (typeof queue)[number];
    if (seen.has(path)) continue;
    seen.add(path);
    const st = lstatSync(path, { throwIfNoEntry: false });
    // A root itself is never walked: `.parity/` holds every worktree, and the container's own `.parity/` stands
    // for it with the four files it always gets.
    if (!st || st.isSymbolicLink() || path === r.hub) continue;
    // The path itself is no link; a folder on the way to it can be one.
    if (!under(realpathSync(r.hub), realpathSync(path)))
      return { refused: `the brief names ${path}, which a link takes out of ${r.hub}` };
    if (under(recording, path)) {
      golden = true;
      continue;
    }
    if (st.isDirectory()) {
      for (const f of readdirSync(path)) queue.push({ path: join(path, f), r });
      continue;
    }
    if (!st.isFile()) continue;
    size += st.size;
    if (size > MAX_SHIP)
      return {
        refused: `what the brief names under .parity/ is over ${MAX_SHIP >> 20} MB (at ${path})`,
      };
    let bytes = readFileSync(path);
    if (st.size <= MAX_SCANNED && !bytes.includes(0)) {
      const text = map(bytes.toString("utf8"));
      const stray = left(text);
      if (stray)
        return { refused: `${path} names ${stray}, which is on the hub's disk and is not sent` };
      bytes = Buffer.from(text);
    }
    files[join(r.at, relative(r.hub, path))] = bytes.toString("base64");
  }
  if (golden && maxGolden < Number.POSITIVE_INFINITY && sizeOf(recording) > maxGolden)
    return { refused: `the golden recording (${recording}) is over ${maxGolden >> 20} MB` };
  if (source && !(repo && typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)))
    return {
      refused:
        "the brief names the source repository, and no source.snapshot.sha is recorded to send it at",
    };
  const back = (WRITES[agent] ?? []).flatMap((k) => {
    const p = new RegExp(`^${k}: (.+)$`, "m").exec(prompt)?.[1]?.trim();
    return p && under(dir, resolve(p)) && resolve(p) !== dir ? [relative(dir, resolve(p))] : [];
  });
  return {
    prompt: out,
    files,
    golden,
    back,
    unmap: (text) =>
      roots.reduce(
        (s, r) =>
          s.replace(new RegExp(`${literal(`${HERE}/${r.at}`)}(?![\\w.-])`, "g"), () => r.hub),
        text,
      ),
    ...(source ? { source: { repo: repo as string, sha: sha as string } } : {}),
  };
}

const sizeOf = (path: string): number => {
  const st = lstatSync(path);
  return st.isDirectory()
    ? readdirSync(path).reduce((n, f) => n + sizeOf(join(path, f)), 0)
    : st.size;
};

/** A path from the line, under a root: never absolute, never above it. */
export const safeRel = (rel: string) =>
  !!rel && !rel.startsWith("/") && !rel.split(/[\\/]/).some((s) => s === ".." || s === "");

/**
 * What one card's agents already read and measured, handed to the next one (#1081). On one card of a real run, its
 * triager, fixer, reviewer, QA and every retry read the same 45 files 150 times and fetched one production address
 * 32 times. A second agent starts from what the first one opened and measured. It does not inherit what the first
 * one concluded.
 *
 * Only code builds this, from what code recorded: the PR's diff at the exact head being judged (GitHub's compare),
 * the paths earlier dispatches of the card opened (their steps ledgers), production's page out of the golden
 * recording, the candidate's served HTML, and the hub's own gate and heatmap output of that head. No model writes any
 * of it. So a judge receives facts and not the author's opinion of its work: the fixer's notes and its self check
 * never go in, and an agent's finding is named beside a file only for writers, marked as a claim.
 *
 * Everything lives under `.parity/card-packs/<card>/`, by head commit where it depends on the head, so it is never
 * invalidated, only dropped with the card. The brief names the files: `shipBrief` sends what it names to a container.
 * The text added to a prompt stays under `MAX_PACK`. What does not fit is in a file, and the prompt names that file.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { GATES } from "../agent-runtime/parity-result.mjs";
import type { MigrationEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../llm/untrusted.ts";
import { normPath } from "../migrate/coverage.ts";
import { readWholeSteps } from "../steps/ledger.ts";
import { CONTEXT_FILE, recordedHtml } from "../storage/capture-store.ts";
import { readShell } from "../timeline/shell-usage.ts";
import { withoutHubPaths } from "./container-brief.ts";
import { readJson } from "./data.ts";
import type { Json } from "./page-loop-record.ts";
import { type StepContext, goldenDir } from "./page-loop-steps.ts";
import type { Decision, RouterCard } from "./router.ts";
import { idOf } from "./router.ts";
import { type Finding, runFindings } from "./shared-findings.ts";
import { slugOf } from "./worker.ts";

/** The ceiling of what a pack adds to a prompt. A brief is read whole by a model on every turn. */
export const MAX_PACK = 6_000;
/** One file's cap. Past `MAX_SCANNED` in `container-brief.ts` a file ships unscanned. Above this, a page is not its HTML. */
const MAX_FILE = 4 << 20;
/** What reads production and the candidate and needs no code: everyone but these two. */
const CODE_ONLY = new Set(["reviewer", "security"]);

/** One file of the PR, as GitHub's compare lists it. */
export interface Changed {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}
export interface PackIo {
  /** The PR's files between `base` and that exact commit. */
  compare?: (base: string, sha: string) => Promise<Changed[]>;
  /** The body a URL serves. */
  fetchPage?: (url: string) => Promise<string>;
  /** The repository's files, to turn a worktree's or a container's absolute path into the repository's own. */
  tracked?: () => Promise<string[]>;
}

type Dispatch = Extract<Decision, { do: "dispatch" }>;
const cardOf = (cards: string[]) => cards.join("+");
export const packDir = (dir: string, cards: string[]) => join(dir, "card-packs", slugOf(cardOf(cards)));
const headDir = (dir: string, cards: string[], sha: string) =>
  join(packDir(dir, cards), sha.slice(0, 12));
const capped = (text: string) =>
  text.length > MAX_FILE
    ? `${text.slice(0, MAX_FILE)}\n<!-- cut at ${MAX_FILE} characters -->`
    : text;
const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, withoutHubPaths(capped(text)));
};
const own = (dir: string, cards: string[]) => {
  const at = packDir(dir, cards);
  if (!existsSync(join(at, "card.json"))) {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "card.json"), JSON.stringify({ cards }));
  }
};

// ---- what code measured, kept by head ------------------------------------------------------------------

/**
 * The hub's own gate or heatmap output of one head, kept as the file QA is pointed at. Its paths go: they would ship a
 * run's folder to a container, and the numbers are what is read.
 */
export function keepMeasurement(
  dir: string,
  cards: string[],
  sha: string,
  by: { step: string; id: string; exit: number | null; n: number },
  out: string,
): void {
  if (!cards.length) return;
  own(dir, cards);
  const at = headDir(dir, cards, sha);
  const file = `${by.step}-${by.id}${by.n ? `-${by.n}` : ""}.json`;
  write(join(at, file), out);
  appendFileSync(
    join(at, "measured.jsonl"),
    `${JSON.stringify({ file, step: by.step, id: by.id, exit: by.exit })}\n`,
  );
}

// ---- what earlier dispatches opened ---------------------------------------------------------------------

export interface Opened {
  path: string;
  /** Dispatches of the card that opened it. */
  agents: number;
  reads: number;
}

/**
 * A path as the repository names it. An absolute one is a worktree's, a container's or the hub's own, and only a
 * tracked file says where the repository starts in it. Anything else (a temporary file, `.parity/`, a dependency)
 * is not the card's code.
 */
function inRepo(p: string, known: Set<string>): string | undefined {
  const parts = p.split("/").filter((s) => s && s !== ".");
  for (let i = 0; i < parts.length; i++) {
    const rel = parts.slice(i).join("/");
    if (known.has(rel)) return rel;
    if (!p.startsWith("/") && i === 0) break;
  }
  return undefined;
}

/** Pure but for the ledgers it reads: the files earlier dispatches of `card` opened, the most opened first. */
export function openedBefore(
  dir: string,
  events: MigrationEvent[],
  card: string,
  known: Set<string>,
): Opened[] {
  const by = new Map<string, { d: Set<string>; reads: number }>();
  for (const e of events) {
    if (e.type !== "agent-start" || e.source !== "dispatch" || String(e.card) !== card) continue;
    const id = String(e.id);
    let steps: ReturnType<typeof readWholeSteps>["steps"];
    try {
      steps = readWholeSteps(dir, id).steps;
    } catch {
      continue;
    }
    for (const s of steps) {
      if (s.type !== "tool-start") continue;
      const input = (s.input ?? {}) as Record<string, unknown>;
      const raw =
        s.toolName === "Bash" && typeof input.command === "string"
          ? readShell(input.command)
              .targets.filter((t) => t.startsWith("file:"))
              .map((t) => t.slice(5))
          : typeof input.file_path === "string"
            ? [input.file_path]
            : [];
      for (const p of new Set(raw.flatMap((r) => inRepo(r, known) ?? []))) {
        const r = by.get(p) ?? { d: new Set<string>(), reads: 0 };
        r.d.add(id);
        r.reads++;
        by.set(p, r);
      }
    }
  }
  return [...by]
    .map(([path, r]) => ({ path, agents: r.d.size, reads: r.reads }))
    .sort((a, b) => b.agents - a.agents || b.reads - a.reads || a.path.localeCompare(b.path));
}

/** The finding of this card that names `path`, as a writer reads it: an agent's claim, never checked here. */
function namedBy(path: string, findings: Finding[], card: string): string | undefined {
  const base = basename(path);
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = (t: string) =>
    t.includes(path) || (base.includes(".") && new RegExp(`(?<![\\w.-])${esc}(?![\\w-])`).test(t));
  const f = findings.find(
    (x) =>
      !x.withdrawn &&
      (x.card === card || x.claims.some((c) => c.card === card)) &&
      names(`${x.when}\n${x.do}`),
  );
  return f && `${f.id}, an agent's claim: ${f.when.slice(0, 120)}`;
}

// ---- pages ------------------------------------------------------------------------------------------------

/**
 * Production's page out of the recording, one file per viewport and kind, once per card and recording. The
 * recording holds it gzipped, or inside one JSON in an older one, which nobody can open with a file reader. That is
 * why agents fetched production by hand.
 */
function prodFiles(dir: string, cards: string[], page: string): string[] {
  const golden = goldenDir(dir, [page]);
  if (!golden) return [];
  const ctx = join(golden, CONTEXT_FILE);
  // Keyed by the recording: one made again is another folder, never a file compared with the old one.
  const at = join(packDir(dir, cards), `prod-${Math.round(statSync(ctx).mtimeMs)}`);
  if (!existsSync(at)) {
    const rec = readJson<Json>(ctx);
    const want = normPath(page);
    const done = new Set<string>();
    for (const [i, p] of ((rec?.prodPages ?? []) as Json[]).entries()) {
      if (p.status === 0 || typeof p.url !== "string") continue;
      let key = p.pairKey as string | undefined;
      try {
        key ??= new URL(p.url).pathname + new URL(p.url).search;
      } catch {
        continue;
      }
      if (normPath(key) !== want || done.has(p.viewport)) continue;
      done.add(p.viewport);
      const server = recordedHtml(golden, rec as Json, `prodPages.${i}`, p, "serverHtml");
      if (server) write(join(at, `${p.viewport}.server.html`), server);
      const dom = recordedHtml(golden, rec as Json, `prodPages.${i}`, p, "html");
      if (dom) write(join(at, `${p.viewport}.dom.html`), dom);
    }
    mkdirSync(at, { recursive: true });
  }
  return readdirSync(at)
    .sort()
    .map((f) => join(at, f));
}

// ---- the pack -------------------------------------------------------------------------------------------

const at = (base: string, page: string) => new URL(page, base).href;

/** The diff of the head, written once. Null with why when it cannot be had. */
async function diffOf(
  dir: string,
  cards: string[],
  sha: string,
  base: string | undefined,
  io: PackIo,
): Promise<{ changed: Changed[]; file: string } | { why: string }> {
  const h = headDir(dir, cards, sha);
  const file = join(h, "diff.patch");
  const list = join(h, "changed.json");
  if (existsSync(list) && existsSync(file))
    return { changed: readJson<Changed[]>(list) ?? [], file };
  if (!base) return { why: "no base branch is recorded" };
  if (!io.compare) return { why: "this hub reads no diff" };
  const changed = await io.compare(base, sha);
  write(
    file,
    changed
      .map(
        (c) =>
          `diff --git a/${c.previous_filename ?? c.filename} b/${c.filename}\n${c.patch ?? "(GitHub gave no patch: a binary or a large file)"}\n`,
      )
      .join(""),
  );
  const keep = ({ filename, status, additions, deletions, previous_filename, patch }: Changed) => ({
    ...{ filename, status, additions, deletions, previous_filename },
    // Whether there was one: the list says which files the diff holds no patch of.
    ...(patch === undefined ? {} : { patch: "" }),
  });
  write(list, JSON.stringify(changed.map(keep)));
  return { changed, file };
}

/**
 * The candidate's served HTML of the head, written once, by QA's dispatch: the hub serves that head's preview for QA
 * and the gates only. A writer's preview is the one it rebuilds after each commit, not the head that was judged.
 */
async function candFile(
  dir: string,
  cards: string[],
  sha: string,
  url: string | undefined,
  io: PackIo,
): Promise<string | undefined> {
  const file = join(headDir(dir, cards, sha), "cand.server.html");
  if (existsSync(file)) return file;
  if (!url) return undefined;
  if (!io.fetchPage) throw new Error("this hub fetches no page");
  write(file, await io.fetchPage(url));
  return file;
}

const measuredOf = (dir: string, cards: string[], sha: string): string[] => {
  const h = headDir(dir, cards, sha);
  let text = "";
  try {
    text = readFileSync(join(h, "measured.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const m = JSON.parse(l);
        return [`- ${m.step} by the hub's step ${m.id} (exit ${m.exit}): ${join(h, m.file)}`];
      } catch {
        return [];
      }
    });
};

/** What a URL serves, as `PageLoopDeps.fetchPage` wants it: a page that is not there is no page. */
export async function fetchServed(url: string): Promise<string> {
  const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.text();
}

/**
 * The section a dispatch gets, after its prompt; "" when there is nothing. What cannot be had (no diff, no preview)
 * is said, and a failure of the pack leaves the prompt as it was: sharing is a help, never a condition.
 */
export async function cardPack(d: Dispatch, x: StepContext, io: PackIo): Promise<string> {
  if (!d.cards.length) return "";
  const card = cardOf(d.cards);
  const judge = GATES.has(d.agent);
  const back = d.agent === "fixer" && d.refs.some((r) => r.startsWith("dispatch:"));
  const head = x.pr && x.sha && (judge || back) ? x.sha : undefined;
  own(x.dir, d.cards);
  const data: string[] = [];
  const notes: string[] = [];

  let changed: Changed[] = [];
  let diff: string | undefined;
  let patchChars = 0;
  if (head) {
    try {
      const r = await diffOf(x.dir, d.cards, head, x.state.target?.branch, io);
      if ("why" in r) notes.push(`diff: not collected (${r.why})`);
      else {
        changed = r.changed;
        diff = r.file;
        patchChars = statSync(r.file).size;
      }
    } catch (e) {
      notes.push(`diff: not collected (${(e as Error).message.slice(0, 200)})`);
    }
  }
  const known = new Set<string>(changed.map((c) => c.filename));
  try {
    for (const f of (await io.tracked?.()) ?? []) known.add(f);
  } catch {}
  const opened = openedBefore(x.dir, x.events, card, known);

  const list: string[] = [];
  if (head) {
    const base = x.state.target?.branch ?? "<base>";
    data.push(`head: ${head}`);
    if (diff) {
      data.push(
        `diff: ${diff} (${patchChars} characters, not in this text; the same as \`git diff origin/${base}...${head}\`)`,
      );
      list.push(
        `changed (${changed.length} files; GitHub lists 300 at most):`,
        ...changed.map(
          (c) =>
            `- ${c.status} +${c.additions} -${c.deletions} ${c.filename}${c.previous_filename ? ` (was ${c.previous_filename})` : ""}${c.patch === undefined ? " (no patch)" : ""}`,
        ),
      );
    }
    data.push(...measuredOf(x.dir, d.cards, head));
  }
  if (!CODE_ONLY.has(d.agent)) {
    try {
      for (const f of prodFiles(x.dir, d.cards, d.page)) data.push(`prod: ${f}`);
    } catch (e) {
      notes.push(`prod: not read from the recording (${(e as Error).message.slice(0, 200)})`);
    }
    if (head)
      try {
        const url = d.agent === "qa" && x.preview ? at(x.preview, d.page) : undefined;
        const file = await candFile(x.dir, d.cards, head, url, io);
        if (file) data.push(`cand at ${head.slice(0, 12)}: ${file}`);
      } catch (e) {
        notes.push(`cand: not saved (${(e as Error).message.slice(0, 200)})`);
      }
  }
  const findings = judge ? [] : runFindings(x.events);
  const files = opened.map((o) => {
    const why = judge ? undefined : namedBy(o.path, findings, card);
    return `- ${o.agents} · ${o.reads} · ${o.path}${why ? ` (named by ${why})` : ""}`;
  });
  if (files.length) files.unshift("opened (agents · reads · path):");
  if (!data.length && !files.length) return "";

  const intro = [
    "",
    "",
    skillPart("dispatch", "card-pack"),
    ...(head && judge ? ["", skillPart("dispatch", "card-pack-judge", { head })] : []),
    ...(head && back ? ["", skillPart("dispatch", "card-pack-back", { head })] : []),
    "",
    UNTRUSTED_DATA_RULE,
  ].join("\n");
  // Facts about the head first, then what could not be had, then the long lists, which are what a cut takes.
  const all = [...data, ...notes, ...list, ...files];
  const rest = join(packDir(x.dir, d.cards), `pack-${d.agent}.txt`);
  // The wrapper and the line that names the rest, kept out of the budget's reach.
  const room = MAX_PACK - intro.length - rest.length - 200;
  const shown: string[] = [];
  let size = 0;
  for (const line of all) {
    if (size + line.length + 1 > room) break;
    shown.push(line);
    size += line.length + 1;
  }
  if (shown.length < all.length) {
    write(rest, all.join("\n"));
    shown.push(`${all.length - shown.length} more lines: ${rest}`);
  }
  return `${intro}\n${wrapUntrusted("card-pack", shown.join("\n"))}`;
}

/** A card that is done takes its pack with it. A card back in the queue keeps it: its next agent starts there. */
export function dropCardPacks(dir: string, cards: RouterCard[]): void {
  const root = join(dir, "card-packs");
  if (!existsSync(root)) return;
  const done = new Set(cards.filter((c) => c.status === "done").map(idOf));
  for (const name of readdirSync(root)) {
    const ids = readJson<{ cards?: unknown }>(join(root, name, "card.json"))?.cards;
    if (Array.isArray(ids) && ids.length && ids.every((i) => done.has(String(i))))
      rmSync(join(root, name), { recursive: true, force: true });
  }
}

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import chalk from "chalk";
import { type SiteProfile, detectSiteProfile } from "../learned/platform.ts";
import { classifyLiveStack } from "../migrate/sources/classify.ts";
import {
  ATTEST_MIN_CHARS,
  QA_FILE,
  type QaContractInput,
  normalizePages,
  parseQaContract,
  readQaContract,
  siteKey,
} from "./contract.ts";
import {
  PROFILES,
  QA_PROFILE_IDS,
  type QaProfile,
  profilesMarkdown,
  resolveProfile,
} from "./profiles.ts";

/**
 * `parity qa init` — write `<dir>/qa.json` for QA of a site that no migration orchestrates.
 *
 * It writes that one file and nothing else (no migration.json, plan, events, and never intake.json):
 * qa.json is the contract, and `parity readiness` reads it to switch to standalone mode. It is a
 * file of its own so that discovery can never read a QA dir as a migration contract.
 *
 * Both answers that change what readiness judges are the owner's, never filled in here: the profile
 * (`--kind`; without it the command asks on a terminal and refuses elsewhere) and store versus
 * content (`--site`). A detector reads the home page and records a SUGGESTION with its evidence,
 * which readiness ignores.
 */
export interface QaInitOptions {
  dir: string;
  /** The live site under QA (the prod to pair with). */
  url?: string;
  /** The candidate under test. */
  cand?: string;
  /** A profile id or its intake `kind`. */
  kind?: string;
  /** `commerce` or `content`, as the owner states it; absent = all store items stay, a suggestion is recorded. */
  site?: string;
  /** Comma-separated paths. */
  pages?: string;
  /** As typed (`--target`): parsed here so an empty string is refused, not read as 0. */
  target?: string | number;
  force?: boolean;
  json?: boolean;
  now?: Date;
  /** Seams for tests: the terminal question and the page read. */
  ask?: (profiles: readonly QaProfile[]) => Promise<string | null>;
  detectSite?: (url: string) => Promise<{ kind: SiteProfile; evidence: string } | null>;
}

const SITE_KINDS = ["commerce", "content"] as const;

async function askOnTerminal(profiles: readonly QaProfile[]): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write("Which kind of QA is this?\n");
    for (const p of profiles) process.stderr.write(`  ${p.id.padEnd(18)} ${p.title}\n`);
    return (await rl.question("kind: ")).trim() || null;
  } finally {
    rl.close();
  }
}

/** Read the home page and say store or content, with what said so. Null when the page cannot be read. */
async function detectOnPage(url: string): Promise<{ kind: SiteProfile; evidence: string } | null> {
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15_000) });
    const html = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const kind = detectSiteProfile({ url: res.url, html, headers });
    const stack = classifyLiveStack(html);
    const signals = [...stack.evidence].slice(0, 3).join(", ");
    return {
      kind,
      evidence: `detected from ${new URL(res.url).host}${signals ? `: ${signals}` : ": no commerce signal on the home page"}`,
    };
  } catch {
    return null;
  }
}

const fail = (msg: string, json?: boolean): number => {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(chalk.red(msg));
  return 2;
};

/**
 * `--target` as typed. Commander hands over the raw string, and `Number("")` is 0: a stray
 * `--target ""` must be refused, not become a target every candidate meets.
 */
export function parseTarget(v: string | number | undefined): { target?: number; error?: string } {
  if (v === undefined) return {};
  const t = typeof v === "number" ? v : v.trim() === "" ? Number.NaN : Number(v.trim());
  if (!Number.isFinite(t) || t < 0 || t > 100)
    return { error: `--target ${JSON.stringify(v)}: a score from 0 to 100` };
  return { target: t };
}

export async function qaInitCommand(opts: QaInitOptions): Promise<number> {
  const dir = resolve(opts.dir);
  if (existsSync(join(dir, "migration.json")))
    return fail(
      `${dir} holds a migration (migration.json): standalone QA is for a dir with none. Use \`parity readiness\` here as before.`,
      opts.json,
    );
  // Only qa.json is ever written. intake.json (a migration's contract, if one is being prepared
  // here) is never read, written or overwritten, --force or not.
  const file = join(dir, QA_FILE);
  if (existsSync(file) && !opts.force)
    return fail(
      `${file} exists: not overwritten (pass --force to replace it; its attestations and milestones go with it)`,
      opts.json,
    );

  // The profile: the owner's answer, asked for, never inferred.
  let kind = opts.kind?.trim();
  if (!kind) kind = (await (opts.ask ?? askOnTerminal)(PROFILES)) ?? undefined;
  if (!kind)
    return fail(
      `--kind is required: the profile is your answer, parity does not guess it. One of: ${QA_PROFILE_IDS.join(", ")}`,
      opts.json,
    );
  const profile = resolveProfile(kind);
  if (!profile)
    return fail(`--kind ${kind}: not a profile. One of: ${QA_PROFILE_IDS.join(", ")}`, opts.json);

  if (!profile.needsProd && opts.url)
    return fail(
      `${profile.id} has no legacy site to pair with: pass --cand <the site>, not --url`,
      opts.json,
    );
  if (profile.needsProd && !opts.url)
    return fail(
      `${profile.id} compares against the live site: --url <prod> is required`,
      opts.json,
    );
  if (!profile.needsProd && !opts.cand)
    return fail(`${profile.id}: --cand <the site under test> is required`, opts.json);

  for (const [flag, u] of [["--url", opts.url], ["--cand", opts.cand]] as const)
    if (u && !siteKey(u)) return fail(`${flag} ${u} is not a URL: include the scheme, e.g. https://${u}`, opts.json);
  if (opts.url && opts.cand && siteKey(opts.url) === siteKey(opts.cand))
    return fail(
      `--cand ${opts.cand} is the same site as --url ${opts.url} (${siteKey(opts.url)}): the candidate must be another host or port, or a sweep of prod would pass as the candidate's QA`,
      opts.json,
    );

  if (opts.site && !(SITE_KINDS as readonly string[]).includes(opts.site))
    return fail(`--site ${opts.site}: use ${SITE_KINDS.join("|")}`, opts.json);
  const t = parseTarget(opts.target);
  if (t.error) return fail(t.error, opts.json);

  const typed = opts.pages
    ? opts.pages
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
    : undefined;
  const badPage = typed?.find((p) => !p.startsWith("/"));
  if (badPage) return fail(`--pages: "${badPage}" is not a path (start with /)`, opts.json);
  const pages = typed ? normalizePages(typed) : undefined;

  // Store versus content: the owner's answer, like the profile. A detector can only SUGGEST it: a
  // headless store's home can show no commerce signal at all, and reading that as "content" would
  // exclude login, checkout and the purchase journey, so the store would pass on score and sweep alone.
  let site: { kind: SiteProfile; evidence: string } | undefined;
  let suggestion: { kind: SiteProfile; evidence: string } | undefined;
  if (opts.site)
    site = { kind: opts.site as SiteProfile, evidence: "stated by the owner (--site)" };
  else {
    suggestion =
      (await (opts.detectSite ?? detectOnPage)((opts.url ?? opts.cand) as string)) ?? undefined;
    if (!suggestion && !opts.json)
      console.error(
        chalk.yellow(
          "could not read the site to suggest store or content: recording nothing (pass --site to say)",
        ),
      );
  }

  const draft: QaContractInput = {
    version: 1,
    profile: profile.id,
    ...(opts.url ? { prodUrl: opts.url } : {}),
    ...(opts.cand ? { candUrl: opts.cand } : {}),
    ...(site ? { site } : {}),
    ...(suggestion ? { siteSuggestion: suggestion } : {}),
    ...(pages?.length ? { pages } : {}),
    ...(t.target !== undefined ? { target: t.target } : {}),
    createdAt: (opts.now ?? new Date()).toISOString(),
  };
  const parsed = parseQaContract(draft);
  if (!parsed.contract)
    return fail(`qa.json would be invalid:\n${parsed.errors.join("\n")}`, opts.json);

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(parsed.contract, null, 2)}\n`);

  if (opts.json)
    console.log(
      JSON.stringify({
        ok: true,
        file,
        profile: profile.id,
        site: site?.kind ?? null,
        siteSuggestion: suggestion?.kind ?? null,
      }),
    );
  else {
    console.log(
      chalk.green(`wrote ${file}`) +
        chalk.dim(`  (${profile.id}${site ? `, ${site.kind} site` : ""})`),
    );
    if (suggestion?.kind === "content")
      console.log(
        chalk.yellow(
          `the home page reads as a content site (${suggestion.evidence}): recorded as a suggestion only. Login, checkout and the purchase journey stay in the readiness until you say so with --site content`,
        ),
      );
    if (typed && pages && typed.length !== pages.length)
      console.log(
        chalk.dim(
          `--pages: ${typed.length - pages.length} duplicate path(s) dropped (/a and /a/ are one page)`,
        ),
      );
    if (t.target === undefined)
      console.log(
        chalk.yellow("no --target: the readiness score item stays `unknown` until you set one"),
      );
    if (!pages?.length)
      console.log(
        chalk.yellow(
          profile.readiness.coverage &&
            typeof profile.readiness.coverage === "object" &&
            "off" in profile.readiness.coverage
            ? `no --pages: profile ${profile.id} has no coverage item, so the readiness cards item stays unknown until qa.json lists the pages a run must have visited`
            : "no --pages: the readiness coverage item fails and the cards item stays unknown until qa.json lists the pages to compare",
        ),
      );
    if (!opts.cand)
      console.log(
        chalk.yellow(
          "no --cand: runs against any candidate of this prod are read, and a single-site sweep cannot be tied to the candidate",
        ),
      );
    const out = join(dir, "parity-output");
    console.log(
      chalk.dim(`next: run parity with --output ${out}, then \`parity readiness --dir ${dir}\``),
    );
  }
  return 0;
}

/**
 * `parity qa attest <item>` — record that a person checked an item no run can judge for this
 * profile (`attest` in `qa/profiles.ts`, e.g. checkout after a commerce backend swap). Refused for
 * an item a run judges: an attestation must never stand in for a measurement that exists.
 */
export function qaAttestCommand(opts: {
  dir: string;
  item: string;
  by?: string;
  note?: string;
  json?: boolean;
  now?: Date;
}): number {
  const dir = resolve(opts.dir);
  if (existsSync(join(dir, "migration.json")))
    return fail(
      `${dir} holds a migration (migration.json): attestations belong to standalone QA only`,
      opts.json,
    );
  const read = readQaContract(dir);
  if (read.state === "absent")
    return fail(`no ${QA_FILE} in ${dir}: run \`parity qa init\` first`, opts.json);
  if (read.state === "invalid")
    return fail(`${read.path} is invalid, nothing recorded:\n${read.errors.join("\n")}`, opts.json);
  const profile = resolveProfile(read.contract.profile);
  const rule = profile?.readiness[opts.item as keyof NonNullable<typeof profile>["readiness"]];
  if (!profile || !(typeof rule === "object" && "attest" in rule)) {
    const takes = profile
      ? Object.entries(profile.readiness)
          .filter(([, r]) => typeof r === "object" && "attest" in r)
          .map(([id]) => id)
      : [];
    return fail(
      `profile ${read.contract.profile} does not take an attestation for "${opts.item}": ${takes.length ? `only for ${takes.join(", ")}` : "every item it judges is read from the runs"}`,
      opts.json,
    );
  }
  const by = opts.by?.trim();
  const note = opts.note?.trim();
  if (!by || !note || by.length < ATTEST_MIN_CHARS || note.length < ATTEST_MIN_CHARS)
    return fail(
      `--by <who checked it> and --note <what was checked, where, with what outcome> are both required, ${ATTEST_MIN_CHARS} characters or more each`,
      opts.json,
    );
  // The attestation is about THIS candidate: without one in qa.json there is nothing to tie it to.
  const cand = siteKey(read.contract.candUrl);
  if (!cand)
    return fail(
      "qa.json has no candUrl: an attestation must name the candidate it vouches for (parity qa init --cand <url> --force)",
      opts.json,
    );
  const next = {
    ...read.contract,
    attestations: {
      ...(read.contract.attestations ?? {}),
      [opts.item]: { by, note, at: (opts.now ?? new Date()).toISOString(), cand },
    },
  };
  const parsed = parseQaContract(next);
  if (!parsed.contract)
    return fail(`qa.json would be invalid:\n${parsed.errors.join("\n")}`, opts.json);
  writeFileSync(read.path, `${JSON.stringify(parsed.contract, null, 2)}\n`);
  if (opts.json) console.log(JSON.stringify({ ok: true, file: read.path, item: opts.item }));
  else
    console.log(
      chalk.green(`recorded: ${opts.item} attested by ${by}`) + chalk.dim(` in ${read.path}`),
    );
  return 0;
}

/** `parity qa show` — the one reader of qa.json (registered in `migrate/state-layout.ts`). Exit 2 when absent or invalid. */
export function qaShowCommand(opts: { dir: string; json?: boolean }): number {
  const read = readQaContract(resolve(opts.dir));
  if (read.state === "absent") return fail(`no ${QA_FILE} in ${resolve(opts.dir)}`, opts.json);
  if (read.state === "invalid") {
    if (opts.json) console.log(JSON.stringify({ ok: false, file: read.path, errors: read.errors }));
    else console.error(chalk.red(`${read.path} is invalid:\n${read.errors.join("\n")}`));
    return 2;
  }
  if (opts.json) console.log(JSON.stringify(read.contract));
  else console.log(JSON.stringify(read.contract, null, 2));
  return 0;
}

/** `parity qa profiles [--md|--json]`. */
export function qaProfilesCommand(opts: { md?: boolean; json?: boolean }): number {
  if (opts.md) process.stdout.write(profilesMarkdown());
  else if (opts.json) console.log(JSON.stringify(PROFILES, null, 2));
  else
    for (const p of PROFILES)
      console.log(
        `${p.id.padEnd(18)} ${p.intakeKind.padEnd(22)} ${p.needsProd ? "pair with prod" : "single site "}  ${p.title}`,
      );
  return 0;
}

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import chalk from "chalk";
import { type Intake, parseIntake } from "../intake/schema.ts";
import { type SiteProfile, detectSiteProfile } from "../learned/platform.ts";
import { classifyLiveStack } from "../migrate/sources/classify.ts";
import { PROFILES, QA_PROFILE_IDS, type QaProfile, profilesMarkdown, resolveProfile } from "./profiles.ts";

/**
 * `parity qa init` — write `<dir>/intake.json` for QA of a site that no migration orchestrates.
 *
 * It writes that one file and nothing else (no migration.json, plan or events): the intake is the
 * contract, and `parity readiness` reads its `qa` block to switch to standalone mode.
 *
 * The profile is the owner's answer and is never filled in here. Without `--kind` the command asks
 * (interactive terminal) or refuses (anything else); a detector may SUGGEST, never decide, which is
 * the rule the intake schema states for `kind`. The store-versus-content axis is different: it is
 * a fact about the page, so it is detected (or given with `--site`) and recorded with its evidence.
 */
export interface QaInitOptions {
  dir: string;
  /** The live site under QA (the prod to pair with). */
  url?: string;
  /** The candidate under test. */
  cand?: string;
  /** A profile id or its intake `kind`. */
  kind?: string;
  /** `commerce` or `content`; absent = detect from the page. */
  site?: string;
  /** Comma-separated paths. */
  pages?: string;
  target?: number;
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
    return { kind, evidence: `detected from ${new URL(res.url).host}${signals ? `: ${signals}` : ": no commerce signal on the home page"}` };
  } catch {
    return null;
  }
}

const fail = (msg: string, json?: boolean): number => {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(chalk.red(msg));
  return 2;
};

export async function qaInitCommand(opts: QaInitOptions): Promise<number> {
  const dir = resolve(opts.dir);
  if (existsSync(join(dir, "migration.json")))
    return fail(`${dir} holds a migration (migration.json): standalone QA is for a dir with none. Use \`parity readiness\` here as before.`, opts.json);
  const file = join(dir, "intake.json");
  if (existsSync(file) && !opts.force)
    return fail(`${file} exists: not overwritten (pass --force to replace it)`, opts.json);

  // The profile: the owner's answer, asked for, never inferred.
  let kind = opts.kind?.trim();
  if (!kind) kind = (await (opts.ask ?? askOnTerminal)(PROFILES)) ?? undefined;
  if (!kind)
    return fail(`--kind is required: the profile is your answer, parity does not guess it. One of: ${QA_PROFILE_IDS.join(", ")}`, opts.json);
  const profile = resolveProfile(kind);
  if (!profile) return fail(`--kind ${kind}: not a profile. One of: ${QA_PROFILE_IDS.join(", ")}`, opts.json);

  if (!profile.needsProd && opts.url) return fail(`${profile.id} has no legacy site to pair with: pass --cand <the site>, not --url`, opts.json);
  if (profile.needsProd && !opts.url) return fail(`${profile.id} compares against the live site: --url <prod> is required`, opts.json);
  if (!profile.needsProd && !opts.cand) return fail(`${profile.id}: --cand <the site under test> is required`, opts.json);

  if (opts.site && !(SITE_KINDS as readonly string[]).includes(opts.site))
    return fail(`--site ${opts.site}: use ${SITE_KINDS.join("|")}`, opts.json);
  if (opts.target !== undefined && !(opts.target >= 0 && opts.target <= 100))
    return fail(`--target ${opts.target}: a score from 0 to 100`, opts.json);

  const pages = opts.pages
    ? opts.pages
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
    : undefined;
  const badPage = pages?.find((p) => !p.startsWith("/"));
  if (badPage) return fail(`--pages: "${badPage}" is not a path (start with /)`, opts.json);

  let site: { kind: SiteProfile; evidence?: string } | undefined;
  if (opts.site) site = { kind: opts.site as SiteProfile, evidence: "stated by the owner (--site)" };
  else {
    const found = await (opts.detectSite ?? detectOnPage)((opts.url ?? opts.cand) as string);
    if (found) site = found;
    else if (!opts.json) console.error(chalk.yellow("could not read the site to tell store from content: recording nothing (pass --site to say)"));
  }

  const intake: Intake = {
    version: 1,
    kind: profile.intakeKind,
    site: opts.url ? { prodUrl: opts.url } : {},
    ...(pages?.length ? { scope: { pages } } : {}),
    qa: {
      profile: profile.id,
      ...(opts.cand ? { candUrl: opts.cand } : {}),
      ...(opts.target !== undefined ? { target: opts.target } : {}),
      ...(site ? { site } : {}),
      createdAt: (opts.now ?? new Date()).toISOString(),
    },
  };
  const parsed = parseIntake(intake);
  if (!parsed.intake) return fail(`the intake would be invalid:\n${parsed.errors.join("\n")}`, opts.json);

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(parsed.intake, null, 2)}\n`);

  if (opts.json) console.log(JSON.stringify({ ok: true, file, profile: profile.id, site: site?.kind ?? null }));
  else {
    console.log(chalk.green(`wrote ${file}`) + chalk.dim(`  (${profile.id}${site ? `, ${site.kind} site` : ""})`));
    if (opts.target === undefined) console.log(chalk.yellow("no --target: the readiness score item stays `unknown` until you set one"));
    if (!pages?.length) console.log(chalk.yellow("no --pages: the readiness coverage item fails until the intake lists the pages to compare"));
    const out = join(dir, "parity-output");
    console.log(chalk.dim(`next: run parity with --output ${out}, then \`parity readiness --dir ${dir}\``));
  }
  return 0;
}

/** `parity qa profiles [--md|--json]`. */
export function qaProfilesCommand(opts: { md?: boolean; json?: boolean }): number {
  if (opts.md) process.stdout.write(profilesMarkdown());
  else if (opts.json) console.log(JSON.stringify(PROFILES, null, 2));
  else for (const p of PROFILES) console.log(`${p.id.padEnd(18)} ${p.intakeKind.padEnd(22)} ${p.needsProd ? "pair with prod" : "single site "}  ${p.title}`);
  return 0;
}

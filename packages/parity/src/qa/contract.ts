import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { normPath } from "../migrate/coverage.ts";
import { QA_PROFILE_IDS, qaProfile } from "./profiles.ts";

/**
 * `.parity/qa.json` — the contract of a QA that no migration orchestrates (`parity qa init`).
 *
 * Its own file, never a block of `intake.json`: discovery reads `intake.json` as a migration
 * contract, and a QA dir must never be readable as one. So nothing here is shared with the intake
 * schema, and `qa init` never reads, writes or overwrites an intake.
 *
 * Strict on purpose (unknown keys are errors): a hand-edited `kind` beside `profile`, or a typo'd
 * `taget`, would otherwise be dropped in silence and the reading would quietly differ from what the
 * owner wrote. A file that does not parse is surfaced by every reader as an error, never skipped.
 */
export const QA_FILE = "qa.json";

/**
 * The identity of a site for standalone QA: lowercase host AND port, with a leading `www.` and the
 * default ports (80, 443) dropped, so `https://WWW.Shop.example:443/` and `https://shop.example` are
 * one site while `localhost:3000` and `localhost:4000` are two. Deliberately not `hostOf` (migrate/
 * coverage.ts, hostname only): a migration reads prod and cand by hostname, a local candidate on
 * another port of the same machine is exactly what standalone QA has to tell apart.
 */
export function siteKey(u: string | undefined): string | null {
  try {
    if (!u) return null;
    const { hostname, port } = new URL(u);
    // `www.` is kept: `www.store.com` and `store.com` are two hosts, and a candidate on the apex of a
    // `www.` prod is a real setup. Matching a run to the contract forgives the difference
    // (`sameHost`) unless the contract itself pairs exactly those two.
    const host = hostname.toLowerCase();
    return port && port !== "80" && port !== "443" ? `${host}:${port}` : host;
  } catch {
    return null;
  }
}

/** `siteKey` without a leading `www.`: what two spellings of one site share. */
export const looseKey = (k: string | null | undefined): string | null => (k ? k.replace(/^www\./, "") : null);

/**
 * Does a run's host stand for a contract host? A run typed `example.com` is the `www.example.com` of
 * the contract, except when the contract pairs those two very hosts (prod on `www.`, candidate on the
 * apex): then only the exact host tells the sides apart.
 */
export function sameHost(runKey: string | null | undefined, contractKey: string | null | undefined, strict = false): boolean {
  if (!runKey || !contractKey) return false;
  return strict ? runKey === contractKey : looseKey(runKey) === looseKey(contractKey);
}

const SITE_KINDS = ["commerce", "content"] as const;

/**
 * Pages are compared by path, so `/a` and `/a/` are one page. Normalised and de-duplicated on read
 * as well as on write: a hand-edited list with both would otherwise ask the score for two pages a
 * run can only ever report as one, and the score item would stay `unknown` forever.
 */
export function normalizePages(pages: readonly string[]): string[] {
  return [...new Set(pages.map((p) => normPath(p.trim())))];
}

const SiteAnswer = z.strictObject({
  kind: z.enum(SITE_KINDS),
  evidence: z.string().min(1),
});

/** Clock skew tolerated when refusing an attestation dated in the future. */
export const ATTEST_SKEW_MS = 5 * 60_000;
/** `by` and `note` must say something: one character is not an account of what was checked. */
export const ATTEST_MIN_CHARS = 3;

const Attestation = z.strictObject({
  by: z.string().trim().min(ATTEST_MIN_CHARS).describe("Who checked it by hand."),
  at: z.iso
    .datetime({ offset: true })
    .refine((v) => Date.parse(v) <= Date.now() + ATTEST_SKEW_MS, "is in the future: an attestation cannot predate itself"),
  note: z.string().trim().min(ATTEST_MIN_CHARS).describe("What was checked, on which host, with which outcome."),
  cand: z
    .string()
    .min(1)
    .optional()
    .describe("siteKey of the candidate when attested. Absent (or another candidate than candUrl) and readiness does not honour it."),
});

/**
 * A milestone id is what `qa run --scope <id>` takes, so it must never read as a path or a list:
 * no leading `/`, no comma, no space.
 */
export const MILESTONE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The flows readiness judges for a milestone (`hub/readiness.ts`, `qa/readiness.ts`: `login`,
 * `checkout`, `purchase-journey`). Any other name is judged by nothing: a typo'd
 * `purchse-journey` would leave the milestone with no flow item at all, in neither `items` nor
 * `excluded`, and its tile could read ready without the journey the owner asked for.
 */
export const MILESTONE_FLOWS = ["purchase-journey", "login", "checkout"] as const;

/**
 * The intake's milestone shape (`scope.milestones`, src/intake/schema.ts) with two refusals the
 * intake does not need: a milestone must name at least one page (an empty one would scope a run or a
 * readiness reading to nothing, which reads as nothing wrong), and its id must be usable as `--scope`.
 */
const QaMilestone = z.strictObject({
  id: z.string().regex(MILESTONE_ID, "letters, digits, '.', '_' or '-', not starting with '/' (it is what --scope takes)"),
  name: z.string().trim().min(1),
  pages: z
    .array(z.string().trim().min(1))
    .min(1, "a milestone names at least one page")
    .describe("Paths ('/cart', normalised like `pages`) or page kinds ('home','plp','pdp','cart','checkout'). Without a plan a kind never resolves: it is reported as missing, never dropped."),
  flows: z.array(z.enum(MILESTONE_FLOWS)).describe("Flows readiness judges for this milestone, e.g. 'purchase-journey', 'login', 'checkout'."),
  target: z.number().min(0).max(100).optional().describe("Score every page of the milestone must reach together. Absent: no score gate."),
});

const QaContractSchema = z
  .strictObject({
    version: z.literal(1),
    profile: z.enum(QA_PROFILE_IDS).describe("QA profile (src/qa/profiles.ts): the owner's answer, never inferred."),
    prodUrl: z.url().optional().describe("The live site to pair with. Required unless the profile has no prod (new-site)."),
    candUrl: z.url().optional().describe("The candidate under test. Required for new-site; when set, runs against another candidate are not read."),
    site: SiteAnswer.optional().describe("Store versus content, as the OWNER stated it (`--site`). Only this drops the store-only items."),
    siteSuggestion: SiteAnswer.optional().describe("What `qa init` read on the home page. A suggestion: readiness ignores it."),
    pages: z
      .array(z.string().startsWith("/"))
      .optional()
      .transform((p) => (p ? normalizePages(p) : p)),
    target: z.number().min(0).max(100).optional().describe("Score the candidate must reach. No default: absent, the score item is `unknown`."),
    attestations: z
      .record(z.string(), Attestation)
      .optional()
      .describe("Human attestations, by readiness item id, for the items a profile marks `attest` (`parity qa attest`)."),
    milestones: z
      .array(QaMilestone)
      .min(1, "an empty list is no milestone: remove the field instead")
      .optional()
      .transform((ms) => ms?.map((m) => ({ ...m, pages: [...new Set(m.pages.map((p) => (p.startsWith("/") ? normPath(p) : p)))] })))
      .describe("What ships first (`parity qa milestone`). Read by `parity milestones` in preference to intake.json; `qa run --scope <id>` runs one."),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .superRefine((c, ctx) => {
    const p = qaProfile(c.profile);
    if (!p) return;
    if (p.needsProd && !c.prodUrl)
      ctx.addIssue({ code: "custom", path: ["prodUrl"], message: `required: profile ${p.id} compares against the live site` });
    if (!p.needsProd && c.prodUrl)
      ctx.addIssue({ code: "custom", path: ["prodUrl"], message: `profile ${p.id} has no live site to pair with` });
    if (c.prodUrl && c.candUrl && siteKey(c.prodUrl) === siteKey(c.candUrl))
      ctx.addIssue({
        code: "custom",
        path: ["candUrl"],
        message: `is the same site as prodUrl (${siteKey(c.prodUrl)}): a candidate must be another host or port, or a sweep of prod would pass as the candidate's QA`,
      });
    if (!p.needsProd && !c.candUrl)
      ctx.addIssue({ code: "custom", path: ["candUrl"], message: `required: profile ${p.id} has no other site to read` });
    // Two milestones with one id would make `--scope <id>` and `readiness --milestone <id>` pick
    // whichever comes first, in silence.
    const seen = new Set<string>();
    for (const [i, m] of (c.milestones ?? []).entries()) {
      if (seen.has(m.id)) ctx.addIssue({ code: "custom", path: ["milestones", i, "id"], message: `duplicate milestone id ${m.id}` });
      seen.add(m.id);
    }
    for (const id of Object.keys(c.attestations ?? {})) {
      const rule = p.readiness[id as keyof typeof p.readiness];
      if (!(typeof rule === "object" && "attest" in rule))
        ctx.addIssue({ code: "custom", path: ["attestations", id], message: `profile ${p.id} does not take an attestation for ${id}: a run judges it` });
    }
  });
export type QaContract = z.output<typeof QaContractSchema>;
export type QaContractInput = z.input<typeof QaContractSchema>;

export function parseQaContract(raw: unknown): { contract: QaContract; errors?: undefined } | { contract?: undefined; errors: string[] } {
  const r = QaContractSchema.safeParse(raw);
  if (r.success) return { contract: r.data };
  return { errors: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
}

export type QaRead =
  | { state: "absent" }
  | { state: "ok"; contract: QaContract; path: string }
  /** `profile` is the raw value when the file named one, so a reader can still say which QA broke. */
  | { state: "invalid"; errors: string[]; path: string; profile?: string };

/** Read `<dir>/qa.json`. Absent and invalid are different answers: an invalid file is never "no QA". */
export function readQaContract(dir: string): QaRead {
  const path = join(dir, QA_FILE);
  if (!existsSync(path)) return { state: "absent" };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { state: "invalid", path, errors: [`not JSON: ${(e as Error).message}`] };
  }
  const parsed = parseQaContract(raw);
  if (parsed.contract) return { state: "ok", contract: parsed.contract, path };
  const profile = raw && typeof raw === "object" && typeof (raw as { profile?: unknown }).profile === "string" ? (raw as { profile: string }).profile : undefined;
  return { state: "invalid", path, errors: parsed.errors, ...(profile ? { profile } : {}) };
}

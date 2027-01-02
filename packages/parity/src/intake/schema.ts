import { z } from "zod";
import { listTargets } from "../migrate/targets/index.ts";

/**
 * `.parity/intake.json` — everything `discovery` would otherwise ask in chat,
 * written up front by a UI wizard or the launcher.
 *
 * Two rules shape this file:
 *  - Every field except `site.prodUrl` is optional AND has no default. `prodUrl` is
 *    required unless `source.design` is present (a new site from a design has no
 *    legacy site to point at). Absence
 *    means "not answered", and discovery asks exactly the absent items (see
 *    `intakeGaps`). A default here would turn "nobody said" into "somebody
 *    chose", which is how an unconfirmed `decisions: "delegated"` would slip in.
 *  - The schema is the wizard's source of truth: `parity intake schema` emits it
 *    as JSON Schema, so a field added here shows up in the UI without a second list.
 */
const INTAKE_VERSION = 1;

const targetIds = listTargets().map((t) => t.id) as [string, ...string[]];

const IntakeSchema = z.object({
  version: z.literal(INTAKE_VERSION).optional().describe("Schema version; absent reads as 1."),
  kind: z
    .enum(["framework", "storefront-replatform", "commerce-backend-swap", "new-site", "framework-upgrade", "optimize"])
    .optional()
    .describe(
      "Migration type. framework: deco Fresh to deco TanStack, with code. storefront-replatform: a hosted storefront (e.g. VTEX IO Store Framework) to FastStore or deco TanStack, often with no code access. commerce-backend-swap: keep the storefront, swap the commerce platform/app. new-site: no prior storefront code we own. framework-upgrade: a deco TanStack site moves to a newer @decocms/blocks major in place (v7 to v8); see source.framework. optimize: nothing is migrated; a site (or a starter template) already on a supported stack is made faster in its own repository (source.repo and target.repo are the same), on a branch of its own and pull requests.",
    ),
  site: z.object({
    prodUrl: z
      .url()
      .optional()
      .describe(
        "The legacy live site being replaced (never the target's own staging). Required unless source.design is set.",
      ),
    brand: z.string().optional().describe("Brand / store name."),
    client: z.string().optional().describe("Client or org that owns the site."),
  }),
  source: z
    .object({
      design: z
        .object({
          file: z
            .string()
            .min(1)
            .describe(
              "Absolute path of the .fig (the hub wizard stages the upload there). The launcher copies it to <target>/.parity/design/source.fig and imports it.",
            ),
          frames: z
            .array(z.string())
            .optional()
            .describe("Frame node ids (or names) in scope; absent = every frame."),
          mode: z
            .enum(["new-site", "redesign"])
            .optional()
            .describe(
              "new-site: the design is the whole spec, no legacy site. redesign: a legacy site exists (site.prodUrl) and the design is what it should become.",
            ),
          remote: z
            .object({ fileId: z.string().min(1) })
            .optional()
            .describe("The same file published to a hosted figma-file MCP."),
        })
        .optional()
        .describe(
          "Figma as the source (a .fig file). Answers `source`: there is no repo to ask for.",
        ),
      stack: z
        .enum([
          "deco-fresh",
          "vtex-io",
          "faststore",
          "wake",
          "salesforce-commerce",
          "shopify",
          "other",
        ])
        .optional()
        .describe("What the live site is built with (a hint; discovery still fingerprints it)."),
      framework: z
        .object({
          name: z.literal("deco-tanstack"),
          from: z.number().int().positive().describe("Major the site is on (7)."),
          to: z.number().int().positive().describe("Major it moves to (8)."),
        })
        .optional()
        .describe("Only for kind framework-upgrade: the deco TanStack majors involved."),
      repo: z.string().optional().describe("Source repo: git URL, owner/name, or a local path."),
      dir: z
        .string()
        .optional()
        .describe("Local checkout of the source (read-only). Written by the launcher."),
      vtexAccount: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
        .optional()
        .describe(
          "The store's VTEX account, as `parity intake detect` found it (vtexAccount). A FastStore target reads commerce from that account's public APIs: no secret is asked.",
        ),
      codeAccess: z
        .enum(["repo", "none"])
        .optional()
        .describe(
          "repo: we have the source code (give source.repo). none: we do not (typical for a hosted storefront such as VTEX IO); the live site is the source and discovery uses the live-capture path. The user's own statement, never inferred.",
        ),
    })
    .optional(),
  target: z
    .object({
      id: z.enum(targetIds).optional().describe("Registered output target."),
      repo: z
        .string()
        .optional()
        .describe("Target repo (git URL or owner/name). Absent: repo-setup creates it."),
      branch: z
        .string()
        .optional()
        .describe(
          "The branch of an existing target.repo the migration lands on (repo-setup cuts it from the default branch). Absent: parity/migration.",
        ),
      migrationOnly: z
        .boolean()
        .optional()
        .describe(
          "The existing target.repo exists only for this migration: the hub may merge into its default branch (autonomy.merge: hub). Absent: only a repository the hub creates is.",
        ),
      dir: z.string().optional().describe("Local checkout of the target. Written by the launcher."),
      commerce: z
        .enum(["vtex", "nuvemshop"])
        .optional()
        .describe("Backend the NEW store runs on; differs from prod's on a replatform."),
      hosting: z
        .enum(["start", "end"])
        .optional()
        .describe(
          "When the site is created on the deco control plane (tanstack-deco): start = the repo is born with deploy (every push to main deploys, PRs get previews); end = only at go-live. Parity's default: start.",
        ),
    })
    .optional(),
  upgrade: z
    .object({
      vtexInvoke: z
        .enum(["keep", "v8"])
        .optional()
        .describe("framework-upgrade: keep vendors v7's VTEX invoke handler; v8 (parity's default) uses server functions."),
      content: z
        .enum(["hosted", "bundled"])
        .optional()
        .describe("framework-upgrade: hosted = content from the control plane (needs DECO_SITE + DECO_SITE_TOKEN); bundled = .deco/blocks in the repo. Parity's default: hosted."),
    })
    .optional()
    .describe("Answers for kind framework-upgrade only."),
  scope: z
    .object({
      code: z.literal(true).optional().describe("Always true: the code is the migration."),
      cmsContent: z
        .boolean()
        .optional()
        .describe("Also migrate page content into the target's CMS."),
      catalog: z
        .boolean()
        .optional()
        .describe("Also move the product catalog (only meaningful on a backend change)."),
      pages: z
        .array(z.string())
        .optional()
        .describe("Priority pages, in order, e.g. ['/', '/cart']."),
      milestones: z
        .array(
          z.object({
            id: z.string().min(1),
            name: z.string().min(1),
            pages: z.array(z.string()).describe("Paths ('/cart') or page kinds ('home','plp','pdp','cart','checkout')."),
            flows: z.array(z.string()).describe("Flows that must pass on the candidate, e.g. 'purchase-journey'."),
            target: z
              .number()
              .min(0)
              .max(100)
              .optional()
              .describe("Score every page of the milestone must reach together. Absent: no score gate."),
          }),
        )
        .optional()
        .describe("What ships first, in order. Absent: one 'purchase' milestone (home..checkout)."),
      stage: z.enum(["pages", "components", "polish"]).optional(),
      prMode: z
        .enum(["merge", "stack"])
        .optional()
        .describe("merge = auto-merge reviewed fixes; stack = one combined preview."),
      fixMode: z.enum(["plugin", "board"]).optional().describe("Who fixes filed cards."),
      navigation: z
        .enum(["as-source", "decide"])
        .optional()
        .describe(
          "as-source (parity's default): each route navigates as it does on production, full reload or client-side. decide: an agent chooses per route.",
        ),
      rendering: z
        .enum(["as-source", "free"])
        .optional()
        .describe(
          "as-source (parity's default): each section is server-rendered or deferred as on production. free: only the result on screen counts.",
        ),
      markup: z
        .enum(["as-source", "free"])
        .optional()
        .describe(
          "as-source: keep the HTML structure as close to production as the target allows (elements, nesting, order, headings, the ids and classes scripts or analytics read); an aim, never a reason for extra code. free: only the result on screen counts. Absent: no rule either way.",
        ),
    })
    .optional(),
  budget: z
    .object({
      fixRounds: z.number().int().positive().optional(),
      maxParallel: z.number().int().positive().optional(),
      maxUsd: z
        .number()
        .positive()
        .optional()
        .describe(
          "The run's total dollar ceiling, at list price; absent = no ceiling. At it nothing new starts and the owner is asked for a new one.",
        ),
      maxPrFiles: z.number().int().positive().nullable().optional(),
      maxPrLines: z.number().int().positive().nullable().optional(),
    })
    .optional(),
  board: z
    .object({
      destination: z.enum(["terminal", "studio"]).optional(),
      org: z.string().optional().describe("Studio org slug, when the login has several."),
    })
    .optional(),
  autonomy: z
    .object({
      mode: z.enum(["autonomous", "supervised"]).optional(),
      decisions: z.enum(["delegated", "owner"]).optional().describe("Who settles as-is / upgrade."),
      onDoubt: z.literal("conservative").optional(),
      hardStops: z.array(z.string()).optional(),
      authorized: z
        .array(z.string())
        .optional()
        .describe("Hard stops pre-approved BY NAME, e.g. create-repo:owner/slug."),
      merge: z
        .enum(["hub", "person"])
        .optional()
        .describe(
          "Who merges an approved PR. hub = the hub merges by itself once review, QA and the build passed on its head, only into the target repo and branch the contract records (never the default branch of an existing repo). person (parity's default) = a person merges.",
        ),
      huntMinutes: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Round-closing hunter budget; 0 = off."),
      contextRestart: z
        .object({
          mode: z.enum(["round", "context", "off"]).optional(),
          contextTokens: z.number().int().positive().optional(),
        })
        .optional(),
      doneWhen: z.string().optional(),
      measuredAt: z
        .string()
        .optional()
        .describe("Where the candidate is measured: dev server | PR preview | a URL."),
      outOfBounds: z.array(z.string()).optional(),
      confirmedBy: z
        .object({
          who: z.string().min(1),
          at: z.iso.datetime({ offset: true }),
        })
        .optional()
        .describe(
          "Written by the UI/launcher when a person confirmed the contract summary. Present = discovery sends no contract message; absent = discovery asks as before.",
        ),
    })
    .optional(),
  accounts: z
    .object({
      loginTest: z
        .enum(["create", "env", "none"])
        .optional()
        .describe("create: sign up QA accounts; env: credentials in env; none: skip login flows."),
    })
    .optional(),
  notes: z.string().optional(),
})
  .refine((i) => i.site.prodUrl !== undefined || i.source?.design !== undefined, {
    path: ["site", "prodUrl"],
    message: "required unless source.design is set",
  })
  .refine((i) => !(i.source?.codeAccess === "none" && (i.source.repo || i.source.dir)), {
  path: ["source", "repo"],
  message: "source.repo only when there is code (codeAccess is none)",
})
  // An optimization changes the site's own code: with no repository there is nothing to change, and with another
  // one as the target it would be a migration under another name.
  .refine((i) => i.kind !== "optimize" || (!!i.source?.repo && i.target?.repo === i.source.repo), {
    path: ["target", "repo"],
    message: "kind optimize needs source.repo, and target.repo the same repository",
  });

export type Intake = z.infer<typeof IntakeSchema>;

/** Parse + validate; `errors` are `path: message` lines, empty when `intake` is set. */
export function parseIntake(raw: unknown): { intake?: Intake; errors: string[] } {
  const r = IntakeSchema.safeParse(raw);
  if (r.success) return { intake: r.data, errors: [] };
  return { errors: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
}

export const intakeJsonSchema = () => z.toJSONSchema(IntakeSchema);

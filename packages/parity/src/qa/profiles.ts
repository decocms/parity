/**
 * QA profiles: which checks, flows and readiness items apply to each kind of migration, as data.
 *
 * The one table behind `parity qa init`, `parity qa profiles [--md]` and the standalone readiness
 * (`qa/readiness.ts`). `docs/qa-profiles.md` is GENERATED from it (`parity qa profiles --md`, and a
 * test fails when the file drifts), so there is no second list to keep in step.
 *
 * Two rules the table exists to enforce:
 *  - An item that does not apply is EXCLUDED with a reason, never a pass. A migration kind that has
 *    no checkout to compare must not get a green "checkout" for not having run it.
 *  - Nothing here is inferred about a site: the profile is the owner's answer (`qa init --kind`),
 *    the same rule the intake schema states for `kind`, and so is store versus content (`--site`).
 *
 * Kept free of imports from the rest of parity (types only) so the whole `src/qa/` folder can be
 * lifted into a package of its own: the profile names map 1:1 to the intake `kind` values (so
 * `--kind` accepts either vocabulary), but a QA contract is `qa.json`, never `intake.json`: discovery
 * must never read a QA dir as a migration contract.
 */
import type { ModuleName } from "../checks/modules.ts";

export const QA_PROFILE_IDS = [
  "fresh-to-tanstack",
  "io-to-faststore",
  "platform-change",
  "new-site",
  "cms-upgrade",
] as const;
export type QaProfileId = (typeof QA_PROFILE_IDS)[number];

/** The intake `kind` each profile is (intake/schema.ts); the two vocabularies are one-to-one. */
type IntakeKind =
  | "framework"
  | "storefront-replatform"
  | "commerce-backend-swap"
  | "new-site"
  | "framework-upgrade";

/** Every readiness item id, in display order. */
export const ITEM_IDS = [
  "score",
  "cards",
  "login",
  "checkout",
  "purchase-journey",
  "coverage",
  "qa-sweep",
  "perf",
  "components",
  "site-index",
  "questions",
  "route-unenforced",
  "drift",
] as const;
export type ItemId = (typeof ITEM_IDS)[number];

/**
 * How a profile treats one readiness item.
 * - `"on"`: judged as usual.
 * - `{ on }`: judged, and the caveat is printed next to the verdict.
 * - `{ off }`: excluded, with the reason. Never a pass.
 * - `{ attest }`: no run can judge it (the reason says why), so only a human attestation recorded in
 *   `qa.json` (`parity qa attest <item>`) can: `pass` with who and when, else `unknown` with the
 *   reason, whatever the runs say. An item a profile needs but no machine can read must stay
 *   reachable, or the profile is never `ready`; turning it `off` instead would pass a backend swap
 *   whose checkout nobody ever completed.
 * - `{ optional }`: judged when the artifact it reads exists (a plan, a site index), else excluded.
 */
export type ItemRule =
  | "on"
  | { on: string }
  | { off: string }
  | { attest: string }
  | { optional: string };

export interface QaProfile {
  id: QaProfileId;
  intakeKind: IntakeKind;
  title: string;
  /** False: there is no legacy site to pair with (`--url` is not needed, `--cand` is the site). */
  needsProd: boolean;
  run: {
    /** `run` = prod x cand; `e2e` = one site, absolute criteria. */
    base: "run" | "e2e";
    /** Modules to run; absent = every module. */
    only?: ModuleName[];
    /** Individual checks to leave out of the modules above. */
    skipChecks?: string[];
    /** Flows to restrict the run to; absent = the modules' own. */
    flows?: string[];
  };
  /** Whether `parity sweep` (adversarial probes, account, checkout to Pix) belongs to this kind. */
  sweep: boolean;
  readiness: Record<ItemId, ItemRule>;
  notes: string[];
}

const NO_ORCHESTRATOR = "só existe no orquestrador de migração";
const NO_PLAN = "sem plano de migração (liga se o arquivo existir)";
/**
 * Drift is "commits on the SOURCE repo since the migration was cut" (`parity drift`, read from
 * `source-drift-*.md` and `migration.json` `source.snapshot`). A standalone QA records neither a
 * source repo nor a cut. The one live stand-in, "prod changed since the candidate was built", is no
 * honest signal: there is no recorded snapshot of prod to diff against, and the live prod is
 * re-compared on every paired run anyway, so a divergence it grew already lands in the score and the
 * findings. A prod-vs-prod-over-time reading would mostly measure catalog, price and banner churn,
 * flag it as drift, and stay red forever. Excluded, with the reason saying where the signal is.
 */
const NO_DRIFT =
  "sem repositório de origem nem corte registrado: drift mede commits da origem desde o corte (parity drift); aqui a produção é comparada ao vivo a cada run, e o que mudou nela já cai no score e nos achados";

/** Items every profile treats the same way: they read orchestrator-only files. */
const ORCHESTRATOR_ONLY = {
  components: { optional: NO_PLAN },
  "site-index": { optional: NO_PLAN },
  questions: { off: NO_ORCHESTRATOR },
  "route-unenforced": { off: NO_ORCHESTRATOR },
  drift: { off: NO_DRIFT },
} satisfies Partial<Record<ItemId, ItemRule>>;

const ALL_MODULES: ModuleName[] = ["e2e", "seo", "visual", "vitals", "cache", "console", "html", "network"];

export const PROFILES: readonly QaProfile[] = [
  {
    id: "fresh-to-tanstack",
    intakeKind: "framework",
    title: "deco Fresh to deco TanStack",
    needsProd: true,
    run: { base: "run" },
    sweep: true,
    readiness: {
      score: "on",
      cards: "on",
      login: "on",
      checkout: "on",
      "purchase-journey": "on",
      coverage: "on",
      "qa-sweep": "on",
      perf: "on",
      ...ORCHESTRATOR_ONLY,
    },
    notes: ["Pin the A/B bucket (`--prod-cookie`) only when the experiment runs on the same domain."],
  },
  {
    id: "io-to-faststore",
    intakeKind: "storefront-replatform",
    title: "VTEX IO (or another hosted storefront) to FastStore",
    needsProd: true,
    run: { base: "run" },
    sweep: true,
    readiness: {
      score: "on",
      cards: "on",
      login: "on",
      checkout: { on: "só no host real: o preview não alcança o checkout" },
      "purchase-journey": "on",
      coverage: "on",
      "qa-sweep": "on",
      perf: "on",
      ...ORCHESTRATOR_ONLY,
    },
    notes: [],
  },
  {
    id: "platform-change",
    intakeKind: "commerce-backend-swap",
    title: "Commerce backend swap",
    needsProd: true,
    run: { base: "run", only: ALL_MODULES.filter((m) => m !== "visual") },
    sweep: true,
    readiness: {
      score: "on",
      cards: "on",
      login: "on",
      checkout: { attest: "o checkout automático não cobre todo backend: onde fica inconclusivo, só um atestado humano o resolve" },
      "purchase-journey": "on",
      coverage: "on",
      "qa-sweep": { on: "o checkout automático não cobre todo backend e pode ficar inconclusivo" },
      perf: "on",
      ...ORCHESTRATOR_ONLY,
    },
    notes: [
      "Visual diff is off: the catalog differs between the two backends, so pixels would compare products, not the migration.",
      "SEO is required: URLs change with the backend.",
    ],
  },
  {
    id: "new-site",
    intakeKind: "new-site",
    title: "New site (no legacy site to pair with)",
    needsProd: false,
    run: {
      base: "e2e",
      only: ALL_MODULES.filter((m) => m !== "visual"),
      skipChecks: ["datalayer-diff"],
    },
    sweep: true,
    readiness: {
      score: { off: "sem site de produção para parear: não há nota de paridade" },
      cards: "on",
      login: "on",
      checkout: "on",
      "purchase-journey": "on",
      coverage: { off: "sem site de produção: não há o que parear" },
      "qa-sweep": "on",
      perf: { on: "critério absoluto: não há produção para comparar" },
      ...ORCHESTRATOR_ONLY,
      drift: { off: "site novo: não há origem de onde divergir" },
    },
    notes: ["Checks judge the site on absolute criteria (one side only), as `parity e2e` does."],
  },
  {
    id: "cms-upgrade",
    intakeKind: "framework-upgrade",
    title: "deco TanStack major upgrade in place (v7 to v8)",
    needsProd: true,
    run: { base: "run", flows: ["homepage", "plp", "pdp"] },
    sweep: false,
    readiness: {
      score: "on",
      cards: "on",
      login: { off: "perfil cms-upgrade: só homepage, plp e pdp são comparadas" },
      checkout: { off: "perfil cms-upgrade: só homepage, plp e pdp são comparadas" },
      "purchase-journey": { off: "perfil cms-upgrade: só homepage, plp e pdp são comparadas" },
      coverage: "on",
      "qa-sweep": { off: "perfil cms-upgrade: o sweep não faz parte do upgrade" },
      perf: "on",
      ...ORCHESTRATOR_ONLY,
    },
    notes: ["`datalayer-diff` stays on: it is where an upgrade most often breaks tracking."],
  },
];

export function qaProfile(id: string): QaProfile | undefined {
  return PROFILES.find((p) => p.id === id);
}

/**
 * Resolve what the owner typed for `--kind`: a profile id, or the intake `kind` it maps to. Both
 * are the owner's answer; nothing is guessed from the site.
 */
export function resolveProfile(input: string): QaProfile | undefined {
  return qaProfile(input) ?? PROFILES.find((p) => p.intakeKind === input);
}

/** What `qa/readiness.ts` does with the content-site axis (a separate axis from the profile). */
export const STORE_ONLY_ITEMS: readonly ItemId[] = ["login", "checkout", "purchase-journey"];

const ruleText = (r: ItemRule): string => {
  if (r === "on") return "on";
  if ("on" in r) return `on (${r.on})`;
  if ("off" in r) return `off: ${r.off}`;
  if ("attest" in r) return `human attestation (\`parity qa attest\`): ${r.attest}`;
  return `if present: ${r.optional}`;
};

/** The doc: `docs/qa-profiles.md` is this output, byte for byte. */
export function profilesMarkdown(): string {
  const out: string[] = [
    "# QA profiles",
    "",
    "<!-- Generated by `parity qa profiles --md` from src/qa/profiles.ts. Do not edit by hand: a test fails when this file drifts. -->",
    "",
    "A profile says which checks, flows and readiness items apply to a kind of migration. It is the owner's",
    "answer (`parity qa init --kind <id>`), never guessed from the site. An item a profile turns off is listed",
    "under `excluded` in `parity readiness` with its reason; it is never counted as a pass. Reasons are written in",
    "the language readiness prints (pt-BR), since that is where the owner reads them.",
    "",
    "| Profile | Intake kind | Needs prod | Base command | Modules | Sweep |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const p of PROFILES) {
    const modules = p.run.only ? p.run.only.join(", ") : "all";
    const skip = p.run.skipChecks?.length ? `, minus ${p.run.skipChecks.join(", ")}` : "";
    const flows = p.run.flows ? `; flows ${p.run.flows.join(", ")}` : "";
    out.push(
      `| \`${p.id}\` | \`${p.intakeKind}\` | ${p.needsProd ? "yes" : "no"} | \`${p.run.base}\` | ${modules}${skip}${flows} | ${p.sweep ? "yes" : "no"} |`,
    );
  }
  out.push("", "## Readiness items", "", `| Item | ${PROFILES.map((p) => `\`${p.id}\``).join(" | ")} |`, `| --- | ${PROFILES.map(() => "---").join(" | ")} |`);
  for (const id of ITEM_IDS) out.push(`| \`${id}\` | ${PROFILES.map((p) => ruleText(p.readiness[id])).join(" | ")} |`);
  out.push(
    "",
    "## Content sites",
    "",
    `Store versus content is a separate axis, and the owner's answer too: only \`--site content\` (recorded in \`qa.json\` as \`site\`) excludes ${STORE_ONLY_ITEMS.map((i) => `\`${i}\``).join(", ")}, with the reason \`site de conteúdo: <evidence>\`, whatever the profile says. What \`qa init\` detects on the home page is recorded as \`siteSuggestion\` and changes nothing: a headless store can show no commerce signal on its home, and reading it as content would pass it without its checkout ever being tested.`,
    "",
    "The same answer reaches the runners: `parity run`, `parity e2e` and `parity sweep` resolve store versus content with one function (`--profile`, then `qa.json` `site`, then `migration.json` `siteProfile`, then `.parityrc.json` `profile`, and only then detection), record it in `report.json` as `siteKind` with its source, and on `content` skip the store flows and probes (a bare `e2e` only on an answer). On an answered `content`, `parity sweep file` and `parity qa file` file no store card; each finding left out is listed with its reason. A detected `content` drops no finding (see `sweep.md`).",
    "",
    "## Running it",
    "",
    "`parity qa run [--dir .parity] [--scope /,/p/x | <milestone>] [--no-sweep] [--dry-run]` does the measuring this table describes and then judges it: for each profile it runs the `Base command` and `Modules` above (`run` of the live site against the candidate, or `e2e` for `new-site`), then `parity sweep` of the candidate when the `Sweep` column says yes. It writes `<dir>/readiness.json` and exits with the code of `parity readiness` (0 ready, 1 something fails, 2 something could not be judged): the verdict is the readiness reader's, so everything above still holds (a run of another site, prod against itself, or a run that compared too few pages counts for nothing; an item no run covered is `unknown`, never a pass). It never files board cards; once `parity qa cards sync` has run, it re-reads the board after its steps (see Board cards). A step that throws, or a step that does not return within `--step-timeout` (90 min, per step), is recorded in `readiness.json` and keeps the exit from being 0.",
    "",
    "- Flows follow the readiness items that apply: `purchase-journey` and `login` for a store, the home for `--site content`, the profile's own list for `cms-upgrade`. `e2e` keeps its usual flows and adds `login`.",
    "- A profile's module and check limits are applied where the command has them (`run --only`). `e2e` has no module selection and `run` skips whole modules only, so what it cannot express is printed as `not applied`, never dropped in silence.",
    "- `--scope` takes site paths (`/`, `/p/x`; no URL, host, query, glob, `a->b` pair or file) or one milestone id. It narrows the `run` to those pages and skips the sweep, which crawls the whole site. A narrower run informs but does not close the score, which needs a run that compared every page in `qa.json`. It is refused for `new-site`, whose `e2e` tests one whole site.",
    "",
    "## Milestones",
    "",
    "`qa.json` may carry `milestones` (`[{id, name, pages, flows, target?}]`, the intake's shape), written with `parity qa milestone <id> --pages /,/cart [--flows purchase-journey] [--name <text>] [--target <score>]` (`--remove` deletes one; it edits nothing else in the contract). In a dir with no `migration.json` they come before `intake.json` `scope.milestones` in `parity milestones`, `parity readiness --milestone <id>` and the hub. With no plan, a milestone resolves against the pages of `qa.json`: a path it does not list, and every page kind (`home`, `pdp`: only a plan knows which page is which), stay `missing`, are reported by readiness (`cards` and `coverage` are `unknown` over them, never a pass) and are never dropped. `parity qa run --scope <id>` runs the pages the milestone resolved to and judges readiness scoped to its pages and flows; an unknown id, or a milestone that resolves to no page, exits 2 before a browser starts. A milestone scope never closes go-live: the score needs a run of every page in `qa.json` and the sweep is skipped, so it never exits 0 (2 is expected, 1 if something fails). `flows` takes only what readiness judges for a milestone: `purchase-journey`, `login`, `checkout`. `qa init --force` writes a new contract and drops the milestones with the attestations.",
    "",
    "## Attestations",
    "",
    "An item marked \`human attestation\` is one no run can judge for that profile. It stays \`unknown\` (never a pass) until \`parity qa attest <item> --by <who> --note <what was checked>\` records it in \`qa.json\`; readiness then shows it as a pass with who, when and the note. The attestation records the candidate it vouches for (the `candUrl` host and port), so `qa.json` must name one; if `candUrl` later points elsewhere, or the attestation has no candidate recorded, it does not count and the item is `unknown` again (`atestado de outro candidato; refaça qa attest`). `--by` and `--note` need at least 3 characters each, and an `at` in the future is refused. Re-running \`qa init --force\` writes a new contract and drops the attestations: a new candidate needs a new one.",
    "",
    "## Board cards",
    "",
    "`cards` reads the Studio board once `parity qa cards sync [--dir .parity] [--timeout 60] [--json]` has read it: the sync writes the board's cards for the candidate in `qa.json` into `<dir>/queue-sync.json` (as `observed` rows, plus a `board` record of the read). Only cards carrying the fingerprint marker that `parity sweep --board studio` and `parity qa file` write are this QA's, matched on the candidate's host; marked cards of another host are counted as `otherHosts`, and a card a person typed has no marker and is counted as `unattributed`. Neither is read. Every attempt is recorded, a failed one too (its error cut short). Until the first sync, `cards` keeps reading the high/critical findings of the newest run that compared the `qa.json` pages, labeled `leitura provisória`. Once a sync exists, `parity qa run` re-reads the board after its steps (a failed re-read is a step error, so its exit is never 0).",
    "",
    "Each high/critical finding of the newest run is matched to the card it was filed as, by fingerprint, or by finding id when the card was filed from that same run (a card-review rewrite keeps the id). A finding id is check + page, not a defect, so a card that matches only by id from another run counts the finding as filed but never answers for it: `unknown` (`só casam por id`). The board's lanes do not all say the same thing:",
    "",
    "- an open high/critical card of the site fails the item;",
    "- `archived` is the owner's decision (won't fix, as-is): the finding no longer blocks;",
    "- `done`/`merged` only claim a fix. Closed before the run started and the run still reproduces the finding: fail, a regression (or a fix that never reached the deploy). Closed after the run started, or with no date on the board: `unknown`, a fix no run has verified yet.",
    "",
    "Every way the board reading can be wrong is `unknown`, never a fallback and never a pass:",
    "",
    "- the last read failed (no Studio login, an error, no answer within `--timeout`): `a última leitura do board falhou`;",
    "- it was read for another candidate than the one `qa.json` names now;",
    "- it is older than the newest run of this site (that run's cards may not be on it yet), or older than 48 h (`leitura do board antiga`);",
    "- an open card of this site has no readable severity (no `Severidade:` line, no priority);",
    "- a high/critical finding of the newest run has no card: it was filed nowhere (the detail names the card-reviewer's hold when `card-review.json` holds it), and the board cannot vouch for it.",
    "",
    "A board with no card of this site, an empty board included, passes only when the newest run has no high/critical finding, and the detail says its basis is the run: there was nothing to file (`qa file` files nothing for an empty list).",
    "",
    "## Drift",
    "",
    "`drift` is excluded for every profile. In a migration it reads `source-drift-*.md` (`parity drift`: commits on the source repo since `migration.json`'s `source.snapshot`); a `qa.json` records no source repo and no cut. Comparing the live prod with itself over time is not a stand-in: there is no recorded snapshot of prod to diff against, and the catalog, prices and banners change daily, so such a reading would stay red forever. The live prod is compared on every paired run, so what changed on it already lands in the score and the findings.",
    "",
  );
  for (const p of PROFILES) {
    if (!p.notes.length) continue;
    out.push(`## \`${p.id}\` notes`, "", ...p.notes.map((n) => `- ${n}`), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

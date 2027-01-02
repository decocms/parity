/**
 * The new-migration form, and the `.parity/intake.json` it becomes. Pure and tested
 * (`packages/parity/tests/cockpit/wizard.test.ts`).
 *
 * The intake schema's rule is that an absent field means "not answered" and discovery asks for it,
 * so `buildIntake` leaves out whatever the form has no value for; the defaults below are shown on the
 * screen and become answers only because the person saw them and pressed Start.
 *
 * A preset is a table over options that already exist (`PRESETS`), never a mode of its own: the backend
 * sees `navigation`, `rendering`, `markup` and `source.design.mode`, as if each had been set by hand. One preset
 * is also a kind: "optimize" migrates nothing (#1069), so it decides the kind, the destination (the stack the site
 * is on) and the repository (the site's own), and the form hides those questions instead of asking them.
 */
import { DEFAULT_MILESTONE } from "../../../parity/src/migrate/milestones.ts";
import { S } from "./strings.ts";

export type Kind = "framework" | "storefront-replatform" | "commerce-backend-swap" | "new-site";
export type PresetId = "as-is" | "faster" | "figma" | "optimize";
/** What the detection can name (`DetectedPlatform` in intake/detect.ts), or "" before it answered. */
export type Platform = "" | "vtex-io" | "deco-fresh" | "deco-tanstack" | "faststore" | "wake" | "shopify" | "unknown";

export interface Form {
  prodUrl: string;
  /** Derived from the store; editable under the options. */
  brand: string;
  /** The live store's platform: the detection's, or the person's word when it failed. */
  platform: Platform;
  /** "" = derived (`deriveKind`); set only when the person changed it under the options. */
  kind: "" | Kind;
  /** The current store's code. Empty = no code: the live site is the source. */
  sourceRepo: string;
  targetId: string;
  /** The person picked it: no detection changes it. */
  targetChosen: boolean;
  preset: PresetId;
  repoMode: "new" | "existing";
  /** owner/name of the repository to create; "" = the suggested one (`newRepoName`). */
  newRepo: string;
  /** An existing repository and the branch the migration lands on. */
  targetRepo: string;
  targetBranch: string;
  commerce: "" | "vtex" | "nuvemshop";
  cmsContent: boolean;
  catalog: boolean;
  pages: string;
  /** The one milestone the form edits: pages (paths or kinds) and flows, one per line or comma-separated. */
  milestonePages: string;
  milestoneFlows: string;
  stage: "" | "pages" | "components" | "polish";
  prMode: "" | "merge" | "stack";
  /** Keep how each route navigates on production, or let an agent choose. */
  navigation: "" | "as-source" | "decide";
  /** Keep what production renders on the server and what it defers, or only the result on screen. */
  rendering: "" | "as-source" | "free";
  /** Keep production's HTML structure as an aim, or only the result on screen. */
  markup: "" | "as-source" | "free";
  fixRounds: string;
  maxParallel: string;
  /** The run's total dollar ceiling (`budget.maxUsd`); "" = no ceiling. */
  maxUsd: string;
  mode: "" | "autonomous" | "supervised";
  /** Let the run settle as-is / upgrade itself (recorded, reversible). Off = the owner decides. */
  delegate: boolean;
  allowCreateRepo: boolean;
  /** The hub merges a PR by itself once review, QA and the build passed on its head, only where the contract says. */
  hubMerges: boolean;
  /** The existing repository exists only for this migration: the hub may then merge into its default branch. */
  migrationOnly: boolean;
  huntMinutes: string;
  notes: string;
  /** Hub-host path of the staged .fig (what `POST /api/intake/design` returned); "" = no design. */
  designFile: string;
  /** The file's own name, for display and for the slug when there is no site. */
  designName: string;
  /** Top-level frame ids to migrate; none picked = every frame. */
  designFrames: string[];
  designMode: "" | "new-site" | "redesign";
  /** What the upload found, kept so the frame picker survives the preset being switched back and forth. */
  designPages: Array<{ id: string; name?: string; frames: Array<{ id: string; name?: string; width?: number; height?: number }> }>;
  /** Hosted figma-file id, when the upload was also published. */
  designRemoteId: string;
  /** Ask the hub to publish the upload to the remote figma-file. */
  designPublish: boolean;
}

/** The options every preset starts from. */
const BASE = {
  stage: "pages",
  prMode: "merge",
  fixRounds: "10",
  maxParallel: "",
  maxUsd: "",
  mode: "autonomous",
  delegate: false,
  allowCreateRepo: true,
  hubMerges: true,
  huntMinutes: "30",
  cmsContent: false,
  catalog: false,
  pages: "",
  milestonePages: DEFAULT_MILESTONE.pages.join(", "),
  milestoneFlows: DEFAULT_MILESTONE.flows.join(", "),
  commerce: "",
  kind: "",
  notes: "",
} satisfies Partial<Form>;

/**
 * The presets, as the options they set. "As is" keeps the source in all three; "faster" lets the agent pick
 * navigation and rendering per route and frees the markup, while the look and the content stay the same
 * (that is what the parity measurement still holds the run to); a redesign changes the markup by definition.
 */
export const PRESETS: Record<PresetId, Pick<Form, "navigation" | "rendering" | "markup" | "designMode">> = {
  "as-is": { navigation: "as-source", rendering: "as-source", markup: "as-source", designMode: "" },
  faster: { navigation: "decide", rendering: "free", markup: "free", designMode: "" },
  figma: { navigation: "as-source", rendering: "as-source", markup: "free", designMode: "redesign" },
  // Production's code changes in place: the run measures each change against the page before it on screen and in
  // its content (`go-live-perf.ts`), so where a section renders is free and the HTML structure too.
  optimize: { navigation: "as-source", rendering: "free", markup: "free", designMode: "" },
};

type Options = typeof BASE & (typeof PRESETS)[PresetId];
export const OPTION_KEYS = [...Object.keys(BASE), ...Object.keys(PRESETS["as-is"])] as Array<keyof Options>;

/** A design with no live site is a new site, not a redesign of nothing. */
export function presetDefaults(preset: PresetId, hasSite: boolean): Options {
  const p = PRESETS[preset];
  return { ...BASE, ...p, designMode: preset === "figma" && !hasSite ? "new-site" : p.designMode } as Options;
}

const hasSite = (f: Pick<Form, "prodUrl">) => f.prodUrl.trim() !== "";

/** The options that differ from the chosen preset's: the "personalizado (n)" and the "n alteradas". */
export function changedOptions(f: Form): string[] {
  const d = presetDefaults(f.preset, hasSite(f));
  return OPTION_KEYS.filter((k) => effective(k, f[k]) !== effective(k, d[k]));
}

/**
 * A limit as the run will read it, so "10 " or "010" against the preset's "10" is not an ajuste, nor a blank ceiling
 * against none: the count must not claim a change the intake does not carry. A blank or unreadable hunt is the
 * server's 30 (`round-hunt.ts`), the same as the preset's.
 */
function effective(k: keyof Options, v: unknown): unknown {
  if (typeof v !== "string") return v;
  if (k === "fixRounds" || k === "maxParallel") return int(v);
  if (k === "huntMinutes") return huntOf(v) ?? 30;
  if (k === "maxUsd") return dollars(v);
  return v;
}

/** Choosing a preset sets its options; the rest of the form (store, target, repo, design file) is kept. */
export const applyPreset = (f: Form, preset: PresetId): Form => ({ ...f, preset, ...presetDefaults(preset, hasSite(f)) });

export const emptyForm = (): Form => ({
  prodUrl: "",
  brand: "",
  platform: "",
  sourceRepo: "",
  targetId: "",
  targetChosen: false,
  preset: "as-is",
  repoMode: "new",
  newRepo: "",
  targetRepo: "",
  targetBranch: "parity/migration",
  migrationOnly: false,
  designFile: "",
  designName: "",
  designFrames: [],
  designPages: [],
  designRemoteId: "",
  designPublish: false,
  ...presetDefaults("as-is", false),
});

// ---- the store ------------------------------------------------------------------------------------

/** What the field holds as an address, or null for a name to search. `acme.com.br` is an address; `acme` is not. */
export function toUrl(q: string): string | null {
  const s = q.trim();
  if (!s || /\s/.test(s)) return null;
  const withScheme = /^https?:\/\//i.test(s) ? s : /^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s) ? `https://${s}` : null;
  if (!withScheme) return null;
  try {
    const u = new URL(withScheme);
    return /^https?:$/.test(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");

/**
 * The organization's own stores that match what the field holds: all of them (up to `limit`) while it is empty, then
 * those whose name, host or platform contains it, the ones that start with it first. Typing narrows, never reorders
 * by anything the person cannot see.
 */
export function matchStoreRows<R extends { name: string; host: string; platform?: string }>(rows: R[], q: string, limit = 8): R[] {
  const t = fold(q.trim()).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!t) return rows.slice(0, limit);
  const starts: R[] = [];
  const contains: R[] = [];
  for (const r of rows) {
    const name = fold(r.name);
    const host = fold(r.host);
    if (name.startsWith(t) || host.startsWith(t) || host.replace(/^www\./, "").startsWith(t)) starts.push(r);
    else if (name.includes(t) || host.includes(t) || fold(r.platform ?? "").includes(t)) contains.push(r);
  }
  return [...starts, ...contains].slice(0, limit);
}

/** `https://www.acme.com.br/` → `acme`. */
export function brandOf(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return /^[\d.]+$|^localhost$/.test(host) ? host : (host.split(".")[0] ?? host);
  } catch {
    return "";
  }
}

export const slugOf = (f: Pick<Form, "brand" | "prodUrl" | "designName">): string => {
  const raw = f.brand.trim() || brandOf(f.prodUrl) || f.designName.replace(/\.fig$/i, "") || "site";
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "site";
};

/**
 * Only the answer to the newest question counts: the person may change the store while the first one is still
 * being read, and that late answer must never overwrite the new one. Each change of the field takes a ticket.
 */
export function latest() {
  let n = 0;
  return { next: () => ++n, isCurrent: (ticket: number) => ticket === n };
}

/** The destination the detection recommends: only for a store it read as VTEX IO. */
export const recommendedTarget = (d: { platform: string; faststore?: { target: string } }) => (d.platform === "vtex-io" ? d.faststore?.target : undefined);

/** The form once the store was read: the recommended destination comes selected, unless the person chose one. */
export const detected = (f: Form, d: Parameters<typeof recommendedTarget>[0]): Form => ({
  ...f,
  platform: (d.platform as Platform) || "unknown",
  targetId: f.targetChosen ? f.targetId : (recommendedTarget(d) ?? ""),
});

/** Another store in the field: what was read of the last one goes, its recommendation included. */
export const otherStore = (f: Form, prodUrl: string, brand = prodUrl && brandOf(prodUrl)): Form => ({ ...f, prodUrl, brand, platform: "", targetId: f.targetChosen ? f.targetId : "" });

// ---- derived ------------------------------------------------------------------------------------

/** The platform a target puts the store on: picking it means the storefront stays where it is. */
export const PLATFORM_OF_TARGET: Record<string, Platform> = {
  "faststore-v4": "faststore",
  "faststore-deco-file": "faststore",
  "tanstack-deco": "deco-tanstack",
};

/** `source.stack` accepts these; the detection's other words (deco TanStack) are `other` there. */
const STACKS = new Set(["deco-fresh", "vtex-io", "faststore", "wake", "shopify"]);
export const stackOf = (p: Platform): string | undefined => (!p || p === "unknown" ? undefined : STACKS.has(p) ? p : "other");

const designUsed = (f: Form) => f.preset === "figma" && f.designFile !== "";

/**
 * The stack an optimize run keeps, as the target the registry names it by; undefined = none, or more than one
 * (a FastStore site may be either FastStore target, and a guess would brief the agents for the wrong one).
 */
export const OPTIMIZE_TARGET: Partial<Record<Platform, string>> = { "deco-tanstack": "tanstack-deco" };
/** The stacks an optimize run supports: the ones a target puts a store on. */
const OPTIMIZE_PLATFORMS = new Set(Object.values(PLATFORM_OF_TARGET));
/** The branch an optimize run works on (`OPTIMIZE_BRANCH` in src/hub/optimize.ts). */
export const OPTIMIZE_BRANCH = "parity/optimize";

/**
 * Why "only make it faster" cannot be offered for this form, or null. It changes the site's own code: with no
 * repository there is nothing to change, and a stack no target knows has no playbook to change it with.
 */
export function optimizeBlocked(f: Pick<Form, "sourceRepo" | "platform">): string | null {
  if (!f.sourceRepo.trim()) return S.form.optimizeNeedsRepo;
  if (f.platform && f.platform !== "unknown" && !OPTIMIZE_PLATFORMS.has(f.platform)) return S.form.optimizeNeedsStack;
  return null;
}

/** The kind of migration from what the form says; "" = it cannot tell, and discovery asks. */
export function deriveKind(f: Pick<Form, "platform" | "targetId" | "prodUrl" | "preset" | "designFile" | "designMode">): "" | Kind {
  if (f.preset === "figma" && f.designFile && (!f.prodUrl.trim() || f.designMode === "new-site")) return "new-site";
  if (!f.platform || f.platform === "unknown" || !f.targetId) return "";
  if (f.platform === "deco-fresh" && f.targetId === "tanstack-deco") return "framework";
  if (PLATFORM_OF_TARGET[f.targetId] === f.platform) return "commerce-backend-swap";
  return "storefront-replatform";
}
export const kindOf = (f: Form): "" | Kind | "optimize" => (f.preset === "optimize" ? "optimize" : f.kind || deriveKind(f));

/** deco Fresh to deco TanStack is a transpile of the code: without it there is nothing to run. */
export const needsCode = (f: Form) => kindOf(f) === "framework";

const REPO = /^[\w.-]+\/[\w.-]+$/;
/** `phases/repo-setup.md`, step 0: the documented default name of a new target repository. */
export function newRepoName(f: Form): string {
  if (f.newRepo.trim()) return f.newRepo.trim();
  return `deco-sites/${slugOf(f)}-${f.targetId.startsWith("faststore") ? "faststore" : "tanstack"}`;
}

// ---- the intake -----------------------------------------------------------------------------------

const int = (s: string) => (/^\d+$/.test(s.trim()) && Number(s) > 0 ? Number(s) : undefined);
/** Minutes of hunt per round: 0 turns it off; blank or unreadable is absent (the server's default). */
const huntOf = (s: string) => (/^0+$/.test(s.trim()) ? 0 : int(s));
/** Dollars as a person types them ("50", "50,5", "US$ 50"): anything else does not start (`missing`). */
export const dollars = (s: string) => {
  const t = s.trim().replace(/^(us\$|\$)\s*/i, "").replace(",", ".");
  return /^\d+(\.\d{1,2})?$/.test(t) && Number(t) > 0 ? Number(t) : undefined;
};
const str = (s: string) => (s.trim() ? s.trim() : undefined);
const list = (s: string) => s.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
const prune = <T extends Record<string, unknown>>(o: T): T | undefined => {
  const entries = Object.entries(o).filter(([, v]) => v !== undefined && !(typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0));
  return entries.length ? (Object.fromEntries(entries) as T) : undefined;
};

/** The intake for this form: only what has a value. */
export function buildIntake(f: Form): Record<string, unknown> {
  const pages = list(f.pages);
  const mPages = list(f.milestonePages);
  const mFlows = list(f.milestoneFlows);
  const kind = kindOf(f);
  const optimize = kind === "optimize";
  // An optimize run's repository is the site's own, on a branch of its own (the schema holds the two the same).
  const existing = f.repoMode === "existing" && !optimize;
  return {
    ...(kind ? { kind } : {}),
    site: prune({ prodUrl: str(f.prodUrl), brand: str(f.brand) }) ?? {},
    source: prune({
      stack: stackOf(f.platform),
      // An empty field is the person's statement that there is no code: Start says so in words first.
      codeAccess: str(f.sourceRepo) ? ("repo" as const) : ("none" as const),
      repo: str(f.sourceRepo),
      design: designUsed(f)
        ? prune({
            file: f.designFile,
            frames: f.designFrames.length ? f.designFrames : undefined,
            mode: f.designMode || undefined,
            remote: f.designRemoteId ? { fileId: f.designRemoteId } : undefined,
          })
        : undefined,
    }),
    target: optimize
      ? prune({ id: OPTIMIZE_TARGET[f.platform], repo: str(f.sourceRepo), branch: OPTIMIZE_BRANCH })
      : prune({
          id: str(f.targetId),
          repo: existing ? str(f.targetRepo) : undefined,
          branch: existing ? str(f.targetBranch) : undefined,
          migrationOnly: existing && f.migrationOnly ? true : undefined,
          commerce: f.commerce || undefined,
        }),
    scope: prune({
      code: true as const,
      cmsContent: (!optimize && f.cmsContent) || undefined,
      catalog: (!optimize && f.catalog) || undefined,
      pages: pages.length ? pages : undefined,
      // Both cleared = "no priority": discovery then asks, instead of this writing an empty milestone.
      milestones: mPages.length || mFlows.length ? [{ id: DEFAULT_MILESTONE.id, name: DEFAULT_MILESTONE.name, pages: mPages, flows: mFlows }] : undefined,
      stage: f.stage || undefined,
      prMode: f.prMode || undefined,
      navigation: f.navigation || undefined,
      rendering: f.rendering || undefined,
      markup: f.markup || undefined,
    }),
    budget: prune({ fixRounds: int(f.fixRounds), maxParallel: int(f.maxParallel), maxUsd: dollars(f.maxUsd) }),
    autonomy: prune({
      mode: f.mode || undefined,
      decisions: f.mode ? (f.delegate ? ("delegated" as const) : ("owner" as const)) : undefined,
      onDoubt: f.mode ? ("conservative" as const) : undefined,
      // By name, as the hard stop is lifted (`target-repo.ts`): only the repository this screen showed.
      authorized: f.allowCreateRepo && !existing && !optimize ? [`create-repo:${newRepoName(f)}`] : undefined,
      huntMinutes: huntOf(f.huntMinutes),
      merge: f.hubMerges ? ("hub" as const) : ("person" as const),
    }),
    ...(str(f.notes) ? { notes: str(f.notes) } : {}),
  };
}

// ---- what is missing, and the words -------------------------------------------------------------

/** Where the button sends the person when something is missing. */
export type Field = "store" | "platform" | "design" | "code" | "target" | "repo" | "commerce" | "maxUsd" | "token" | "blocked";

export interface Ctx {
  /** Where the detection of the current store is: not asked yet, reading, answered, or failed. */
  detection: "idle" | "busy" | "done" | "failed";
  /** No sign-in, launching is on, and the page does not have the admin token yet. */
  needsToken: boolean;
  /** Why the hub cannot launch at all (launching off, no Claude account): said at the top. */
  blocked: string | null;
}

/** The first thing that stops Start, with the button's words; null = it can start. */
export function missing(f: Form, ctx: Ctx): { field: Field; text: string } | null {
  if (ctx.blocked) return { field: "blocked", text: ctx.blocked };
  const design = f.preset === "figma";
  if (!hasSite(f) && !(design && f.designFile)) return { field: "store", text: "Digite a loja" };
  if (hasSite(f) && !toUrl(f.prodUrl)) return { field: "store", text: "Digite um endereço válido" };
  if (hasSite(f) && ctx.detection === "busy") return { field: "store", text: "Lendo a loja…" };
  // The platform decides the kind: read it, or have the person say it when the reading failed.
  if (hasSite(f) && !f.platform) return ctx.detection === "failed" ? { field: "platform", text: "Diga a plataforma da loja" } : { field: "store", text: "Ler a loja" };
  if (design && !f.designFile) return { field: "design", text: "Envie o arquivo do Figma" };
  // A limit somebody typed and nobody can read never starts as "no limit".
  if (f.maxUsd.trim() && !dollars(f.maxUsd)) return { field: "maxUsd", text: "Corrija o teto de gasto" };
  // No destination and no repository to ask: the site's own, on the stack it is on.
  if (f.preset === "optimize") {
    if (!f.sourceRepo.trim()) return { field: "code", text: "Informe o repositório da loja atual" };
    if (optimizeBlocked(f)) return { field: "store", text: S.form.optimizeNeedsStack };
    return ctx.needsToken ? { field: "token", text: "Digite o token de admin" } : null;
  }
  if (!f.targetId) return { field: "target", text: "Escolha o destino" };
  if (needsCode(f) && !f.sourceRepo.trim()) return { field: "code", text: "Informe o repositório da loja atual" };
  if (f.repoMode === "existing" && !REPO.test(f.targetRepo.trim())) return { field: "repo", text: "Informe o repositório (dono/nome)" };
  if (f.repoMode === "existing" && !f.targetBranch.trim()) return { field: "repo", text: "Informe a branch" };
  if (f.repoMode === "new" && f.allowCreateRepo && !REPO.test(newRepoName(f))) return { field: "repo", text: "Informe o repositório novo (dono/nome)" };
  // The one backend no default may stand for: on a swap it is the new store's (`intakeGaps`, target-commerce).
  if (kindOf(f) === "commerce-backend-swap" && !f.commerce) return { field: "commerce", text: "Escolha o e-commerce da nova loja" };
  if (ctx.needsToken) return { field: "token", text: "Digite o token de admin" };
  return null;
}

export const PLATFORM_WORD: Record<Exclude<Platform, "">, string> = {
  "vtex-io": "VTEX IO",
  "deco-fresh": "deco Fresh",
  "deco-tanstack": "deco TanStack",
  faststore: "FastStore",
  wake: "Wake",
  shopify: "Shopify",
  unknown: "a loja atual",
};

export const KIND_WORD: Record<Kind, string> = {
  framework: "troca de framework (deco Fresh para deco TanStack, com o código)",
  "storefront-replatform": "troca da loja virtual",
  "commerce-backend-swap": "troca só do e-commerce (a loja virtual fica)",
  "new-site": "site novo",
};

export const PRESET_WORD: Record<PresetId, string> = {
  "as-is": "igual ao atual",
  faster: "igual, só que mais rápido",
  figma: "redesign pelo Figma",
  optimize: "só otimizar, sem migrar",
};

/** What the detection found, as words. Only what the hub returned: an unknown is said as unknown. */
export interface Found {
  platform: string;
  commerce: string;
  vtexAccount?: string;
  login: string;
  checkout: string;
  sitemap: { present: boolean; childSitemaps?: number; sampled?: number };
}
const OWNER: Record<string, string> = { platform: "na plataforma", "site-code": "no código do site", none: "não tem", unknown: "não deu para ver" };

/** The one line under the store field. */
export function foundLine(d: Found): string {
  const out = [PLATFORM_WORD[d.platform as Exclude<Platform, "">] ?? d.platform];
  if (d.platform === "unknown") out[0] = "Plataforma não reconhecida";
  if (d.commerce && d.commerce !== "unknown") out.push(`e-commerce ${d.commerce.toUpperCase() === "VTEX" ? "VTEX" : d.commerce}`);
  if (d.vtexAccount) out.push(`conta ${d.vtexAccount}`);
  if (d.login === d.checkout) out.push(`login e checkout ${OWNER[d.login] ?? d.login}`);
  else out.push(`login ${OWNER[d.login] ?? d.login}`, `checkout ${OWNER[d.checkout] ?? d.checkout}`);
  if (!d.sitemap.present) out.push("sem sitemap");
  return out.join(" · ");
}

/** The sentence above the button: what Start will do, in one or two sentences. */
export function summary(f: Form, targetLabel?: string): string {
  if (f.preset === "optimize") {
    const site = f.platform ? PLATFORM_WORD[f.platform] : brandOf(f.prodUrl) || "A loja";
    return `${site}: ${S.form.optimizeSummary(f.sourceRepo.trim() || "o repositório da loja", OPTIMIZE_BRANCH)}`;
  }
  const from = designUsed(f) && !hasSite(f) ? "Do arquivo do Figma" : f.platform ? PLATFORM_WORD[f.platform] : brandOf(f.prodUrl) || "A loja";
  const n = changedOptions(f).length;
  const how = `${PRESET_WORD[f.preset]}${n ? `, com ${n} ${n === 1 ? "ajuste" : "ajustes"}` : ""}`;
  const where = f.repoMode === "new" ? "em repositório novo" : f.targetRepo.trim() && f.targetBranch.trim() ? `na branch ${f.targetBranch.trim()} de ${f.targetRepo.trim()}` : "numa branch de um repositório que já existe";
  const code = f.sourceRepo.trim()
    ? `Código-fonte de ${f.sourceRepo.trim()}, só leitura.`
    : designUsed(f) && !hasSite(f)
      ? "Sem código-fonte: o arquivo do Figma é a fonte."
      : "Sem código-fonte: usamos o site no ar.";
  // The default hunt and no ceiling are the run as it always was: said in full under "ver tudo", not here.
  const [rounds, agents, hunt, cap] = limitWords(f);
  const pace = [rounds, agents, ...(effective("huntMinutes", f.huntMinutes) !== 30 ? [hunt] : []), ...(dollars(f.maxUsd) ? [cap] : []), f.mode === "supervised" ? "pedindo confirmação a cada passo" : "sem pedir confirmação a cada passo"];
  const [first = "", ...rest] = pace;
  return `${from} para ${targetLabel ?? "o destino que você escolher"}, ${how}, ${where}. ${code} ${first.charAt(0).toUpperCase()}${first.slice(1)}${rest.map((p) => `, ${p}`).join("")}.`;
}

/**
 * The limits as the intake carries them, never as typed: "0" or "abc" rounds send none, and a run with no round
 * budget does not start its loop (`router.ts`), so "no padrão" would promise a default that does not exist. No
 * agents is the machine's capacity default; no hunt minutes is the server's 30.
 */
function limitWords(f: Form): string[] {
  const rounds = int(f.fixRounds);
  const agents = int(f.maxParallel);
  const hunt = huntOf(f.huntMinutes);
  const cap = dollars(f.maxUsd);
  return [
    rounds ? `até ${rounds} ${rounds === 1 ? "rodada" : "rodadas"} de correção por página` : "sem número de rodadas (o loop de correção não começa sem um)",
    agents ? `${agents} ${agents === 1 ? "agente" : "agentes"} ao mesmo tempo` : "o número de agentes que o computador aguentar",
    hunt === 0 ? "sem caça a defeitos" : `${hunt ?? 30} minutos de caça a defeitos por rodada${hunt === undefined ? " (o padrão)" : ""}`,
    cap ? `gasto total até US$ ${cap} (preço de tabela)` : "sem teto de gasto",
  ];
}

/** The whole contract, in the words a person confirms ("ver tudo"). */
export function contractWords(f: Form, target?: { label: string; platformLogin: boolean }): string[] {
  const host = (() => {
    try {
      return new URL(f.prodUrl).host;
    } catch {
      return "";
    }
  })();
  const kind = kindOf(f);
  if (kind === "optimize") return S.form.optimizeContract(f.brand.trim() || host, host, f.sourceRepo.trim(), OPTIMIZE_BRANCH);
  const out: string[] = [];
  out.push(host ? `Migrar ${f.brand.trim() || host} (${host})${kind ? `: ${KIND_WORD[kind]}` : ""}.` : `Construir ${f.brand.trim() || f.designName || "o site"} a partir do arquivo do Figma.`);
  if (designUsed(f)) {
    const n = f.designFrames.length;
    out.push(`O arquivo ${f.designName || "do Figma"} é a referência: ${n ? `${n} ${n === 1 ? "quadro escolhido" : "quadros escolhidos"}` : "todos os quadros"}${f.designMode === "redesign" ? ", como redesign do site no ar" : f.designMode === "new-site" ? ", como site novo" : ""}.`);
  }
  out.push(f.sourceRepo.trim() ? `O código atual é lido, sem alterar, de ${f.sourceRepo.trim()}.` : host ? "Não há código-fonte: o site no ar é a fonte, lido por fora." : "Não há código-fonte: o arquivo do Figma é a fonte.");
  out.push(target ? `A nova loja é feita em ${target.label}${target.platformLogin ? " (login e checkout continuam na plataforma)" : ""}${f.commerce ? `, com o e-commerce ${f.commerce}` : ""}.` : "O destino ainda não foi escolhido.");
  out.push(f.repoMode === "existing" ? `O código vai para a branch ${f.targetBranch.trim()} de ${f.targetRepo.trim()}.` : f.allowCreateRepo ? `O código vai para um repositório novo, ${newRepoName(f)}, criado pela execução.` : "O código vai para um repositório novo; a execução pergunta antes de criá-lo.");
  // Its pages' content is written in the repository whether or not the CMS box is ticked (src/hub/content.ts).
  const scope = ["o código", f.cmsContent ? "o conteúdo do CMS" : f.targetId === "faststore-deco-file" ? "o conteúdo das páginas" : "", f.catalog ? "o catálogo de produtos" : ""].filter(Boolean);
  out.push(`Escopo: ${scope.join(", ")}${list(f.pages).length ? `; páginas na ordem ${list(f.pages).join(", ")}` : ""}${f.stage ? `; começando por ${S.form.stages[f.stage] ?? f.stage}` : ""}${f.prMode === "stack" ? "; as correções se juntam numa prévia só" : f.prMode === "merge" ? "; correções revisadas entram assim que passam" : ""}.`);
  out.push(
    `${f.navigation === "decide" ? "Um agente escolhe quais rotas navegam sem recarregar" : "Os links navegam como em produção (recarregando ou não)"}; ${f.rendering === "free" ? "as seções podem passar do servidor para o navegador, desde que a tela fique igual" : "o que produção renderiza no servidor continua lá, e o que carrega depois continua depois"}; ${f.markup === "as-source" ? "o HTML segue a estrutura de produção onde o destino permitir, sem código a mais só para isso" : f.markup === "free" ? "a estrutura do HTML é livre" : "sem regra para a estrutura do HTML"}.`,
  );
  out.push(
    !f.hubMerges
      ? "Uma pessoa mergeia cada PR."
      : f.repoMode === "existing"
        ? `O hub mergeia sozinho, quando revisão, QA e testes passam, só na branch ${f.targetBranch.trim() || "da migração"}${f.migrationOnly ? "" : ", nunca na branch padrão do repositório"}.`
        : "O hub mergeia sozinho, quando revisão, QA e testes passam, no repositório novo.",
  );
  if (list(f.milestonePages).length) out.push(`Primeiro marco: ${list(f.milestonePages).join(", ")}${list(f.milestoneFlows).length ? ` (fluxos ${list(f.milestoneFlows).join(", ")})` : ""}, fechado antes do resto do site.`);
  const [rounds, agents, hunt, cap] = limitWords(f);
  out.push(`Orçamento: ${rounds}, ${agents}, ${hunt}; ${dollars(f.maxUsd) ? `${cap}; ao chegar nele, nada novo começa e você escolhe um teto novo` : cap}.`);
  out.push(
    f.mode === "supervised"
      ? "Pede sua confirmação a cada decisão."
      : f.mode === "autonomous"
        ? `Roda sem pedir confirmação; manter igual ou atualizar ${f.delegate ? "ela decide sozinha (cada decisão fica registrada e pode ser revista)" : "é decisão sua, e ela segue com o resto enquanto espera"}; na dúvida, segue o caminho mais conservador.`
        : "Quanto ela decide sozinha ainda não foi escolhido.",
  );
  return out;
}

/**
 * What a launch that did not start says on the migration's overview, carried in its address. Not in the tab's
 * storage: that holds preferences and the admin token only, never a migration's data (`session.test.ts`).
 */
export function launchNoteQuery(r: { started?: boolean; step?: string; error?: string; fix?: string }): string {
  if (r.started !== false) return "";
  const q = new URLSearchParams({ inicio: r.step === "contract" ? "contract" : "run" });
  if (r.fix === "accounts") q.set("falta", "accounts");
  if (r.error) q.set("motivo", r.error.slice(0, 400));
  return `?${q}`;
}

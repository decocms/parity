/**
 * The new-migration wizard's form, and the `.parity/intake.json` it becomes. Pure and tested.
 *
 * The intake schema's rule is that an absent field means "not answered" and discovery asks for it,
 * so `buildIntake` leaves out whatever the person did not fill in; the recommended defaults are
 * shown in the form and become answers only because the person saw and kept them.
 */
import { DEFAULT_MILESTONE } from "../../../parity/src/migrate/milestones.ts";

export interface Form {
  prodUrl: string;
  brand: string;
  kind: "" | "framework" | "storefront-replatform" | "commerce-backend-swap" | "new-site";
  stack: string;
  codeAccess: "" | "repo" | "none";
  sourceRepo: string;
  targetId: string;
  targetRepo: string;
  commerce: "" | "vtex" | "nuvemshop";
  cmsContent: boolean;
  catalog: boolean;
  pages: string;
  /** The one milestone the wizard edits: pages (paths or kinds) and flows, one per line or comma-separated. */
  milestonePages: string;
  milestoneFlows: string;
  stage: "" | "pages" | "components" | "polish";
  prMode: "" | "merge" | "stack";
  /** Keep how each route navigates on production, or let an agent choose. */
  navigation: "" | "as-source" | "decide";
  /** Keep what production renders on the server and what it defers, or only the result on screen. */
  rendering: "" | "as-source" | "free";
  fixRounds: string;
  maxParallel: string;
  mode: "" | "autonomous" | "supervised";
  /** Let the run settle as-is / upgrade itself (recorded, reversible). Off = the owner decides. */
  delegate: boolean;
  allowCreateRepo: boolean;
  huntMinutes: string;
  notes: string;
  /** Hub-host path of the staged .fig (what `POST /api/intake/design` returned); "" = no design. */
  designFile: string;
  /** The file's own name, for display and for the slug when there is no site. */
  designName: string;
  /** Top-level frame ids to migrate; none picked = every frame. */
  designFrames: string[];
  designMode: "" | "new-site" | "redesign";
  /** What the upload found, kept here so the frame picker survives going back and forth between steps. */
  designPages: Array<{ id: string; name?: string; frames: Array<{ id: string; name?: string; width?: number; height?: number }> }>;
  /** Hosted figma-file id, when the upload was also published. */
  designRemoteId: string;
  /** Ask the hub to publish the upload to the remote figma-file. */
  designPublish: boolean;
  /** The hub's admin token: the upload needs it as much as the launch does. */
  adminToken: string;
}

/** What the page recommends; the wizard prefills these and marks them. */
export const RECOMMENDED: Pick<Form, "stage" | "prMode" | "navigation" | "rendering" | "fixRounds" | "maxParallel" | "mode" | "delegate" | "allowCreateRepo" | "huntMinutes"> = {
  stage: "pages",
  prMode: "merge",
  navigation: "as-source",
  rendering: "as-source",
  fixRounds: "10",
  maxParallel: "3",
  mode: "autonomous",
  delegate: false,
  allowCreateRepo: true,
  huntMinutes: "30",
};

export const emptyForm = (): Form => ({
  prodUrl: "",
  brand: "",
  kind: "",
  stack: "",
  codeAccess: "",
  sourceRepo: "",
  targetId: "",
  targetRepo: "",
  commerce: "",
  cmsContent: false,
  catalog: false,
  pages: "",
  milestonePages: DEFAULT_MILESTONE.pages.join(", "),
  milestoneFlows: DEFAULT_MILESTONE.flows.join(", "),
  notes: "",
  designFile: "",
  designName: "",
  designFrames: [],
  designMode: "",
  designPages: [],
  designRemoteId: "",
  designPublish: false,
  adminToken: "",
  ...RECOMMENDED,
});

export const KIND_LABEL: Record<Exclude<Form["kind"], "">, string> = {
  framework: "Framework upgrade (deco Fresh → deco TanStack, with the code)",
  "storefront-replatform": "Storefront replatform (a hosted storefront → FastStore or deco TanStack)",
  "commerce-backend-swap": "Commerce backend swap (keep the storefront, change the platform)",
  "new-site": "New site (no storefront code we own)",
};

const int = (s: string) => (/^\d+$/.test(s.trim()) && Number(s) > 0 ? Number(s) : undefined);
const str = (s: string) => (s.trim() ? s.trim() : undefined);
const prune = <T extends Record<string, unknown>>(o: T): T | undefined => {
  const entries = Object.entries(o).filter(([, v]) => v !== undefined && !(typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0));
  return entries.length ? (Object.fromEntries(entries) as T) : undefined;
};

/** The intake for this form: only what was answered. `slug` names the repo a pre-authorised create would make. */
export function buildIntake(f: Form, slug: string): Record<string, unknown> {
  const list = (s: string) => s.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
  const pages = list(f.pages);
  const mPages = list(f.milestonePages);
  const mFlows = list(f.milestoneFlows);
  return {
    ...(f.kind ? { kind: f.kind } : {}),
    // With a design staged the site is optional: an empty prodUrl is left out, not sent as "".
    site: prune({ prodUrl: f.designFile ? str(f.prodUrl) : f.prodUrl.trim(), brand: str(f.brand) }) ?? {},
    source: prune({
      stack: str(f.stack),
      codeAccess: f.codeAccess || undefined,
      repo: f.codeAccess === "none" ? undefined : str(f.sourceRepo),
      design: f.designFile
        ? prune({
            file: f.designFile,
            frames: f.designFrames.length ? f.designFrames : undefined,
            mode: f.designMode || undefined,
            remote: f.designRemoteId ? { fileId: f.designRemoteId } : undefined,
          })
        : undefined,
    }),
    target: prune({ id: str(f.targetId), repo: str(f.targetRepo), commerce: f.commerce || undefined }),
    scope: prune({
      code: true as const,
      cmsContent: f.cmsContent || undefined,
      catalog: f.catalog || undefined,
      pages: pages.length ? pages : undefined,
      // Both cleared = "no priority": discovery then asks, instead of this writing an empty milestone.
      milestones: mPages.length || mFlows.length ? [{ id: DEFAULT_MILESTONE.id, name: DEFAULT_MILESTONE.name, pages: mPages, flows: mFlows }] : undefined,
      stage: f.stage || undefined,
      prMode: f.prMode || undefined,
      navigation: f.navigation || undefined,
      rendering: f.rendering || undefined,
    }),
    budget: prune({ fixRounds: int(f.fixRounds), maxParallel: int(f.maxParallel) }),
    autonomy: prune({
      mode: f.mode || undefined,
      decisions: f.mode ? (f.delegate ? ("delegated" as const) : ("owner" as const)) : undefined,
      onDoubt: f.mode ? ("conservative" as const) : undefined,
      authorized: f.allowCreateRepo && !str(f.targetRepo) ? [`create-repo:${slug}`] : undefined,
      huntMinutes: f.huntMinutes.trim() === "0" ? 0 : int(f.huntMinutes),
    }),
    ...(str(f.notes) ? { notes: str(f.notes) } : {}),
  };
}

/** Each step's reason it cannot continue, or null. The wizard never lets an empty prod URL through, unless a design file is staged. */
export function stepProblem(step: number, f: Form): string | null {
  if (step === 0) {
    if (f.designFile && !f.prodUrl.trim()) return null;
    try {
      const u = new URL(f.prodUrl);
      return /^https?:$/.test(u.protocol) ? null : "The site must be an http(s) URL.";
    } catch {
      return "Enter the production URL of the site being replaced.";
    }
  }
  if (step === 1) {
    if (!f.kind) return "Pick the kind of migration.";
    if (!f.codeAccess) return "Say whether there is source code to read.";
    if (f.codeAccess === "repo" && !f.sourceRepo.trim()) return "Give the source repo, or choose “no code access”.";
  }
  if (step === 2 && !f.targetId) return "Pick a target.";
  return null;
}

/** The contract, in the words a person confirms. */
export function contractWords(f: Form, target?: { label: string; platformLogin: boolean }): string[] {
  const host = (() => {
    try {
      return new URL(f.prodUrl).host;
    } catch {
      return f.prodUrl;
    }
  })();
  const out: string[] = [];
  const kind = f.kind ? KIND_LABEL[f.kind] : "kind not chosen yet";
  out.push(host ? `Migrate ${f.brand.trim() || host} (${host}) — ${kind}.` : `Build ${f.brand.trim() || f.designName || "the site"} from the design file — ${kind}.`);
  if (f.designFile) {
    const n = f.designFrames.length;
    out.push(
      `The design ${f.designName || "file"} is a source of truth: ${n ? `${n} chosen frame(s)` : "every frame"}${f.designMode === "redesign" ? ", as a redesign of the live site" : f.designMode === "new-site" ? ", as a new site" : ""}${f.designRemoteId ? "; also published to the remote figma-file" : ""}.`,
    );
  }
  out.push(
    f.codeAccess === "none"
      ? host
        ? "There is no source code: the live site is the source and it is captured from the outside."
        : "There is no source code: the design file is the source."
      : f.sourceRepo.trim()
        ? `The source code is read-only from ${f.sourceRepo.trim()}.`
        : "Source code access is not stated yet.",
  );
  out.push(
    target
      ? `The new store is built as ${target.label}${target.platformLogin ? " (login and checkout stay on the commerce platform)" : ""}${f.commerce ? `, on ${f.commerce}` : ""}.`
      : "The target is not chosen yet.",
  );
  const scope = ["the code", f.cmsContent ? "the CMS content" : "", f.catalog ? "the product catalog" : ""].filter(Boolean);
  out.push(`Scope: ${scope.join(", ")}${f.pages.trim() ? `; priority pages ${f.pages.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean).join(", ")}` : ""}${f.stage ? `; starting at the ${f.stage} stage` : ""}${f.prMode === "stack" ? "; fixes stack into one combined preview" : f.prMode === "merge" ? "; reviewed fixes are merged as they pass" : ""}.`);
  out.push(
    `${f.navigation === "decide" ? "An agent chooses which routes navigate without a reload" : "Links navigate as on production (reload or in place)"}; ${f.rendering === "free" ? "sections may move between the server and the browser as long as the screen is the same" : "what production renders on the server stays there, and what it loads later stays deferred"}.`,
  );
  if (f.milestonePages.trim()) out.push(`Ships first: ${f.milestonePages.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean).join(", ")}${f.milestoneFlows.trim() ? ` (flows ${f.milestoneFlows.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean).join(", ")})` : ""}; closed before the rest of the site.`);
  out.push(`Budget: up to ${f.fixRounds.trim() || "the default number of"} fix rounds, ${f.maxParallel.trim() || "the default number of"} agents in parallel${f.huntMinutes.trim() && f.huntMinutes.trim() !== "0" ? `, ${f.huntMinutes.trim()} minutes of bug hunting per round` : ""}.`);
  out.push(
    f.mode === "supervised"
      ? "It asks you at each decision point."
      : f.mode === "autonomous"
        ? `It runs without asking: ${f.delegate ? "it settles as-is / upgrade decisions itself (each one is recorded and reviewable)" : "you settle as-is / upgrade decisions"}; when in doubt it takes the conservative path${f.allowCreateRepo && !f.targetRepo.trim() ? "; it may create the target repository" : ""}.`
        : "How much it may decide alone is not chosen yet.",
  );
  return out;
}

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { readQaContract, siteKey } from "./contract.ts";
import { decorateUrl, scenarioById } from "../engine/scenarios.ts";
import { discoverRuns } from "../storage/fs.ts";

/**
 * The QA checklist — every human-judged item of a site's QA in one file, whatever produced it:
 * the page and feature list a person walks (the shape the Pague Menos FastStore QA page used),
 * the third parties, the forms, the device-only scenarios no emulator reproduces (VoiceOver, iOS
 * Low Power Mode, a link tapped inside WhatsApp), and the items a QA profile says only a person
 * can attest (`checkout` after a commerce backend swap).
 *
 * `.parity/qa/checklist.json` is the record. It replaces `qa/manual.json` (read and converted on
 * the fly; the old file is never deleted). Rules:
 * - **A person's verdict is never overwritten.** `init` adds the template items a checklist lacks
 *   and leaves every existing item as it was — it carries decisions no rerun can reproduce.
 * - **Anything short of `done` says why.** `partial`, `fail` and `blocked` need a note.
 * - **An automated check only suggests.** An item `backedBy` checks shows what the newest run of
 *   those checks said; it never marks the item `done`. A person looked, or nobody did.
 * - **Pending is not passing.** The readiness item is `unknown` while anything is `todo`,
 *   `partial` or `blocked`, `fail` on any failure, `pass` only when every item is `done`; an empty
 *   checklist is `unknown`. With no checklist at all the item is absent: opt-in.
 */

export const ITEM_STATUSES = ["todo", "partial", "done", "fail", "blocked"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
const NEEDS_NOTE: ReadonlySet<ItemStatus> = new Set(["partial", "fail", "blocked"]);

export const SECTIONS = ["pages", "features", "third-party", "forms", "seo", "performance", "security", "device", "cutover", "custom"] as const;
export type Section = (typeof SECTIONS)[number];
export const SECTION_LABEL: Record<Section, string> = {
  pages: "Páginas",
  features: "Features",
  "third-party": "Terceiros",
  forms: "Formulários",
  seo: "Rotas e SEO",
  performance: "Performance",
  security: "Segurança",
  device: "No aparelho",
  cutover: "Na virada",
  custom: "Outros",
};

const Evidence = z.object({
  /** File name under `.parity/qa/evidence/`. Never a path. */
  file: z.string(),
  side: z.enum(["prod", "cand", "device"]).default("device"),
  label: z.string().optional(),
  at: z.string(),
});

const Item = z.object({
  id: z.string(),
  section: z.enum(SECTIONS),
  label: z.string(),
  status: z.enum(ITEM_STATUSES).default("todo"),
  /** What to look at (the "?" of the Pague Menos page). */
  detail: z.string().optional(),
  list: z.array(z.string()).optional(),
  /** Products to test it with. */
  products: z.array(z.object({ name: z.string(), path: z.string() })).optional(),
  /** Forms: where the data lands in production and in the candidate. */
  saves: z.object({ production: z.string(), candidate: z.string() }).optional(),
  /** Candidate path the item opens. */
  path: z.string().optional(),
  /** Checks whose newest verdict is shown as a suggestion (never as the status). */
  backedBy: z.array(z.string()).optional(),
  /** A readiness item this one attests for a profile that marks it `attest` (#866). */
  attests: z.string().optional(),
  // Device cases.
  scenario: z.string().optional(),
  /** Scenario whose arrival params the item's link carries (`inapp-whatsapp`…). */
  linkScenario: z.string().optional(),
  device: z.string().optional(),
  steps: z.array(z.string()).optional(),
  expected: z.string().optional(),
  evidence: z.array(Evidence).default([]),
  note: z.string().optional(),
  by: z.string().optional(),
  at: z.string().optional(),
  /**
   * siteKey of the candidate the item was recorded against (qa.json's `candUrl`, else the
   * checklist's). An attestation vouches for that candidate only (#866): readiness does not honour
   * it once the candidate under QA moves on, nor when none was recorded. Additive.
   */
  cand: z.string().optional(),
  /**
   * Written by the hub's go-live list (`go-live-list.ts`) from what it knows of production. Its label, detail,
   * `holds`, `who`, `proof` and `known` are the hub's and follow that knowledge; the status, note, evidence and
   * who recorded them stay a person's, never touched. Additive, as the four below.
   */
  origin: z.literal("go-live-list").optional(),
  /** `false`: it only warns, and never holds the cutover gate. Absent = it holds, as every cutover item always did. */
  holds: z.boolean().optional(),
  /** Who does it. */
  who: z.string().optional(),
  /** What proves it done. */
  proof: z.string().optional(),
  /** `false`: production was not read, so whether the store has this at all could not be told. */
  known: z.boolean().optional(),
});
export type ChecklistItem = z.infer<typeof Item>;

const Checklist = z.object({
  version: z.literal(1),
  candUrl: z.string().optional(),
  prodUrl: z.string().optional(),
  items: z.array(Item),
});
export type Checklist = z.infer<typeof Checklist>;

type PageRole = "home" | "plp" | "pdp" | "search" | "cart" | "missing";
interface Template extends Omit<ChecklistItem, "status" | "evidence" | "path" | "note" | "by" | "at"> {
  page?: PageRole;
}

const COMPARE = "Repita na prod e compare: a candidata deve se comportar igual.";

/**
 * The starting list. Storefront items follow the sections a real FastStore QA page grouped by;
 * device items are the cases one store migration ran by hand on an iPhone. Profiles and the
 * site itself (detected third parties, the plan's sections) add to it later.
 */
export const TEMPLATES: readonly Template[] = [
  // Páginas
  { id: "page-home", section: "pages", label: "Home", page: "home", detail: "Banners, vitrines, campanhas e navegação por categoria iguais à prod.", backedBy: ["html-structural-diff", "visual-regression-keyframes", "section-order-parity"] },
  { id: "page-plp", section: "pages", label: "Categoria (PLP)", page: "plp", list: ["Filtros", "Ordenação", "Paginação / carregar mais", "URLs de filtro"], backedBy: ["plp-controls", "plp-sorting", "plp-pagination"] },
  { id: "page-pdp", section: "pages", label: "Produto (PDP)", page: "pdp", list: ["Variantes", "Preço de/por e parcelamento", "Simulador de frete", "Galeria e relacionados", "Breadcrumb"], backedBy: ["pdp-gallery-related", "pdp-breadcrumbs"] },
  { id: "page-search", section: "pages", label: "Busca", page: "search", list: ["Resultados", "Autocomplete", "Sem resultados"], backedBy: ["search-results", "search-autocomplete", "search-no-results"] },
  { id: "page-cart", section: "pages", label: "Carrinho", page: "cart", detail: "Adicionar, alterar quantidade, remover, cupom e CEP.", backedBy: ["cart-interactions-flow"] },
  { id: "page-404", section: "pages", label: "Página 404", page: "missing", backedBy: ["not-found-parity"] },
  // Features
  { id: "feature-header", section: "features", label: "Header e menu", backedBy: ["nav-links-health"] },
  { id: "feature-footer", section: "features", label: "Footer", backedBy: ["footer-links-health"] },
  { id: "feature-minicart", section: "features", label: "Minicart", backedBy: ["cart-interactions-flow"] },
  { id: "feature-login", section: "features", label: "Login e Minha Conta", backedBy: ["login-flow"] },
  { id: "feature-regionalization", section: "features", label: "Regionalização / CEP", backedBy: ["cookie-cep-modal-cls"] },
  {
    id: "feature-checkout",
    section: "features",
    label: "Compra completa até o pagamento",
    detail: "Uma compra real (ou até o Pix) pela candidata. Quando o perfil de QA pede atestado humano do checkout, este item é esse atestado.",
    backedBy: ["purchase-journey-flow", "checkout-panels"],
    attests: "checkout",
  },
  // Terceiros
  { id: "third-party-tracking", section: "third-party", label: "Tracking e tags (dataLayer, GTM, analytics)", backedBy: ["datalayer-diff", "datalayer-on-load", "datalayer-on-action", "analytics-beacon-parity"] },
  { id: "third-party-scripts", section: "third-party", label: "Scripts de terceiros (chat, reviews, recomendação, ads)", detail: "Cada fornecedor da prod carrega e funciona na candidata.", backedBy: ["third-party-scripts-parity"] },
  // Formulários
  { id: "forms-newsletter", section: "forms", label: "Newsletter", detail: "Envie o formulário e confirme onde o dado chega." },
  { id: "forms-contact", section: "forms", label: "Fale conosco / formulários de página", detail: "Cada formulário da prod existe e grava no mesmo destino." },
  // Rotas e SEO
  { id: "seo-meta", section: "seo", label: "Title, description, canonical e og", backedBy: ["meta-seo-parity", "seo-deep-audit"] },
  { id: "seo-redirects", section: "seo", label: "Redirects e URLs antigas", backedBy: ["redirects-parity", "url-compat-sweep"] },
  { id: "seo-sitemap-robots", section: "seo", label: "Sitemap e robots", backedBy: ["seo-deep-audit"] },
  // Performance e segurança
  { id: "performance-vitals", section: "performance", label: "Core Web Vitals sem regressão", backedBy: ["web-vitals-mobile"] },
  { id: "performance-cache", section: "performance", label: "Cache na borda", backedBy: ["cache-coverage"] },
  { id: "security-review", section: "security", label: "Revisão de segurança", detail: "Pentest / Security Sweeper sem achado aberto." },
  // No aparelho (scenarios no emulator reproduces)
  {
    id: "voiceover-pdp", section: "device", scenario: "voiceover", label: "VoiceOver na página de produto", device: "iPhone (Safari)", page: "pdp",
    steps: ["Ajustes > Acessibilidade > VoiceOver: ligar (ou triplo clique no botão lateral, se o atalho estiver configurado).", "Abra a página de produto pelo link ou QR code.", "Deslize para a direita item a item: nome, preço, cores, tamanhos, botão de comprar.", "Escolha um tamanho e adicione à sacola só com gestos do VoiceOver (toque duplo).", COMPARE],
    expected: "Anuncia nome e preço; cada tamanho com o estado (selecionado, indisponível); o botão de comprar tem nome; ao abrir a sacola o foco vai para ela e volta ao fechar.",
  },
  {
    id: "voiceover-menu", section: "device", scenario: "voiceover", label: "VoiceOver no menu e na busca", device: "iPhone (Safari)", page: "home",
    steps: ["Com o VoiceOver ligado, abra a home.", "Abra o menu, entre numa categoria e feche o menu.", "Abra a busca, digite um termo e escolha uma sugestão.", COMPARE],
    expected: "O botão do menu tem nome e diz se está aberto; o foco fica preso no menu aberto e volta ao botão ao fechar; as sugestões da busca são anunciadas.",
  },
  {
    id: "ios-low-power", section: "device", scenario: "ios-low-power", label: "Modo Pouca Energia", device: "iPhone", page: "home",
    steps: ["Central de Controle (ou Ajustes > Bateria): ligar o Modo Pouca Energia.", "Abra a home, role até o fim, abra uma categoria e um produto.", "Observe banners com vídeo, carrosséis e animações de entrada.", COMPARE],
    expected: "Vídeos que não tocam sozinhos mostram a imagem de capa (nunca um bloco vazio); carrosséis continuam navegáveis; nada fica invisível esperando uma animação que não roda.",
  },
  {
    id: "ios-slow-network", section: "device", scenario: "slow-3g", label: "Rede lenta no iPhone (3G)", device: "iPhone", page: "plp",
    steps: ["Ajustes > Desenvolvedor > Network Link Conditioner: perfil 3G (o menu Desenvolvedor aparece depois de ligar o iPhone a um Mac com o Xcode).", "Abra a categoria, role, filtre e abra um produto; adicione à sacola.", "Toque duas vezes rápido no botão de comprar.", COMPARE],
    expected: "Aparecem placeholders enquanto carrega; nenhum clique fica sem resposta visível; o toque duplo não adiciona dois itens; nenhuma tela branca.",
  },
  {
    id: "inapp-whatsapp", section: "device", scenario: "inapp-whatsapp", linkScenario: "inapp-whatsapp", label: "Link aberto no WhatsApp", device: "iPhone e Android", page: "pdp",
    steps: ["Copie o link do item e envie para você mesma no WhatsApp.", "Toque no link dentro da conversa.", "Confira o produto, escolha um tamanho, adicione à sacola, use o voltar.", COMPARE],
    expected: "Abre o mesmo produto (sem ir para a home), a sacola funciona e o voltar retorna à conversa.",
  },
  {
    id: "inapp-instagram", section: "device", scenario: "inapp-instagram-app", linkScenario: "inapp-instagram", label: "Link aberto no Instagram", device: "iPhone e Android", page: "pdp",
    steps: ["Envie o link do item por DM no Instagram (ou use o link da bio).", "Toque no link: ele abre no navegador do próprio Instagram.", "Adicione à sacola e siga até o carrinho; tente o login, se a loja pedir.", COMPARE],
    expected: "Abre o produto certo dentro do Instagram; popups e login funcionam no navegador do app; os parâmetros de campanha (utm) não somem.",
  },
  {
    id: "inapp-facebook", section: "device", scenario: "inapp-facebook", linkScenario: "inapp-facebook", label: "Link aberto no Facebook / Messenger", device: "iPhone e Android", page: "pdp",
    steps: ["Envie o link do item pelo Messenger.", "Toque no link: ele abre no navegador do Facebook.", "Adicione à sacola e siga até o carrinho.", COMPARE],
    expected: "Abre o produto certo; o `fbclid` que o Facebook acrescenta não quebra a página nem o cache.",
  },
  {
    id: "safari-private", section: "device", scenario: "returning", label: "Safari anônimo × normal", device: "iPhone (Safari)", page: "pdp",
    steps: ["Numa aba normal: adicione um produto à sacola, feche a aba, abra de novo.", "Repita numa aba privada.", "Observe o aviso de cookies e o CEP informado.", COMPARE],
    expected: "Na aba normal a sacola e o CEP continuam ao voltar; na privada a página funciona do zero (sem erro por falta de storage) e o aviso de cookies aparece.",
  },
];

export const checklistFile = (dir: string) => join(dir, "qa", "checklist.json");
const legacyManualFile = (dir: string) => join(dir, "qa", "manual.json");
export const evidenceDir = (dir: string) => join(dir, "qa", "evidence");

export type ChecklistRead =
  | { state: "none" }
  | { state: "invalid"; reason: string }
  | { state: "ok"; checklist: Checklist; legacy?: boolean };

const LEGACY_STATUS: Record<string, ItemStatus> = { pending: "todo", pass: "done", fail: "fail", blocked: "blocked" };

/** The #895 device checklist (`qa/manual.json`), as checklist items. Read only; never deleted. */
function fromLegacy(raw: unknown): Checklist | null {
  // biome-ignore lint/suspicious/noExplicitAny: an older file's shape, read defensively
  const m = raw as any;
  if (m?.version !== 1 || !Array.isArray(m.cases)) return null;
  return {
    version: 1,
    ...(m.candUrl ? { candUrl: m.candUrl } : {}),
    ...(m.prodUrl ? { prodUrl: m.prodUrl } : {}),
    // biome-ignore lint/suspicious/noExplicitAny: same
    items: m.cases.map((c: any) => ({
      id: c.id,
      section: "device",
      label: c.title,
      status: LEGACY_STATUS[c.status] ?? "todo",
      path: c.path,
      scenario: c.scenario,
      linkScenario: c.linkScenario,
      device: c.device,
      steps: c.steps,
      expected: c.expected,
      // biome-ignore lint/suspicious/noExplicitAny: same
      evidence: (c.evidence ?? []).map((e: any) => ({ file: e.file, side: "device", at: e.at, ...(e.label ? { label: e.label } : {}) })),
      ...(c.note ? { note: c.note } : {}),
      ...(c.by ? { by: c.by } : {}),
      ...(c.at ? { at: c.at } : {}),
    })),
  };
}

export function readChecklist(dir: string): ChecklistRead {
  const f = checklistFile(dir);
  const legacy = legacyManualFile(dir);
  const file = existsSync(f) ? f : existsSync(legacy) ? legacy : null;
  if (!file) return { state: "none" };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const candidate = file === legacy ? fromLegacy(raw) : raw;
    if (!candidate) return { state: "invalid", reason: `${basename(file)}: unknown shape` };
    const parsed = Checklist.safeParse(candidate);
    if (!parsed.success) return { state: "invalid", reason: `${basename(file)}: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? "schema"}`.trim() };
    return { state: "ok", checklist: parsed.data, ...(file === legacy ? { legacy: true } : {}) };
  } catch (err) {
    return { state: "invalid", reason: `${basename(file)}: ${(err as Error).message}` };
  }
}

function writeChecklist(dir: string, c: Checklist): void {
  mkdirSync(join(dir, "qa"), { recursive: true });
  const f = checklistFile(dir);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(c, null, 2)}\n`);
  renameSync(tmp, f);
}

export interface InitOptions {
  candUrl?: string;
  prodUrl?: string;
  pages?: Partial<Record<PageRole, string>>;
  /** Only these sections (default: all). */
  sections?: Section[];
}

const DEFAULT_PATH: Record<PageRole, string> = { home: "/", plp: "/", pdp: "/", search: "/s?q=teste", cart: "/cart", missing: "/pagina-que-nao-existe-parity" };

/** Add the template items the checklist lacks. Existing items are never touched. */
export function initChecklist(dir: string, opts: InitOptions = {}): { added: string[]; kept: string[]; checklist: Checklist } {
  const read = readChecklist(dir);
  if (read.state === "invalid") throw new Error(`${read.reason} (fix or move it; it is never overwritten)`);
  const current: Checklist = read.state === "ok" ? read.checklist : { version: 1, items: [] };
  const have = new Set(current.items.map((i) => i.id));
  const added: string[] = [];
  for (const t of TEMPLATES) {
    if (have.has(t.id)) continue;
    if (opts.sections && !opts.sections.includes(t.section)) continue;
    const { page, ...rest } = t;
    current.items.push({ ...rest, ...(page ? { path: opts.pages?.[page] ?? DEFAULT_PATH[page] } : {}), status: "todo", evidence: [] });
    added.push(t.id);
  }
  if (opts.candUrl) current.candUrl = opts.candUrl;
  if (opts.prodUrl) current.prodUrl = opts.prodUrl;
  writeChecklist(dir, current);
  return { added, kept: [...have], checklist: current };
}

/**
 * Add one item a template cannot know about: a go-live note, a form this site has. Refuses an id
 * already in use, so it can never replace a person's verdict.
 */
export function addItem(dir: string, input: Pick<ChecklistItem, "id" | "section" | "label" | "detail" | "path">): ChecklistItem {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.id)) throw new Error(`id "${input.id}": lowercase letters, digits and dashes only`);
  if (!input.label.trim()) throw new Error("an item needs a label: what to verify");
  const read = readChecklist(dir);
  if (read.state === "invalid") throw new Error(`${read.reason} (fix or move it; it is never overwritten)`);
  const checklist: Checklist = read.state === "ok" ? read.checklist : { version: 1, items: [] };
  if (checklist.items.some((i) => i.id === input.id)) throw new Error(`"${input.id}" is already in the checklist`);
  const item = Item.parse(input);
  checklist.items.push(item);
  writeChecklist(dir, checklist);
  return item;
}

/** What the hub owns of an item it writes: everything but a person's record. */
export type HubItem = Pick<ChecklistItem, "id" | "section" | "label" | "detail" | "holds" | "who" | "proof" | "known">;
const HUB_FIELDS = ["label", "detail", "holds", "who", "proof", "known"] as const;

/**
 * Bring the items the hub writes (`origin`) in line with `wanted`: add the missing ones, refresh the hub's fields
 * of the rest, and drop one it no longer wants only while nobody touched it (still `todo`, no note, no evidence, no
 * one recorded). A person's verdict is never changed, and an item of the same id a person added is left alone.
 * Writes only when something changed. An invalid checklist throws: it is never overwritten.
 */
export function syncHubItems(dir: string, origin: "go-live-list", wanted: HubItem[]): { added: string[]; refreshed: string[]; dropped: string[] } {
  const read = readChecklist(dir);
  if (read.state === "invalid") throw new Error(`${read.reason} (fix or move it; it is never overwritten)`);
  const checklist: Checklist = read.state === "ok" ? read.checklist : { version: 1, items: [] };
  const out = { added: [] as string[], refreshed: [] as string[], dropped: [] as string[] };
  const want = new Map(wanted.map((w) => [w.id, w]));
  checklist.items = checklist.items.filter((i) => {
    if (i.origin !== origin || want.has(i.id)) return true;
    const touched = i.status !== "todo" || i.note || i.evidence.length || i.by;
    if (!touched) out.dropped.push(i.id);
    return Boolean(touched);
  });
  for (const w of wanted) {
    const had = checklist.items.find((i) => i.id === w.id);
    if (!had) {
      checklist.items.push(Item.parse({ ...w, origin }));
      out.added.push(w.id);
    } else if (had.origin === origin && HUB_FIELDS.some((k) => had[k] !== w[k])) {
      for (const k of HUB_FIELDS) (had as Record<string, unknown>)[k] = w[k];
      out.refreshed.push(w.id);
    }
  }
  if (out.added.length || out.refreshed.length || out.dropped.length) writeChecklist(dir, checklist);
  return out;
}

/** The link a person opens for an item, with the arrival params of its in-app scenario. */
export function itemUrl(i: Pick<ChecklistItem, "path" | "linkScenario">, base: string | undefined): string | null {
  if (!base || !i.path) return null;
  let url: string;
  try {
    url = new URL(i.path, base).toString();
  } catch {
    return null;
  }
  return i.linkScenario ? decorateUrl(url, scenarioById(i.linkScenario)) : url;
}

const EVIDENCE_EXT = new Set(["png", "jpg", "jpeg", "webp", "heic", "mp4", "mov"]);
export const EVIDENCE_MAX_BYTES = 20 * 1024 * 1024;

export interface RecordInput {
  status: ItemStatus;
  note?: string;
  by?: string;
  evidence?: Array<{ name: string; bytes: Buffer; label?: string; side?: "prod" | "cand" | "device" }>;
  now?: Date;
}

/** Record a person's verdict on one item. Throws with the reason on any refusal. */
export function recordItem(dir: string, id: string, input: RecordInput): ChecklistItem {
  const read = readChecklist(dir);
  if (read.state !== "ok") throw new Error(read.state === "none" ? "no checklist yet: run `parity qa checklist init`" : `checklist invalid: ${read.reason}`);
  const item = read.checklist.items.find((x) => x.id === id);
  if (!item) throw new Error(`no item "${id}" (items: ${read.checklist.items.map((x) => x.id).join(", ")})`);
  if (!ITEM_STATUSES.includes(input.status)) throw new Error(`status must be one of ${ITEM_STATUSES.join(", ")}`);
  const note = input.note?.trim();
  if (NEEDS_NOTE.has(input.status) && !note) throw new Error(`a ${input.status} needs a note: what happened, on which device or page`);
  // An attestation is what a go-live gate reads instead of a run: it names who and what.
  if (item.attests && input.status === "done" && (!note || !(input.by || item.by))) {
    throw new Error(`"${id}" attests the readiness item "${item.attests}": done needs --by and a --note saying what was checked`);
  }
  const at = (input.now ?? new Date()).toISOString();
  const stamp = at.replace(/[:.]/g, "-");
  const files: z.infer<typeof Evidence>[] = [];
  for (const [n, e] of (input.evidence ?? []).entries()) {
    const ext = basename(e.name).split(".").pop()?.toLowerCase() ?? "";
    if (!EVIDENCE_EXT.has(ext)) throw new Error(`evidence ${e.name}: only ${[...EVIDENCE_EXT].join(", ")}`);
    if (e.bytes.length === 0) throw new Error(`evidence ${e.name} is empty`);
    if (e.bytes.length > EVIDENCE_MAX_BYTES) throw new Error(`evidence ${e.name} is over ${EVIDENCE_MAX_BYTES / 1024 / 1024} MB`);
    const file = `${id}-${stamp}-${n}.${ext}`;
    mkdirSync(evidenceDir(dir), { recursive: true });
    writeFileSync(join(evidenceDir(dir), file), e.bytes);
    files.push({ file, at, side: e.side ?? (item.section === "device" ? "device" : "cand"), ...(e.label ? { label: e.label } : {}) });
  }
  item.status = input.status;
  item.note = note || undefined;
  item.at = at;
  item.by = input.by || item.by;
  const qa = readQaContract(dir);
  const cand = siteKey((qa.state === "ok" ? qa.contract.candUrl : undefined) ?? read.checklist.candUrl);
  item.cand = cand ?? undefined; // a new record replaces the old candidate, or clears it
  item.evidence = [...item.evidence, ...files];
  writeChecklist(dir, read.checklist);
  return item;
}

/** An evidence file of the checklist, only by a name an item lists. */
export function checklistEvidence(dir: string, name: string): { bytes: Buffer; ext: string } | null {
  if (!/^[\w.-]+$/.test(name)) return null;
  const read = readChecklist(dir);
  if (read.state !== "ok") return null;
  if (!read.checklist.items.some((i) => i.evidence.some((e) => e.file === name))) return null;
  try {
    return { bytes: readFileSync(join(evidenceDir(dir), name)), ext: name.split(".").pop()?.toLowerCase() ?? "" };
  } catch {
    return null;
  }
}

/** A done item that attests a readiness item, as the attestation the standalone reader takes. */
export function checklistAttestation(dir: string, itemId: string): { by: string; at: string; note: string; cand?: string } | null {
  const read = readChecklist(dir);
  if (read.state !== "ok") return null;
  const i = read.checklist.items.find((x) => x.attests === itemId && x.status === "done" && x.by && x.note && x.at);
  return i ? { by: i.by as string, at: i.at as string, note: i.note as string, ...(i.cand ? { cand: i.cand } : {}) } : null;
}

export type Suggestion = { state: "ok" | "fail" | "not-measured"; run?: string; detail: string };

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
type RawRun = Record<string, any>;

/**
 * What the newest run that ran an item's checks said about them. `ok` only when every one of its
 * checks that ran judged something and passed; any fail or warn is `fail`; a check that never ran
 * (or ran and compared nothing) leaves it `not-measured`. A suggestion, never a status.
 */
export function suggestions(items: ChecklistItem[], dir: string, output?: string): Record<string, Suggestion> {
  const runs: Array<{ id: string; r: RawRun }> = [];
  for (const { id, reportPath } of discoverRuns(dir, output).slice(0, 15)) {
    try {
      runs.push({ id, r: JSON.parse(readFileSync(reportPath, "utf8")) });
    } catch {
      /* torn report */
    }
  }
  const out: Record<string, Suggestion> = {};
  for (const item of items) {
    if (!item.backedBy?.length) continue;
    const hit = runs.find(({ r }) => (r.checks ?? []).some((c: RawRun) => item.backedBy?.includes(c.name) && c.status !== "skipped"));
    if (!hit) {
      out[item.id] = { state: "not-measured", detail: `nenhum run julgou ${item.backedBy.join(", ")}` };
      continue;
    }
    const checks = (hit.r.checks as RawRun[]).filter((c) => item.backedBy?.includes(c.name) && c.status !== "skipped");
    const bad = checks.filter((c) => c.status === "fail" || c.status === "warn");
    out[item.id] = bad.length
      ? { state: "fail", run: hit.id, detail: bad.map((c) => `${c.name}: ${String(c.summary ?? c.status).slice(0, 120)}`).join(" · ") }
      : { state: "ok", run: hit.id, detail: `${checks.map((c) => c.name).join(", ")} passaram (run ${hit.id})` };
  }
  return out;
}

export interface ChecklistView {
  state: "none" | "invalid" | "ok";
  reason?: string;
  legacy?: boolean;
  candUrl?: string;
  prodUrl?: string;
  sections: Array<{ id: Section; label: string }>;
  items: Array<ChecklistItem & { url: string | null; prodLink: string | null; suggestion?: Suggestion }>;
  counts: Record<ItemStatus, number>;
}

/** What the cockpit's checklist tab reads. The checklist's own URLs win over the server's `--cand`. */
export function checklistView(dir: string, opts: { cand?: string; output?: string } = {}): ChecklistView {
  const counts = { todo: 0, partial: 0, done: 0, fail: 0, blocked: 0 };
  const sections = SECTIONS.map((id) => ({ id, label: SECTION_LABEL[id] }));
  const read = readChecklist(dir);
  if (read.state === "none") return { state: "none", sections, items: [], counts };
  if (read.state === "invalid") return { state: "invalid", reason: read.reason, sections, items: [], counts };
  const { checklist } = read;
  const cand = checklist.candUrl ?? opts.cand;
  const sugg = suggestions(checklist.items, dir, opts.output);
  for (const i of checklist.items) counts[i.status]++;
  return {
    state: "ok",
    ...(read.legacy ? { legacy: true } : {}),
    candUrl: cand,
    prodUrl: checklist.prodUrl,
    sections: sections.filter((s) => checklist.items.some((i) => i.section === s.id)),
    items: checklist.items.map((i) => ({ ...i, url: itemUrl(i, cand), prodLink: itemUrl({ path: i.path }, checklist.prodUrl), ...(sugg[i.id] ? { suggestion: sugg[i.id] } : {}) })),
    counts,
  };
}

export interface ChecklistReadinessItem {
  id: "qa-checklist" | "cutover";
  label: string;
  status: "pass" | "fail" | "unknown";
  detail: string;
  evidence?: string;
  link?: string;
}

/**
 * The go-live item, or null when no checklist was ever started (opt-in, see the header).
 *
 * `cutover` items are left out: they can only be verified while the site switches over, and the loop
 * leaves for go-live on this reading, so counting them here would keep it from ever getting there.
 * They have their own gate, `cutoverReadinessItem`.
 */
export function checklistReadinessItem(dir: string): ChecklistReadinessItem | null {
  const read = readChecklist(dir);
  const base = { id: "qa-checklist" as const, label: "Checklist de QA executada", evidence: checklistFile(dir), link: "qa-checklist" };
  if (read.state === "none") return null;
  if (read.state === "invalid") return { ...base, status: "unknown", detail: `checklist inválida: ${read.reason}` };
  const items = read.checklist.items.filter((i) => i.section !== "cutover");
  if (items.length === 0) {
    if (read.checklist.items.length) return null; // only cutover notes: nobody started a QA checklist
    return { ...base, status: "unknown", detail: "a checklist não tem itens" };
  }
  return judge(items, base);
}

/** What must hold at the cutover (`parity readiness --cutover`), or null when nothing was noted. */
export function cutoverReadinessItem(dir: string): ChecklistReadinessItem | null {
  const read = readChecklist(dir);
  const base = { id: "cutover" as const, label: "Itens da virada verificados", evidence: checklistFile(dir), link: "qa-checklist" };
  if (read.state === "none") return null;
  if (read.state === "invalid") return { ...base, status: "unknown", detail: `checklist inválida: ${read.reason}` };
  const items = read.checklist.items.filter((i) => i.section === "cutover");
  if (!items.length) return null;
  // An item that only warns (`holds: false`, the go-live list's defaults) is said, and never holds `done`. With
  // nothing left that holds, the gate compared nothing: never a pass.
  const holding = items.filter((i) => i.holds !== false);
  const warns = items.filter((i) => i.holds === false && i.status !== "done").map((i) => i.label);
  const said = warns.length ? `; só avisam, em aberto: ${warns.slice(0, 3).join(", ")}${warns.length > 3 ? "…" : ""}` : "";
  const r = holding.length ? judge(holding, base) : { ...base, status: "unknown" as const, detail: "nenhum item da virada segura o go-live: nada que o segure foi conferido" };
  return { ...r, detail: `${r.detail}${said}` };
}

function judge(items: ChecklistItem[], base: Pick<ChecklistReadinessItem, "id" | "label" | "evidence" | "link">): ChecklistReadinessItem {
  const by = (s: ItemStatus) => items.filter((i) => i.status === s);
  const fail = by("fail");
  if (fail.length) return { ...base, status: "fail", detail: `${fail.length} de ${items.length} item(ns) falharam: ${fail.map((i) => i.label).slice(0, 3).join(", ")}` };
  const open = [...by("todo"), ...by("partial"), ...by("blocked")];
  if (open.length) {
    return { ...base, status: "unknown", detail: `${items.length - open.length} de ${items.length} feito(s); faltam ${open.map((i) => i.label).slice(0, 3).join(", ")}${open.length > 3 ? "…" : ""}` };
  }
  return { ...base, status: "pass", detail: `${items.length} de ${items.length} item(ns) conferidos, todos ok` };
}

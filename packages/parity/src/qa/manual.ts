import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { decorateUrl, scenarioById } from "../engine/scenarios.ts";

/**
 * The device checklist — the scenarios no emulator reproduces (VoiceOver, iOS Low Power Mode, a
 * link tapped inside WhatsApp, Safari private mode), executed by a person on a real phone and
 * attested here with evidence.
 *
 * `.parity/qa/manual.json` is the record. Three rules:
 * - **A person's verdict is never overwritten.** `init` adds the template cases a checklist does
 *   not have yet and leaves every existing case (status, note, evidence) exactly as it was —
 *   like the migration plan, it carries decisions no rerun can reproduce.
 * - **A failure says why.** `fail` and `blocked` need a note; a red cell nobody can act on is noise.
 * - **Pending is not passing.** The readiness item is `unknown` while any case is pending or
 *   blocked, `fail` on any failure, and `pass` only when every case passed. A checklist with no
 *   cases is `unknown`. With no checklist at all the item is absent: the device checklist is opt-in,
 *   and a migration that never started one is not blocked by it.
 */

export const MANUAL_STATUSES = ["pending", "pass", "fail", "blocked"] as const;
export type ManualStatus = (typeof MANUAL_STATUSES)[number];

const Evidence = z.object({
  /** File name under `.parity/qa/evidence/`. Never a path. */
  file: z.string(),
  label: z.string().optional(),
  at: z.string(),
});

const ManualCase = z.object({
  id: z.string(),
  /** Scenario id (engine/scenarios.ts) the case belongs to, or a device-only one. */
  scenario: z.string(),
  title: z.string(),
  device: z.string(),
  /** Candidate path the case opens. */
  path: z.string(),
  /** Scenario whose arrival params the case's link carries (`inapp-whatsapp`…), when any. */
  linkScenario: z.string().optional(),
  steps: z.array(z.string()),
  expected: z.string(),
  status: z.enum(MANUAL_STATUSES).default("pending"),
  note: z.string().optional(),
  evidence: z.array(Evidence).default([]),
  by: z.string().optional(),
  at: z.string().optional(),
});
export type ManualCase = z.infer<typeof ManualCase>;

const ManualChecklist = z.object({
  version: z.literal(1),
  candUrl: z.string().optional(),
  prodUrl: z.string().optional(),
  cases: z.array(ManualCase),
});
export type ManualChecklist = z.infer<typeof ManualChecklist>;

type PageRole = "home" | "plp" | "pdp";
interface Template extends Omit<ManualCase, "status" | "evidence" | "path" | "note" | "by" | "at"> {
  page: PageRole;
}

const COMPARE = "Repita na prod e compare: a candidata deve se comportar igual.";

/** The cases the oficina migration ran by hand on an iPhone, generalized. */
export const MANUAL_TEMPLATES: readonly Template[] = [
  {
    id: "voiceover-pdp",
    scenario: "voiceover",
    title: "VoiceOver na página de produto",
    device: "iPhone (Safari)",
    page: "pdp",
    steps: [
      "Ajustes > Acessibilidade > VoiceOver: ligar (ou triplo clique no botão lateral, se o atalho estiver configurado).",
      "Abra a página de produto pelo link ou QR code.",
      "Deslize para a direita item a item: nome, preço, cores, tamanhos, botão de comprar.",
      "Escolha um tamanho e adicione à sacola só com gestos do VoiceOver (toque duplo).",
      COMPARE,
    ],
    expected:
      "Anuncia nome e preço; cada tamanho com o estado (selecionado, indisponível); o botão de comprar tem nome; ao abrir a sacola o foco vai para ela e volta ao fechar.",
  },
  {
    id: "voiceover-menu",
    scenario: "voiceover",
    title: "VoiceOver no menu e na busca",
    device: "iPhone (Safari)",
    page: "home",
    steps: [
      "Com o VoiceOver ligado, abra a home.",
      "Abra o menu, entre numa categoria e feche o menu.",
      "Abra a busca, digite um termo e escolha uma sugestão.",
      COMPARE,
    ],
    expected:
      "O botão do menu tem nome e diz se está aberto; o foco fica preso no menu aberto e volta ao botão ao fechar; as sugestões da busca são anunciadas.",
  },
  {
    id: "ios-low-power",
    scenario: "ios-low-power",
    title: "Modo Pouca Energia",
    device: "iPhone",
    page: "home",
    steps: [
      "Central de Controle (ou Ajustes > Bateria): ligar o Modo Pouca Energia.",
      "Abra a home, role até o fim, abra uma categoria e um produto.",
      "Observe banners com vídeo, carrosséis e animações de entrada.",
      COMPARE,
    ],
    expected:
      "Vídeos que não tocam sozinhos mostram a imagem de capa (nunca um bloco vazio); carrosséis continuam navegáveis; nada fica invisível esperando uma animação que não roda.",
  },
  {
    id: "ios-slow-network",
    scenario: "slow-3g",
    title: "Rede lenta no iPhone (3G)",
    device: "iPhone",
    page: "plp",
    steps: [
      "Ajustes > Desenvolvedor > Network Link Conditioner: perfil 3G (o menu Desenvolvedor aparece depois de ligar o iPhone a um Mac com o Xcode).",
      "Abra a categoria, role, filtre e abra um produto; adicione à sacola.",
      "Toque duas vezes rápido no botão de comprar.",
      COMPARE,
    ],
    expected:
      "Aparecem placeholders enquanto carrega; nenhum clique fica sem resposta visível; o toque duplo não adiciona dois itens; nenhuma tela branca.",
  },
  {
    id: "inapp-whatsapp",
    scenario: "inapp-whatsapp",
    linkScenario: "inapp-whatsapp",
    title: "Link aberto no WhatsApp",
    device: "iPhone e Android",
    page: "pdp",
    steps: [
      "Copie o link do caso e envie para você mesma no WhatsApp.",
      "Toque no link dentro da conversa.",
      "Confira o produto, escolha um tamanho, adicione à sacola, use o voltar.",
      COMPARE,
    ],
    expected: "Abre o mesmo produto (sem ir para a home), a sacola funciona e o voltar retorna à conversa.",
  },
  {
    id: "inapp-instagram",
    scenario: "inapp-instagram",
    linkScenario: "inapp-instagram",
    title: "Link aberto no Instagram",
    device: "iPhone e Android",
    page: "pdp",
    steps: [
      "Envie o link do caso por DM no Instagram (ou use o link da bio).",
      "Toque no link: ele abre no navegador do próprio Instagram.",
      "Adicione à sacola e siga até o carrinho; tente o login, se a loja pedir.",
      COMPARE,
    ],
    expected:
      "Abre o produto certo dentro do Instagram; popups e login funcionam no navegador do app; os parâmetros de campanha (utm) não somem.",
  },
  {
    id: "inapp-facebook",
    scenario: "inapp-facebook",
    linkScenario: "inapp-facebook",
    title: "Link aberto no Facebook / Messenger",
    device: "iPhone e Android",
    page: "pdp",
    steps: [
      "Envie o link do caso pelo Messenger.",
      "Toque no link: ele abre no navegador do Facebook.",
      "Adicione à sacola e siga até o carrinho.",
      COMPARE,
    ],
    expected: "Abre o produto certo; o `fbclid` que o Facebook acrescenta não quebra a página nem o cache.",
  },
  {
    id: "safari-private",
    scenario: "returning",
    title: "Safari anônimo × normal",
    device: "iPhone (Safari)",
    page: "pdp",
    steps: [
      "Numa aba normal: adicione um produto à sacola, feche a aba, abra de novo.",
      "Repita numa aba privada.",
      "Observe o aviso de cookies e o CEP informado.",
      COMPARE,
    ],
    expected:
      "Na aba normal a sacola e o CEP continuam ao voltar; na privada a página funciona do zero (sem erro por falta de storage) e o aviso de cookies aparece.",
  },
];

export const manualFile = (dir: string) => join(dir, "qa", "manual.json");
export const evidenceDir = (dir: string) => join(dir, "qa", "evidence");

export type ManualRead = { state: "none" } | { state: "invalid"; reason: string } | { state: "ok"; checklist: ManualChecklist };

export function readManual(dir: string): ManualRead {
  const f = manualFile(dir);
  if (!existsSync(f)) return { state: "none" };
  try {
    const parsed = ManualChecklist.safeParse(JSON.parse(readFileSync(f, "utf8")));
    if (!parsed.success) return { state: "invalid", reason: parsed.error.issues[0]?.message ?? "schema" };
    return { state: "ok", checklist: parsed.data };
  } catch (err) {
    return { state: "invalid", reason: (err as Error).message };
  }
}

function writeManual(dir: string, c: ManualChecklist): void {
  mkdirSync(join(dir, "qa"), { recursive: true });
  const f = manualFile(dir);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(c, null, 2)}\n`);
  renameSync(tmp, f);
}

export interface InitOptions {
  candUrl?: string;
  prodUrl?: string;
  pages?: Partial<Record<PageRole, string>>;
}

/** Add the template cases the checklist lacks. Existing cases are never touched. */
export function initManual(dir: string, opts: InitOptions = {}): { added: string[]; kept: string[]; checklist: ManualChecklist } {
  const read = readManual(dir);
  if (read.state === "invalid") throw new Error(`${manualFile(dir)} is invalid: ${read.reason} (fix or move it; it is never overwritten)`);
  const current: ManualChecklist = read.state === "ok" ? read.checklist : { version: 1, cases: [] };
  const have = new Set(current.cases.map((c) => c.id));
  const added: string[] = [];
  for (const t of MANUAL_TEMPLATES) {
    if (have.has(t.id)) continue;
    const { page, ...rest } = t;
    current.cases.push({ ...rest, path: opts.pages?.[page] ?? "/", status: "pending", evidence: [] });
    added.push(t.id);
  }
  if (opts.candUrl) current.candUrl = opts.candUrl;
  if (opts.prodUrl) current.prodUrl = opts.prodUrl;
  writeManual(dir, current);
  return { added, kept: [...have], checklist: current };
}

/** The link a person opens for a case, with the arrival params of its in-app scenario. */
export function caseUrl(c: ManualCase, base: string | undefined): string | null {
  if (!base) return null;
  let url: string;
  try {
    url = new URL(c.path, base).toString();
  } catch {
    return null;
  }
  return c.linkScenario ? decorateUrl(url, scenarioById(c.linkScenario)) : url;
}

const EVIDENCE_EXT = new Set(["png", "jpg", "jpeg", "webp", "heic", "mp4", "mov"]);
export const EVIDENCE_MAX_BYTES = 20 * 1024 * 1024;

export interface RecordInput {
  status: ManualStatus;
  note?: string;
  by?: string;
  /** Files to attach: a name (for the extension) and the bytes. */
  evidence?: Array<{ name: string; bytes: Buffer; label?: string }>;
  now?: Date;
}

/** Record a person's verdict on one case. Throws with the reason on any refusal. */
export function recordManual(dir: string, id: string, input: RecordInput): ManualCase {
  const read = readManual(dir);
  if (read.state !== "ok") throw new Error(read.state === "none" ? "no checklist yet: run `parity qa manual init`" : `checklist invalid: ${read.reason}`);
  const c = read.checklist.cases.find((x) => x.id === id);
  if (!c) throw new Error(`no case "${id}" (cases: ${read.checklist.cases.map((x) => x.id).join(", ")})`);
  if (!MANUAL_STATUSES.includes(input.status)) throw new Error(`status must be one of ${MANUAL_STATUSES.join(", ")}`);
  const note = input.note?.trim();
  if ((input.status === "fail" || input.status === "blocked") && !note) {
    throw new Error(`a ${input.status} needs a note: what happened, on which device`);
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
    files.push({ file, at, ...(e.label ? { label: e.label } : {}) });
  }
  c.status = input.status;
  c.note = note || undefined;
  c.at = at;
  c.by = input.by || c.by;
  c.evidence = [...c.evidence, ...files];
  writeManual(dir, read.checklist);
  return c;
}

/** An evidence file of the checklist, only by a name a case lists. */
export function manualEvidence(dir: string, name: string): { bytes: Buffer; ext: string } | null {
  if (!/^[\w.-]+$/.test(name)) return null;
  const read = readManual(dir);
  if (read.state !== "ok") return null;
  if (!read.checklist.cases.some((c) => c.evidence.some((e) => e.file === name))) return null;
  try {
    return { bytes: readFileSync(join(evidenceDir(dir), name)), ext: name.split(".").pop()?.toLowerCase() ?? "" };
  } catch {
    return null;
  }
}

export interface ManualReadinessItem {
  id: "manual-scenarios";
  label: string;
  status: "pass" | "fail" | "unknown";
  detail: string;
  evidence?: string;
  link?: string;
}

/** The go-live item, or null when no checklist was ever started (opt-in, see the header). */
export function manualReadinessItem(dir: string): ManualReadinessItem | null {
  const read = readManual(dir);
  const label = "Roteiro no aparelho executado";
  const base = { id: "manual-scenarios" as const, label, evidence: manualFile(dir), link: "scenarios" };
  if (read.state === "none") return null;
  if (read.state === "invalid") return { ...base, status: "unknown", detail: `qa/manual.json inválido: ${read.reason}` };
  const cases = read.checklist.cases;
  if (cases.length === 0) return { ...base, status: "unknown", detail: "o roteiro não tem casos" };
  const by = (s: ManualStatus) => cases.filter((c) => c.status === s);
  const fail = by("fail");
  if (fail.length) return { ...base, status: "fail", detail: `${fail.length} de ${cases.length} caso(s) falharam: ${fail.map((c) => c.title).slice(0, 3).join(", ")}` };
  const open = [...by("pending"), ...by("blocked")];
  if (open.length) {
    return { ...base, status: "unknown", detail: `${cases.length - open.length} de ${cases.length} executado(s); faltam ${open.map((c) => c.title).slice(0, 3).join(", ")}` };
  }
  return { ...base, status: "pass", detail: `${cases.length} de ${cases.length} caso(s) executados no aparelho, todos ok` };
}

export interface ManualView {
  state: "none" | "invalid" | "ok";
  reason?: string;
  candUrl?: string;
  prodUrl?: string;
  /** Each case with the link to open on the phone (null when no candidate URL is known). */
  cases: Array<ManualCase & { url: string | null; prodLink: string | null }>;
  counts: Record<ManualStatus, number>;
}

/** What the cockpit's device tab reads. The checklist's own URLs win over the server's `--cand`. */
export function manualView(dir: string, fallbackCand?: string): ManualView {
  const counts = { pending: 0, pass: 0, fail: 0, blocked: 0 };
  const read = readManual(dir);
  if (read.state === "none") return { state: "none", cases: [], counts };
  if (read.state === "invalid") return { state: "invalid", reason: read.reason, cases: [], counts };
  const { checklist } = read;
  const cand = checklist.candUrl ?? fallbackCand;
  for (const c of checklist.cases) counts[c.status]++;
  return {
    state: "ok",
    candUrl: cand,
    prodUrl: checklist.prodUrl,
    cases: checklist.cases.map((c) => ({ ...c, url: caseUrl(c, cand), prodLink: caseUrl(c, checklist.prodUrl) })),
    counts,
  };
}

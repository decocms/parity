/**
 * The go-live list (#1225, part 5): what must hold on the store's real address once the site switches over, written
 * by the hub into the QA checklist's `cutover` section (`checklist.ts`). There is no second list: `parity readiness
 * --cutover` judges these items with every other cutover note, and the go-live step reads that gate (`hub/go-live.ts`).
 *
 * - An item is added only for what the store has, as production was read (`inventory.json`). Production not read,
 *   or read only in part, is "could not tell" (`known: false`), never "has none": the item is there, and says so.
 * - Each item names who does it and what proves it. The tag manager is also a card of the run from its start
 *   (`hub/go-live-list.ts`): installed so that it loads only on the real address, so no test reaches the store's
 *   analytics. It is a task, not a measurement: it changes no page's score.
 * - deco's own analytics is asked of every migration ({@link ALWAYS}), whatever production has.
 * - Which items hold go-live is {@link GO_LIVE_HOLDS}, decided by the owner (#1225).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { registrableDomain } from "../checks/lib/staging.ts";
import { isTagVendorDomain } from "../checks/lib/tag-manager.ts";
import { type Inventory, loadInventory } from "../migrate/inventory.ts";
import { type ChecklistItem, type HubItem, readChecklist } from "./checklist.ts";

export type GoLiveKind =
  | "tag-manager"
  | "purchase"
  | "forms"
  | "redirects"
  | "indexing"
  | "speed"
  | "chat"
  | "pixels"
  | "deco-analytics";
export const GO_LIVE_KINDS: readonly GoLiveKind[] = [
  "tag-manager",
  "purchase",
  "forms",
  "redirects",
  "indexing",
  "speed",
  "chat",
  "pixels",
  "deco-analytics",
];

/** Kinds no reading of production decides: the new site needs them, the old one having them or not. */
const ALWAYS: ReadonlySet<GoLiveKind> = new Set(["deco-analytics"]);

/**
 * Which items hold go-live (`true`) and which only warn: the owner's decision (#1225, 2027-01-01). Changing a value
 * here changes the gate and the screen at the run's next step; no plan is redone.
 */
export const GO_LIVE_HOLDS: Record<GoLiveKind, boolean> = {
  "tag-manager": true,
  purchase: true,
  forms: true,
  redirects: true,
  indexing: true,
  speed: false,
  chat: false,
  pixels: true,
  "deco-analytics": true,
};

export const itemId = (k: GoLiveKind) => `golive-${k}`;

const WORDS: Record<GoLiveKind, { label: string; who: string; proof: string }> = {
  "tag-manager": {
    label: "Tag manager",
    who: "Agente instala (card do run); uma pessoa confere na virada",
    proof:
      "Antes da virada: no código o container só carrega quando o endereço é o real da loja, e numa prévia publicada a página não pede nada ao googletagmanager.com. Depois: no endereço real, o gtm.js com o id da loja carregando.",
  },
  purchase: {
    label: "Compra",
    who: "Pessoa",
    proof: "Uma compra real (ou até o Pix) no endereço real, e o pedido no painel da plataforma.",
  },
  forms: {
    label: "Formulários",
    who: "Pessoa",
    proof:
      "Cada formulário enviado no endereço real, e o dado chegando ao mesmo destino da produção.",
  },
  redirects: {
    label: "Redirects",
    who: "Agente configura; o hub confere",
    proof:
      "As URLs que a produção redireciona respondem com o mesmo destino e o mesmo código no endereço real (curl -sI).",
  },
  indexing: {
    label: "Indexação",
    who: "Pessoa, no Search Console",
    proof:
      "robots.txt e sitemap no endereço real iguais aos da produção, nenhuma página com noindex, e o sitemap aceito no Search Console.",
  },
  speed: {
    label: "Velocidade",
    who: "O hub mede",
    proof: "Core Web Vitals do endereço real sem regressão frente à produção (parity vitals).",
  },
  chat: {
    label: "Chat",
    who: "Pessoa",
    proof: "O widget de chat abre e uma mensagem chega à equipe, no endereço real.",
  },
  pixels: {
    label: "Pixels pequenos",
    who: "Pessoa",
    proof: "Cada pixel da produção dispara no endereço real (Tag Assistant, Pixel Helper).",
  },
  "deco-analytics": {
    label: "Deco Analytics",
    who: "Pessoa cadastra a loja no Studio, que dá a tag com a chave; agente ou pessoa instala",
    proof:
      "No endereço real, em toda página: o script /_dq/a.js carregando e, depois de navegar, um POST para /_dq/e com resposta 2xx. Numa prévia os eventos são descartados: a prova é só no endereço real.",
  },
};

/** Hosts of a tag manager's container. */
const TAG_MANAGER = /(?:^|\.)(?:googletagmanager\.com|tiqcdn\.com|adobedtm\.com)$/i;
const CHAT =
  /(?:^|\.)(?:zopim\.com|zendesk\.com|zdassets\.com|jivosite\.com|tawk\.to|intercom\.io|intercomcdn\.com|crisp\.chat|livechatinc\.com|freshchat\.com|octadesk\.com|blip\.ai|take\.net|tidio\.co|gorgias\.chat|smartsupp\.com|olark\.com|drift\.com|hs-scripts\.com|huggy\.app|movidesk\.com)$/i;
const FORM_HOST =
  /(?:^|\.)(?:rdstation\.com(?:\.br)?|mailchimp\.com|list-manage\.com|klaviyo\.com|hsforms\.(?:com|net)|typeform\.com|jotform\.com|leadlovers\.com)$/i;
const FORM_SECTION = /newsletter|form|contact|contato|fale|cadastr|lead/i;

/** What the hub knows of production for the list: each kind present, absent, or not known. */
export interface ProductionKnowledge {
  /** `null`: production was not read at all. */
  read: { at: string; complete: boolean } | null;
  has: Record<GoLiveKind, boolean | null>;
  /** Tag manager containers seen (`GTM-…`), for the card. */
  containers: string[];
  /** Where it was read from, for the detail. */
  from: string;
}

/**
 * From `inventory.json` and the site profile the owner answered (`siteProfile`). A kind seen on a page read is
 * there; one not seen is absent only when the inventory is complete, else not known.
 */
export function productionKnowledge(
  inv: Inventory | null,
  siteProfile?: unknown,
): ProductionKnowledge {
  const none = Object.fromEntries(
    GO_LIVE_KINDS.map((k) => [k, ALWAYS.has(k) ? true : null]),
  ) as Record<GoLiveKind, boolean | null>;
  const pagesRead = inv ? Object.values(inv.kinds ?? {}).reduce((n, k) => n + (k.read || 0), 0) : 0;
  if (!inv || !pagesRead)
    return {
      read: null,
      has: none,
      containers: [],
      from: inv ? "inventory.json (nenhuma página lida)" : "sem inventory.json",
    };
  const complete = inv.status === "complete";
  const seen = (yes: boolean) => (yes ? true : complete ? false : null);
  const hosts = (inv.apps ?? []).flatMap((a) => a.hosts ?? []);
  const urls = [...hosts.map((h) => h.url), ...(inv.apps ?? []).flatMap((a) => a.evidence ?? [])];
  const onHost = (re: RegExp) => hosts.some((h) => re.test(h.host));
  const containers = [
    ...new Set(urls.flatMap((u) => u.match(/\bGTM-[A-Z0-9]{4,}\b/g) ?? [])),
  ].sort();
  const purchase =
    siteProfile === "commerce"
      ? true
      : siteProfile === "content"
        ? false
        : seen((inv.kinds?.pdp?.read ?? 0) > 0);
  return {
    read: { at: inv.finishedAt, complete },
    has: {
      "tag-manager": seen(onHost(TAG_MANAGER) || containers.length > 0),
      purchase,
      forms: seen(onHost(FORM_HOST) || (inv.sections ?? []).some((s) => FORM_SECTION.test(s.id))),
      redirects: seen(
        (inv.routes ?? []).some((r) => r.redirect !== undefined) ||
          (inv.attention ?? []).some((a) => a.type === "redirect"),
      ),
      // Every public site is indexed and has a speed: present once any page was read.
      indexing: true,
      speed: true,
      chat: seen(onHost(CHAT)),
      pixels: seen(
        hosts.some(
          (h) => !TAG_MANAGER.test(h.host) && isTagVendorDomain(registrableDomain(h.host)),
        ),
      ),
      "deco-analytics": true,
    },
    containers,
    from: `inventory.json de ${inv.finishedAt}${complete ? "" : " (parcial)"}`,
  };
}

/** The items the list wants now: one per kind the store has, or could have. */
export function wantedItems(
  k: ProductionKnowledge,
  holds: Record<GoLiveKind, boolean> = GO_LIVE_HOLDS,
): HubItem[] {
  return GO_LIVE_KINDS.flatMap((kind): HubItem[] => {
    const has = k.has[kind];
    if (has === false) return [];
    const w = WORDS[kind];
    const ids =
      kind === "tag-manager" && k.containers.length ? ` (${k.containers.join(", ")})` : "";
    const detail =
      has === null
        ? `Não deu para saber se a loja tem isto: ${k.read ? "a leitura da produção foi parcial" : "a produção não foi lida"} (${k.from}). Confira na produção; se a loja não tem, registre feito com essa nota.`
        : ALWAYS.has(kind)
          ? "Obrigatório em toda migração, a loja atual tendo ou não: sem ele o site novo entra no ar sem medição da deco."
          : `A produção tem${ids} (${k.from}).`;
    return [
      {
        id: itemId(kind),
        section: "cutover",
        label: has === null ? `${w.label} (não deu para saber se a loja tem)` : `${w.label}${ids}`,
        detail,
        holds: holds[kind],
        who: w.who,
        proof: w.proof,
        known: has !== null,
      },
    ];
  });
}

export function knowledgeOf(dir: string, siteProfile?: unknown): ProductionKnowledge {
  return productionKnowledge(
    existsSync(join(dir, "inventory.json")) ? loadInventory(dir) : null,
    siteProfile,
  );
}

/** What the screen shows, apart from the scores: what is missing, who does it, what it holds. */
export interface GoLiveListView {
  state: "ok" | "invalid";
  reason?: string;
  items: Array<
    Pick<ChecklistItem, "id" | "label" | "status" | "who" | "proof" | "detail" | "note"> & {
      holds: boolean;
      known: boolean;
    }
  >;
  /** Items not done that hold go-live, and that only warn. */
  holding: number;
  warning: number;
}

export function goLiveListView(dir: string): GoLiveListView {
  const read = readChecklist(dir);
  const empty = { items: [], holding: 0, warning: 0 };
  if (read.state === "invalid") return { state: "invalid", reason: read.reason, ...empty };
  if (read.state === "none") return { state: "ok", ...empty };
  const items = read.checklist.items
    .filter((i) => i.section === "cutover")
    .map((i) => ({
      ...{
        id: i.id,
        label: i.label,
        status: i.status,
        holds: i.holds !== false,
        known: i.known !== false,
      },
      ...(i.who ? { who: i.who } : {}),
      ...(i.proof ? { proof: i.proof } : {}),
      ...(i.detail ? { detail: i.detail } : {}),
      ...(i.note ? { note: i.note } : {}),
    }));
  const open = items.filter((i) => i.status !== "done");
  return {
    state: "ok",
    ...empty,
    items,
    holding: open.filter((i) => i.holds).length,
    warning: open.filter((i) => !i.holds).length,
  };
}

/** A migration's reading with its go-live list beside it (never in it), as the hub's route and tool both answer. */
export function withGoLiveList<R extends { standalone?: unknown }>(
  dir: string,
  r: R,
): R & { goLiveList?: GoLiveListView } {
  return r.standalone || !existsSync(join(dir, "migration.json"))
    ? r
    : { ...r, goLiveList: goLiveListView(dir) };
}

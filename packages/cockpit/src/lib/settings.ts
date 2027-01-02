/**
 * The hub's settings, as the page and the attention bar read them. Pure. The server never sends a
 * secret's value (`set` + `source` only), so what is shown here is where a value comes from.
 */
import type { SettingKey, SettingView, SettingsView } from "./hub.ts";

/** The page's order and wording. One place, so a key added on the server without a label fails the test. */
export const SETTING_META: Array<{ key: SettingKey; label: string; hint: string; kind: "url" | "token" | "id" | "json"; restart?: boolean; group?: "chat" }> = [
  { key: "notifyUrl", label: "Webhook de alertas", hint: "Slack, Google Chat, Discord ou Mattermost. É uma credencial: o valor não é mostrado depois de salvo.", kind: "url" },
  { key: "publicUrl", label: "Endereço público do hub", hint: "O link que vai dentro de cada alerta (ex.: https://hub.exemplo.com).", kind: "url" },
  { key: "prodUrl", label: "URL de produção padrão", hint: "Usada nos painéis lado a lado das migrações que não têm a sua.", kind: "url", restart: true },
  { key: "candUrl", label: "URL candidata padrão", hint: "Idem, para o lado da candidata.", kind: "url", restart: true },
  { group: "chat", key: "chatUrl", label: "deco.chat: endereço", hint: "Vem do link da sala (passo 1): você não digita isto.", kind: "url" },
  { group: "chat", key: "chatRoom", label: "deco.chat: sala", hint: "Vem do link da sala (passo 1): você não digita isto.", kind: "id" },
  { group: "chat", key: "chatBotId", label: "ID do bot", hint: "O deco.chat mostra ao adicionar o bot.", kind: "id" },
  { group: "chat", key: "chatBotToken", label: "Token do bot", hint: "O deco.chat mostra uma única vez. É uma credencial: depois de salvo o valor não aparece mais.", kind: "token" },
  { group: "chat", key: "chatSigningSecret", label: "Segredo de assinatura", hint: "O deco.chat mostra uma única vez. Serve para conferir que cada resposta veio mesmo dele.", kind: "token" },
  { key: "machinePrices", label: "Preço das máquinas", hint: 'Por tipo de worker, em JSON: {"local":{"watts":120,"usdPerKwh":0.2},"container":{"usdPerHour":0.08}}. Sem preço, o custo mostra o tempo e diz "não definido".', kind: "json" },
  { key: "token", label: "Token do hub", hint: "Quem abre o hub usa este token.", kind: "token" },
  { key: "adminToken", label: "Token do admin", hint: "Libera lançar migrações, conversar com o agente e alterar estas configurações. Precisa ser diferente do token do hub.", kind: "token" },
];

/** "definido (via env)" / "não definido": what the row says about a value it will never show. */
export function sourceText(v: Pick<SettingView, "set" | "source">): string {
  if (!v.set) return "não definido";
  return `definido (via ${v.source === "file" ? "arquivo" : v.source ?? "?"})`;
}

/** Why a row cannot be edited, or null. A key the process was given wins over the file, so editing it would change nothing. */
export function lockedText(v: Pick<SettingView, "locked" | "source">): string | null {
  return v.locked ? `somente leitura: veio de ${v.source === "env" ? "uma variável de ambiente" : "uma flag"} e vale mais que o arquivo` : null;
}

/** The attention bar links here only once the answer is known to be "no webhook": loading or an older hub says nothing. */
export const needsWebhook = (s: SettingsView | null | undefined): boolean => !!s && s.keys.find((k) => k.key === "notifyUrl")?.set === false;

/** Rotating changes what every other open session must present. */
/** The handles a person types: `@ana, bia` → `["ana", "bia"]`. */
export const parseHandles = (text: string): string[] => text.split(/[\s,;]+/).map((h) => h.replace(/^@/, "")).filter(Boolean);

export const ROTATE_WARNING = "Quem estiver com o hub aberto (outras abas, o celular, o MCP) vai precisar do novo token. Este navegador continua dentro.";

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/;

/** The address deco.chat is told to call. The page's own origin only counts when it is not loopback: deco.chat cannot reach this machine's localhost. */
export function hubBase(publicUrl: string | undefined, origin: string): string | null {
  if (publicUrl) return publicUrl.replace(/\/$/, "");
  try {
    return LOOPBACK.test(new URL(origin).hostname) ? null : new URL(origin).origin;
  } catch {
    return null;
  }
}
export const botInstallUrl = (publicUrl: string | undefined, origin: string): string | null => {
  const base = hubBase(publicUrl, origin);
  return base ? `${base}/api/chat/bot` : null;
};

export type ChatState =
  | { state: "connected"; text: string }
  | { state: "untested"; text: string }
  | { state: "incomplete"; step: 1 | 2 | 3; text: string }
  | { state: "off"; text: string }
  | { state: "error"; text: string };

/** The host of an address that may have come by flag, env or a hand-edited file, where nothing checked it. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export const CHAT_STEP_NAMES = { 1: "Sala", 2: "Instalar o bot", 3: "Colar o que o deco.chat mostrou" } as const;

/**
 * The one line at the top of the deco.chat tab. "Conectado" needs everything: the three steps filled in
 * AND a test that passed AND no refusal newer than that test. Anything unknown (an older hub, no test yet,
 * a change since the test) is "não testado": a green state nobody earned is the failure to avoid here.
 */
export function chatState(s: SettingsView): ChatState {
  if (s.chat?.off) return { state: "off", text: "Desligado: este hub atende mais de uma organização, e a sala é uma só para o hub inteiro. O bot não posta nada." };
  const set = (k: SettingKey) => s.keys.find((x) => x.key === k)?.set === true;
  const step: 1 | 2 | 3 | null = !(set("chatUrl") && set("chatRoom")) ? 1 : !set("publicUrl") ? 2 : !(set("chatBotId") && set("chatBotToken") && set("chatSigningSecret")) ? 3 : null;
  if (step) return { state: "incomplete", step, text: `Incompleto: falta o passo ${step} (${CHAT_STEP_NAMES[step]})` };
  const c = s.chat;
  const last = c?.lastCheck ?? null;
  // A refusal the bot met after the last test (or with no test at all) wins over an older pass.
  if (c?.error && (!last || c.error.at > last.at)) return { state: "error", text: `Com erro: ${c.error.words}` };
  if (last && !last.ok) return { state: "error", text: `Com erro: ${last.words}` };
  if (last?.ok) return { state: "connected", text: c?.lastInboundAt ? "O envio e o recebimento estão funcionando." : "O envio funciona. Falta conferir a volta: na sala, clique em Testar no bot (passo 4)." };
  return { state: "untested", text: "Não testado: use o passo 4 para conferir" };
}

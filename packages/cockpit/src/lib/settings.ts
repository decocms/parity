/**
 * The hub's settings, as the page and the attention bar read them. Pure. The server never sends a
 * secret's value (`set` + `source` only), so what is shown here is where a value comes from.
 */
import type { SettingKey, SettingView, SettingsView } from "./hub.ts";

/** The page's order and wording. One place, so a key added on the server without a label fails the test. */
export const SETTING_META: Array<{ key: SettingKey; label: string; hint: string; kind: "url" | "token" | "id" | "json"; restart?: boolean }> = [
  { key: "notifyUrl", label: "Webhook de alertas", hint: "Slack, Google Chat, Discord ou Mattermost. É uma credencial: o valor não é mostrado depois de salvo.", kind: "url" },
  { key: "publicUrl", label: "Endereço público do hub", hint: "O link que vai dentro de cada alerta (ex.: https://hub.exemplo.com).", kind: "url" },
  { key: "prodUrl", label: "URL de produção padrão", hint: "Usada nos painéis lado a lado das migrações que não têm a sua.", kind: "url", restart: true },
  { key: "candUrl", label: "URL candidata padrão", hint: "Idem, para o lado da candidata.", kind: "url", restart: true },
  { key: "chatUrl", label: "deco.chat: endereço", hint: "O endereço do deco.chat onde o bot está instalado (https).", kind: "url" },
  { key: "chatRoom", label: "deco.chat: sala", hint: "O id da sala onde o parity bot posta (ex.: a sala de migrações).", kind: "id" },
  { key: "chatBotId", label: "deco.chat: id do bot", hint: "O id do channel bot, mostrado na instalação.", kind: "id" },
  { key: "chatBotToken", label: "deco.chat: token do bot", hint: "Mostrado uma única vez na instalação. É uma credencial: o valor não é mostrado depois de salvo.", kind: "token" },
  { key: "chatSigningSecret", label: "deco.chat: segredo de assinatura", hint: "Confere que cada resposta veio mesmo do deco.chat. A URL do bot é <endereço público do hub>/api/chat/bot.", kind: "token" },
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

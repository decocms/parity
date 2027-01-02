import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CLIENT_NOTE } from "./client-notes.ts";
import { wordsLine } from "./question-words.ts";

/**
 * Tells the owner, outside the hub, that a run needs them. A parked question blocks the work it
 * names until someone answers it, and the owner only learned of one by opening the hub: a live run
 * carried open questions for rounds with nobody aware. The hub polls its local migrations and
 * posts each NEW open question, and each transition into `stopped`, to one webhook.
 *
 * The body carries `text` (Slack, Google Chat, Mattermost) and `content` (Discord), so a plain
 * incoming-webhook URL works on any of them. What was sent is remembered in a file, so a hub
 * restart does not resend every open question.
 */

export interface Watched {
  id: string;
  name: string;
  /** Open questions only. */
  questions: Array<{
    id: string;
    question?: string;
    kind?: string;
    blocks?: string;
    code?: string;
    phase?: string;
    options?: string[];
  }>;
  runState: { status?: string; reason?: string } | null;
}

export interface Sent {
  /** `<migration>:<question id>` already announced. */
  questions: string[];
  /** Last run status seen per migration, to announce a transition once. */
  status: Record<string, string>;
}

/** Pure: what to announce now, and what to remember. The first poll of a migration only records its run status. */
export function alertsFor(
  now: Watched[],
  sent: Sent,
  link: (id: string) => string | null,
): { messages: string[]; next: Sent } {
  const messages: string[] = [];
  const known = new Set(sent.questions);
  const next: Sent = { questions: [...sent.questions], status: { ...sent.status } };
  for (const m of now) {
    const url = link(m.id);
    const fresh = m.questions.filter((q) => !known.has(`${m.id}:${q.id}`));
    if (fresh.length) {
      const lines = fresh.map((q) => {
        // A client's note is their content, and this goes to a third party: the hub shows it, the webhook does not.
        // The hub's words when the shape has them; what it blocks is the run's identifier, said only when the
        // sentence as written is all there is.
        const said = wordsLine(q);
        const text = q.blocks?.startsWith(CLIENT_NOTE)
          ? "um comentário do cliente no quadro espera sua decisão"
          : said.line.replace(/\s+/g, " ").slice(0, 280);
        const blocks = !said.known && q.blocks ? ` (trava: ${q.blocks.slice(0, 120)})` : "";
        return `• ${q.kind === "hard-stop" ? "[bloqueia] " : ""}${text}${blocks}`;
      });
      messages.push(
        `parity · ${m.name}: ${fresh.length === 1 ? "1 pergunta precisa" : `${fresh.length} perguntas precisam`} de você\n${lines.join("\n")}${url ? `\nResponder: ${url}` : ""}`,
      );
      next.questions.push(...fresh.map((q) => `${m.id}:${q.id}`));
    }
    const status = m.runState?.status;
    if (!status) continue;
    const before = sent.status[m.id];
    if (status === "stopped" && before !== undefined && before !== "stopped") {
      messages.push(
        `parity · ${m.name}: a migração parou${m.runState?.reason ? ` (${m.runState.reason})` : ""}${url ? `\n${url}` : ""}`,
      );
    }
    next.status[m.id] = status;
  }
  // Answered questions drop out, so the remembered list stays the size of what is open.
  const open = new Set(now.flatMap((m) => m.questions.map((q) => `${m.id}:${q.id}`)));
  next.questions = next.questions.filter((k) => open.has(k));
  return { messages, next };
}

export function readSent(file: string): Sent {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return { questions: Array.isArray(s.questions) ? s.questions : [], status: s.status ?? {} };
  } catch {
    return { questions: [], status: {} };
  }
}

/** One POST to the webhook; true when it answered 2xx. The notifier and the settings page's "Testar" share it. */
export async function postWebhook(url: string, body: string): Promise<boolean> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  return r.ok;
}

/** The webhook URL is a credential, and a failed `fetch` can quote it in its message: never let it reach a log. */
export function redactUrl(message: string, url: string | undefined): string {
  return url ? message.split(url).join("<webhook>") : message;
}

/** The body of a webhook message, in the shape every supported chat accepts. */
export const webhookBody = (text: string) => JSON.stringify({ text, content: text.slice(0, 2000) });

/**
 * Polls every `everyMs`; a failed post is retried next poll (nothing is marked sent until it lands).
 * `url` and `link` may be functions, read on every tick: the webhook is set from the hub's settings
 * page while it runs, and no restart should be needed for an alert to start (or stop) flowing.
 */
export function startNotifier(o: {
  url: string | (() => string | undefined);
  file: string;
  poll: () => Promise<Watched[]>;
  link: (id: string) => string | null;
  everyMs?: number;
  post?: (url: string, body: string) => Promise<boolean>;
}): () => void {
  const post = o.post ?? postWebhook;
  let busy = false;
  const tick = async () => {
    const url = typeof o.url === "function" ? o.url() : o.url;
    // No webhook (yet): nothing to poll for, and nothing is marked sent, so the questions open
    // when one is set are announced then.
    if (!url || busy) return;
    busy = true;
    try {
      const sent = readSent(o.file);
      const { messages, next } = alertsFor(await o.poll(), sent, o.link);
      for (const text of messages) {
        if (!(await post(url, webhookBody(text)))) return;
      }
      if (!existsSync(dirname(o.file))) mkdirSync(dirname(o.file), { recursive: true });
      writeFileSync(o.file, JSON.stringify(next));
    } catch (e) {
      console.error(`notify: ${redactUrl((e as Error).message, url)}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  const t = setInterval(() => void tick(), o.everyMs ?? 60_000);
  t.unref?.();
  return () => clearInterval(t);
}

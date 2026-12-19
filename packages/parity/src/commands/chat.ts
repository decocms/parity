import { resolve } from "node:path";
import chalk from "chalk";

/**
 * `parity chat say <text> [--reply-to <messageId>]` — how the orchestrator answers a person who wrote
 * to its migration in deco.chat. It goes through the local hub, with the HUB token: the bot token
 * lives in the hub and never in an agent's environment. The hub posts in this migration's thread and
 * acks the person's line `done`.
 */
export interface ChatSayOptions {
  dir: string;
  replyTo?: string;
  hub?: string;
  token?: string;
}

export async function chatSayCommand(
  text: string,
  opts: ChatSayOptions,
  doFetch: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (!text.trim()) {
    console.error(chalk.red("text is empty"));
    return 1;
  }
  const replyTo = opts.replyTo === undefined ? undefined : Number(opts.replyTo);
  if (replyTo !== undefined && !(Number.isInteger(replyTo) && replyTo > 0)) {
    console.error(chalk.red(`--reply-to must be a deco.chat message id, got "${opts.replyTo}"`));
    return 1;
  }
  const hub = (opts.hub ?? env.PARITY_HUB_URL ?? "http://127.0.0.1:4400").replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(hub);
  } catch {
    console.error(chalk.red("the hub url is not a valid URL (--hub or PARITY_HUB_URL)"));
    return 1;
  }
  // The hub token travels in this request: https, or plain http to this machine only.
  if (
    u.protocol !== "https:" &&
    !(u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
  ) {
    console.error(chalk.red("the hub url must be https (plain http only for loopback)"));
    return 1;
  }
  const token = opts.token ?? env.PARITY_HUB_TOKEN;
  try {
    const r = await doFetch(`${hub}/api/chat/say`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        text,
        dir: resolve(opts.dir),
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return 0;
    const err = ((await r.json().catch(() => ({}))) as { error?: string }).error;
    console.error(chalk.red(`hub refused (HTTP ${r.status})${err ? `: ${err}` : ""}`));
    return 1;
  } catch {
    console.error(chalk.red(`could not reach the hub at ${u.origin}`));
    return 1;
  }
}

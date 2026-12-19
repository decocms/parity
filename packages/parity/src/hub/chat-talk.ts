import { loadPlan } from "../migrate/plan.ts";
import { scoreOfRecord } from "../migrate/score.ts";
import { readQuestions } from "../questions.ts";
import { defaultOutput, readEvents, runState } from "./data.ts";

/**
 * What a person can say to a migration from its deco.chat thread. Everything here is pure or reads
 * the migration's own files: no LLM, no network. The routing and the posts live in `chat-bot.ts`.
 *
 * The text is untrusted. It is classified by fixed words only (the whole line must BE the word, so
 * "status do checkout não funciona" is a question for the agent, not a status request), and anything
 * else goes to the agent as data, wrapped (`hooks/lib/cards.mjs`), never as an instruction.
 */

export type Intent = "status" | "resume" | "thanks" | "say";

const STATUS =
  /^(?:status|como\s+(?:est[aá]|t[aá]|vai|anda)(?:\s+(?:a\s+)?(?:migra[cç][aã]o|isso|tudo|por\s+a[ií]))?)$/i;
const RESUME = /^(?:retomar|retoma|resume)$/i;
const THANKS = /^(?:valeu|vlw|obrigad[oa]|ok|beleza|show|blz|thanks?|thx)$/i;
const NEW =
  /\b(?:nova\s+migra[cç][aã]o|iniciar\s+(?:uma\s+)?migra[cç][aã]o|start\s+(?:a\s+)?migration|new\s+migration)\b/i;

/** `@tag`s are how the room addresses the bot; they are not part of what is said. */
const stripMentions = (s: string) => s.replace(/(?:^|\s)@[\w.-]+/g, " ");
const tidy = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s,:;.!?-]+|[\s,:;.!?-]+$/g, "");

/** The intent of one line. `address` (the migration's id/name, when it was named) is taken out first. */
export function classify(text: string, address: string[] = []): Intent {
  let t = stripMentions(text);
  for (const a of address) t = t.replace(new RegExp(`\\b${escapeRe(a)}\\b`, "gi"), " ");
  t = tidy(t);
  if (STATUS.test(t)) return "status";
  if (RESUME.test(t)) return "resume";
  if (THANKS.test(t)) return "thanks";
  return "say";
}

/** A request to start a NEW migration: out of scope from the chat (the hub wizard does it). */
export const asksNewMigration = (text: string) => NEW.test(text);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface Named {
  id: string;
  name: string;
}

/** The migration a main-line mention names, by id or name as whole words. null = none; "many" = ambiguous. */
export function nameMatch<T extends Named>(text: string, migrations: T[]): T | "many" | null {
  const t = stripMentions(text);
  const hits = migrations.filter((m) =>
    [m.id, m.name].some(
      (n) => n && new RegExp(`(?:^|[^\\w-])${escapeRe(n)}(?![\\w-])`, "i").test(t),
    ),
  );
  return hits.length === 1 ? (hits[0] as T) : hits.length > 1 ? "many" : null;
}

const STATUS_PT: Record<string, string> = {
  running: "rodando",
  waiting: "esperando um agente em segundo plano",
  paused: "pausada",
  stopped: "parada",
  "no-events": "sem eventos ainda",
};

/**
 * The one-block status. Every field is read from the migration's files and left out (or "sem dados")
 * when it is not there: a made-up zero reads as a fact.
 */
export function statusBlock(
  dir: string,
  name: string,
  link: string | null,
  now = Date.now(),
): string {
  const out: string[] = [];
  let events: ReturnType<typeof readEvents> = [];
  try {
    events = readEvents(dir);
  } catch {
    /* unreadable log = no data */
  }
  if (!events.length) {
    out.push(`Migração ${name}: sem dados (nenhum evento registrado ainda).`);
  } else {
    const rs = runState(events, now);
    out.push(
      `Migração ${name}: ${STATUS_PT[rs.status] ?? rs.status}${rs.reason ? ` — ${rs.reason}` : ""}.`,
    );
  }
  try {
    const rows = loadPlan(dir)?.components ?? [];
    if (rows.length) {
      const by = new Map<string, number>();
      for (const c of rows) by.set(c.status, (by.get(c.status) ?? 0) + 1);
      out.push(
        `Plano: ${rows.length} componentes — ${[...by].map(([s, n]) => `${n} ${s}`).join(", ")}.`,
      );
    } else out.push("Plano: sem dados.");
  } catch {
    out.push("Plano: sem dados.");
  }
  try {
    const open = readQuestions(dir).filter((q) => q.status === "open").length;
    out.push(`Perguntas abertas: ${open}.`);
  } catch {
    out.push("Perguntas abertas: sem dados.");
  }
  const last = [...events].reverse().find((e) => typeof e.type === "string");
  if (last) {
    const age = Math.max(0, Math.round((now - Date.parse(String(last.ts))) / 60_000));
    out.push(
      `Último evento: ${String(last.type).slice(0, 60)}${Number.isFinite(age) ? ` (há ${age} min)` : ""}.`,
    );
  }
  try {
    const s = scoreOfRecord(dir, defaultOutput(dir));
    if (s.measured) out.push(`Score: ${s.score}.`);
  } catch {
    /* no score = no line */
  }
  if (link) out.push(link);
  return out.join("\n");
}

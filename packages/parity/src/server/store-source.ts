import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { McpHttpClient } from "../design/remote.ts";
import { domainFromInput } from "../intake/site-directory.ts";
import { isPrivateAddress } from "../notify.ts";
import type { CredentialBox } from "./credential-box.ts";
import { writeSettingsFile } from "./hub-settings.ts";
import { isLoopback } from "./hub-util.ts";

/**
 * A list of stores an organization keeps somewhere else (a CRM, a pipeline, a spreadsheet behind an
 * endpoint), offered by the new-migration form before the person types. Off until an admin of that
 * organization configures it, and one per organization: the organization is always the caller's
 * session, never a value in the request, so another organization's member reaches neither the rows
 * nor the fact that a source exists (the answer is the same as for no source at all).
 *
 * Two shapes, because that is how such lists are reachable today:
 *  - `json`: an HTTPS GET that answers a JSON list of `{name, url, platform?, status?, logo?}`;
 *  - `mcp`: one tool of an MCP server (streamable HTTP), with fixed arguments, through the hub's own
 *    `McpHttpClient`: no MCP SDK is a dependency here.
 * Every source names its fields its own way, so either can carry a field map.
 *
 * The address comes from a person and the hub fetches it from its own network: a private, loopback or
 * link-local address (literal or resolved) is refused unless the hub runs without sign-in on loopback,
 * where whoever configures it already runs this machine. A redirect is followed only to the same
 * origin and only for a GET. The resolve-then-fetch check leaves a DNS-rebinding window, the same one
 * notify.ts documents: pin the address with a custom agent if that ever matters.
 *
 * The credential is sealed in the credential box (credential-box.ts) and leaves this process only as
 * the `authorization` header of the call to that address: no answer, error or log line carries it, and
 * no upstream text is passed on (an error body may echo a header). What comes back is DATA: validated,
 * bounded, an address reduced to an origin; the rows reach the form and nothing else. A row the person
 * picks becomes the store's address and brand, exactly as a typed one does, so its name is one bounded
 * line with control and direction characters taken out.
 */
export const STORE_SOURCE = {
  timeoutMs: 6000,
  maxBytes: 2 * 1024 * 1024,
  maxRows: 1000,
  ttlMs: 5 * 60_000,
  /** A failure is kept for less: a source that was down for a minute should not hide itself for five. */
  failTtlMs: 30_000,
} as const;
const SEALED_ID = "store-source";
const SEALED_KIND = "store-source";

const field = z
  .string()
  .trim()
  .regex(
    /^[\w$-]{1,60}(\.[\w$-]{1,60}){0,4}$/,
    "um nome de campo (a.b para um campo dentro de outro)",
  );
const mapSchema = z
  .object({ list: field, name: field, url: field, platform: field, status: field, logo: field })
  .partial()
  .strict();
export type FieldMap = z.infer<typeof mapSchema>;

const configSchema = z
  .object({
    enabled: z.boolean(),
    shape: z.enum(["json", "mcp"]),
    url: z.string().trim().min(1).max(2000),
    tool: z
      .string()
      .trim()
      .regex(/^[\w./-]{1,128}$/, "o nome de uma ferramenta do servidor MCP")
      .optional(),
    args: z
      .record(z.string(), z.unknown())
      .refine((a) => JSON.stringify(a).length <= 4000, "argumentos grandes demais")
      .optional(),
    map: mapSchema.optional(),
  })
  .strict()
  .refine((c) => c.shape !== "mcp" || !!c.tool, {
    message: "tool: o nome da ferramenta que lista as lojas",
    path: ["tool"],
  });
export type StoreSourceConfig = z.infer<typeof configSchema>;
interface Stored extends StoreSourceConfig {
  credential?: string;
  updatedAt: string;
}

/** One line, no control or direction characters, at most `max`; nothing left = undefined. */
function line(v: unknown, max: number): string | undefined {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const s = String(v)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  return s || undefined;
}

const rowSchema = z.object({
  name: z.string(),
  url: z.string(),
  host: z.string(),
  platform: z.string().optional(),
  status: z.string().optional(),
  logo: z.string().optional(),
});
export type StoreRow = z.infer<typeof rowSchema>;

const at = (o: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (v, k) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? (v as Record<string, unknown>)[k]
          : undefined,
      o,
    );

/** A store's address as an origin; null for anything but a public http(s) host. */
function originOf(v: unknown): { url: string; host: string } | null {
  const s = line(v, 500);
  const origin = s ? domainFromInput(s) : null;
  if (!origin) return null;
  const u = new URL(origin);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.username || u.password || isLoopback(host) || isPrivateAddress(host) || !host.includes("."))
    return null;
  return { url: u.origin, host: u.host };
}

/** The list inside an answer: `map.list`, the answer itself, or its only list. */
function listOf(body: unknown, map: FieldMap): unknown[] | null {
  const v = map.list ? at(body, map.list) : body;
  if (Array.isArray(v)) return v;
  if (map.list || !v || typeof v !== "object") return null;
  const lists = Object.values(v).filter(Array.isArray);
  return lists.length === 1 ? (lists[0] as unknown[]) : null;
}

/** Rows out of whatever came back. `dropped`: rows that were not a store with an address, said, not hidden. */
export function readRows(
  body: unknown,
  map: FieldMap = {},
): { rows: StoreRow[]; dropped: number } | null {
  const list = listOf(body, map);
  if (!list) return null;
  const rows: StoreRow[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const raw of list) {
    if (rows.length >= STORE_SOURCE.maxRows) break;
    const where = originOf(at(raw, map.url ?? "url"));
    if (!where || seen.has(where.url)) {
      dropped++;
      continue;
    }
    seen.add(where.url);
    const logo = line(at(raw, map.logo ?? "logo"), 500);
    rows.push(
      rowSchema.parse({
        name: line(at(raw, map.name ?? "name"), 120) ?? where.host,
        ...where,
        platform: line(at(raw, map.platform ?? "platform"), 40),
        status: line(at(raw, map.status ?? "status"), 40),
        logo: logo && /^https:\/\/[^\s"'<>]+$/.test(logo) ? logo : undefined,
      }),
    );
  }
  return { rows, dropped };
}

/** Why the address is refused, or null. `local`: the hub has no sign-in and listens on loopback. */
export function refuseAddress(raw: string, local: boolean): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "url: não é um endereço válido";
  }
  if (u.username || u.password)
    return "url: sem usuário e senha no endereço; use o campo da credencial";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loop = isLoopback(host) || host.endsWith(".localhost");
  if (u.protocol === "http:" ? !(loop && local) : u.protocol !== "https:")
    return "url: precisa ser https";
  if (!local && (loop || host.endsWith(".local") || isPrivateAddress(host)))
    return "url: um endereço privado ou local não é aceito neste hub";
  return null;
}

/** What a failure says: a fixed sentence, never the upstream's text (it can echo the credential). */
class SourceError extends Error {}

export interface StoreSourceDeps {
  /** Where the organizations' files live (the hub's accounts dir); absent = nothing is persisted. */
  dir: string | undefined;
  box: CredentialBox | null;
  /** The hub has no sign-in and listens on loopback. */
  local: boolean;
  fetch?: typeof fetch;
  lookup?: (host: string) => Promise<Array<{ address: string }>>;
  now?: () => number;
}

export type Loaded =
  | { ok: true; rows: StoreRow[]; dropped: number; at: string }
  | { ok: false; error: string; at: string };
/** What the form reads. With no source, or one turned off, it is exactly `{configured: false}`, for any organization. */
export type FormView =
  | { configured: false }
  | { configured: true; rows: StoreRow[]; error?: string };
/** What the settings screen reads: never the credential, only whether there is one. */
export type AdminView =
  | { configured: false; persisted: boolean }
  | ({
      configured: true;
      persisted: boolean;
      hasCredential: boolean;
      updatedAt: string;
    } & StoreSourceConfig);

export function createStoreSources(d: StoreSourceDeps) {
  const now = d.now ?? Date.now;
  const fetchFn = d.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const lookup = d.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
  const cache = new Map<string, { until: number; value: Promise<Loaded> }>();
  // Without sign-in there is one organization, the hub: its file sits beside the organizations' folders.
  const fileOf = (org: string) =>
    d.dir
      ? org
        ? join(d.dir, ".orgs", createHash("sha256").update(org).digest("hex"), ".store-source.json")
        : join(d.dir, ".store-source.json")
      : undefined;

  function read(org: string): Stored | null {
    const f = fileOf(org);
    if (!f) return null;
    try {
      const raw = JSON.parse(readFileSync(f, "utf8"));
      const c = configSchema.safeParse({
        enabled: raw.enabled,
        shape: raw.shape,
        url: raw.url,
        tool: raw.tool,
        args: raw.args,
        map: raw.map,
      });
      return c.success
        ? {
            ...c.data,
            credential: typeof raw.credential === "string" ? raw.credential : undefined,
            updatedAt: String(raw.updatedAt ?? ""),
          }
        : null;
    } catch {
      return null;
    }
  }

  /** fetch, with the address checked again on every hop, a deadline, and the body read up to the limit. */
  const guarded =
    (deadline: AbortSignal) =>
    async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      let url = String(input);
      for (let hop = 0; ; hop++) {
        const why = refuseAddress(url, d.local);
        if (why) throw new SourceError(why);
        const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
        if (!d.local && !/^[\d.]+$|:/.test(host)) {
          const addrs = await lookup(host).catch(() => {
            throw new SourceError("o endereço não resolve");
          });
          if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address)))
            throw new SourceError("o endereço aponta para uma rede privada");
        }
        const res = await fetchFn(url, { ...init, redirect: "manual", signal: deadline }).catch(
          (e: Error) => {
            throw new SourceError(
              e.name === "TimeoutError" || deadline.aborted
                ? `não respondeu em ${STORE_SOURCE.timeoutMs / 1000} s`
                : "não deu para conectar",
            );
          },
        );
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel();
          const next = res.headers.get("location");
          const to = next ? new URL(next, url) : null;
          if (
            !to ||
            to.origin !== new URL(url).origin ||
            (init.method ?? "GET") !== "GET" ||
            hop >= 2
          )
            throw new SourceError("redirecionou para outro endereço");
          url = to.href;
          continue;
        }
        const reader = res.body?.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        while (reader) {
          const { done, value } = await reader.read().catch(() => {
            throw new SourceError(`não respondeu em ${STORE_SOURCE.timeoutMs / 1000} s`);
          });
          if (done) break;
          size += value.length;
          if (size > STORE_SOURCE.maxBytes) {
            await reader.cancel();
            throw new SourceError(`respondeu mais de ${STORE_SOURCE.maxBytes / 1024 / 1024} MB`);
          }
          parts.push(value);
        }
        return new Response(res.status === 204 ? null : Buffer.concat(parts), {
          status: res.status,
          headers: res.headers,
        });
      }
    };

  async function load(org: string, s: Stored): Promise<Loaded> {
    const stamp = () => new Date(now()).toISOString();
    try {
      let token: string | undefined;
      if (s.credential) {
        if (!d.box) throw new SourceError("as credenciais deste hub não abrem");
        try {
          token = d.box.open(org, SEALED_ID, s.credential, SEALED_KIND);
        } catch {
          throw new SourceError("a credencial guardada não abre: salve de novo");
        }
      }
      const deadline = AbortSignal.timeout(STORE_SOURCE.timeoutMs);
      const get = guarded(deadline);
      let body: unknown;
      if (s.shape === "json") {
        const r = await get(s.url, {
          headers: {
            accept: "application/json",
            "user-agent": "parity",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        });
        if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
        try {
          body = JSON.parse(await r.text());
        } catch {
          throw new SourceError("a resposta não é JSON");
        }
      } else {
        const client = new McpHttpClient(s.url, token, {
          fetch: get as typeof fetch,
          timeoutMs: STORE_SOURCE.timeoutMs,
        });
        try {
          body = await client.json(s.tool as string, s.args ?? {});
        } catch (e) {
          if (e instanceof SourceError) throw e;
          // The client's messages carry the server's text: only which step failed is kept.
          const m = /^MCP (\d{3})/.exec((e as Error).message);
          throw new SourceError(m ? `HTTP ${m[1]}` : "a ferramenta falhou ou não devolveu JSON");
        }
      }
      const got = readRows(body, s.map ?? {});
      if (!got) throw new SourceError("a resposta não tem uma lista de lojas");
      return { ok: true, ...got, at: stamp() };
    } catch (e) {
      return { ok: false, error: e instanceof SourceError ? e.message : "falhou", at: stamp() };
    }
  }

  function loaded(org: string, s: Stored, fresh = false): Promise<Loaded> {
    const hit = cache.get(org);
    if (!fresh && hit && hit.until > now()) return hit.value;
    const value = load(org, s);
    const entry = { until: now() + STORE_SOURCE.ttlMs, value };
    cache.set(org, entry);
    void value.then((r) => {
      if (!r.ok && cache.get(org) === entry) entry.until = now() + STORE_SOURCE.failTtlMs;
    });
    return value;
  }

  return {
    /** The form's read: the rows, or `{configured: true, rows: [], error}` when the source failed. */
    async forForm(org: string): Promise<FormView> {
      const s = read(org);
      if (!s?.enabled) return { configured: false };
      const r = await loaded(org, s);
      return r.ok
        ? { configured: true, rows: r.rows }
        : { configured: true, rows: [], error: r.error };
    },
    view(org: string): AdminView {
      const s = read(org);
      if (!s) return { configured: false, persisted: Boolean(d.dir) };
      const { credential, ...rest } = s;
      return {
        ...rest,
        configured: true,
        persisted: Boolean(d.dir),
        hasCredential: Boolean(credential),
      };
    },
    /**
     * Save, all or nothing. `credential`: a new one; absent keeps the stored one only while the address keeps its
     * origin, so a changed address never receives the credential that was given for another.
     */
    save(org: string, body: unknown): { status: number; error?: string } {
      const f = fileOf(org);
      if (!f)
        return {
          status: 409,
          error: "este hub não guarda nada em arquivo: nada daqui pode ser salvo",
        };
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const before = read(org);
      const c = configSchema.safeParse({
        enabled: b.enabled ?? before?.enabled ?? false,
        shape: b.shape,
        url: b.url,
        tool: b.tool || undefined,
        args: b.args ?? undefined,
        map: b.map ?? undefined,
      });
      if (!c.success) {
        const i = c.error.issues[0];
        return {
          status: 400,
          error: `${i?.path.join(".") || "corpo"}: ${i?.message ?? "inválido"}`,
        };
      }
      const why = refuseAddress(c.data.url, d.local);
      if (why) return { status: 400, error: why };
      let credential: string | undefined;
      if (typeof b.credential === "string" && b.credential.trim()) {
        const t = b.credential.trim();
        // Printable ASCII on one line: anything else makes `fetch` throw with the value in its message.
        if (!/^[\x21-\x7e]{8,8192}$/.test(t))
          return {
            status: 400,
            error: "credential: uma linha, sem espaços, ao menos 8 caracteres",
          };
        if (!d.box) return { status: 409, error: "este hub não guarda credenciais" };
        try {
          credential = d.box.seal(org, SEALED_ID, t, SEALED_KIND);
        } catch (e) {
          return { status: 409, error: (e as Error).message };
        }
      } else if (
        b.credential !== null &&
        before?.credential &&
        new URL(before.url).origin === new URL(c.data.url).origin
      ) {
        credential = before.credential;
      }
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      writeSettingsFile(f, {
        ...c.data,
        ...(credential ? { credential } : {}),
        updatedAt: new Date(now()).toISOString(),
      } as never);
      cache.delete(org);
      return { status: 200 };
    },
    remove(org: string): void {
      const f = fileOf(org);
      if (f) rmSync(f, { force: true });
      cache.delete(org);
    },
    /** "Testar": the saved source, read now and not from the cache, and kept for the form. */
    async test(org: string): Promise<{ status: number; body: Record<string, unknown> }> {
      const s = read(org);
      if (!s) return { status: 404, body: { error: "nenhuma lista configurada" } };
      const r = await loaded(org, s, true);
      return r.ok
        ? {
            status: 200,
            body: { found: r.rows.length, dropped: r.dropped, sample: r.rows.slice(0, 5) },
          }
        : { status: 200, body: { found: 0, error: r.error } };
    },
  };
}
export type StoreSources = ReturnType<typeof createStoreSources>;

/**
 * Upload images to VTEX and point CMS content at them, so a migration stops shipping entries that
 * reference the source site's CDN.
 *
 * The docs used to say this was impossible ("no API for the Media Gallery"). It is not — the
 * earlier probe only missed that there are TWO steps, and that they do not share an auth scheme:
 *
 * 1. `uploadFile` on `vtex.file-manager-graphql` stores the bytes and returns a permanent public
 *    `…vtexassets.com/assets/vtex.file-manager-graphql/images/<uuid>___<hash>.<ext>`.
 * 2. `createContent` on `vtex.admin-cms-graphql-rc` registers that URL as a gallery item. WITHOUT
 *    this the file is reachable but invisible in the Admin's media picker, because the picker
 *    lists `contents(filters: {builderId: "cms"})` from step 2's app, not the File Manager.
 *
 * Auth is the part that costs an afternoon. The Content Platform REST API in `client.ts` takes
 * `Authorization: Bearer` and rejects the cookie; the IO GraphQL gateway is the exact opposite.
 * Step 1 also accepts an appKey/appToken pair, step 2 accepts nothing but a USER token:
 *
 *     X-VTEX-API-AppKey + AppToken     → step 1 ok, step 2 401 "No admin or user token"
 *     Authorization: Bearer <token>    → 401 on both
 *     VtexIdclientAutCookie: <token>   → 401 on both (header form is not the cookie)
 *     Cookie: VtexIdclientAutCookie=…  → both ok
 *
 * So `authHeaders` sends the cookie and, when present, the appKey pair, and lets each app take
 * what it understands. A 401 here means the toolbelt token expired — run `vtex-cms login`.
 */

import { createHash } from "node:crypto";
import type { Config } from "./client.ts";

export interface FetchedBytes {
  buf: Buffer;
  contentType: string | null;
}

/** Injected so tests can swap the transport for a recorder. */
export type FetchBytes = (url: string) => Promise<FetchedBytes | null>;

export async function nodeFetchBytes(url: string): Promise<FetchedBytes | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    return {
      buf: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get("content-type"),
    };
  } catch {
    return null;
  }
}

// Same heuristic as parity's `migrate/vtex/content-assets.ts` — copied rather than imported so this
// package does not depend on parity. Keep the two in step if one learns a new CDN.
const IMG_EXT = /\.(jpe?g|png|webp|gif|svg|avif)(\?|#|$)/i;
const VTEX_ASSET = /vtexassets\.com|vteximg\.com\.br|\/arquivos\/(ids|assets)\//i;

/** An absolute image URL (http(s):// or protocol-relative). */
function isImageUrl(s: string): boolean {
  if (typeof s !== "string") return false;
  const v = s.trim();
  if (!/^(https?:)?\/\//i.test(v)) return false;
  return IMG_EXT.test(v) || VTEX_ASSET.test(v);
}

/** The IO GraphQL gateway. `workspace=master` because content is never pushed to a dev workspace. */
const GATEWAY = "_v/private/graphql/v1?workspace=master";
const FILE_MANAGER = "vtex.file-manager-graphql@0.x";
const ADMIN_CMS = "vtex.admin-cms-graphql-rc@1.x";

export interface MediaFile {
  bytes: Buffer;
  filename: string;
  mimetype: string;
}

/** Stores a file and returns its public URL. Injected so `rehostMedia` can be tested without a network. */
export type MediaPutter = (file: MediaFile) => Promise<string>;

/** Where an image URL sits inside an entry, as a dotted path, for readable scan output. */
export interface MediaRef {
  path: string;
  url: string;
}

function authHeaders(cfg: Config, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const key = env.VTEX_APP_KEY;
  const token = env.VTEX_APP_TOKEN;
  return {
    cookie: `VtexIdclientAutCookie=${cfg.token}`,
    ...(key && token ? { "X-VTEX-API-AppKey": key, "X-VTEX-API-AppToken": token } : {}),
  };
}

function gatewayUrl(cfg: Config): string {
  return `https://${cfg.account}.myvtex.com/${GATEWAY}`;
}

/** Unwraps the gateway's envelope. Errors arrive as HTTP 200 with an `errors` array. */
function unwrapGraphql<T>(body: { data?: T; errors?: { message?: string }[] }, what: string): T {
  const err = body.errors?.[0]?.message;
  if (err) {
    const hint = /token|unauthor|forbidden/i.test(err)
      ? " — run `vtex-cms login`, the toolbelt token expires daily"
      : "";
    throw new Error(`${what}: ${err}${hint}`);
  }
  if (!body.data) throw new Error(`${what}: empty response`);
  return body.data;
}

/** Step 1. Multipart per the GraphQL upload spec: `operations`, `map`, then the file under key `0`. */
export async function uploadToFileManager(cfg: Config, file: MediaFile): Promise<string> {
  const form = new FormData();
  form.append(
    "operations",
    JSON.stringify({
      query: `mutation($file: Upload!) { uploadFile(file: $file) @context(provider: "${FILE_MANAGER}") { fileUrl } }`,
      variables: { file: null },
    }),
  );
  form.append("map", JSON.stringify({ "0": ["variables.file"] }));
  form.append("0", new Blob([new Uint8Array(file.bytes)], { type: file.mimetype }), file.filename);

  const res = await fetch(gatewayUrl(cfg), {
    method: "POST",
    headers: authHeaders(cfg),
    body: form,
  });
  const text = await res.text().catch(() => "");
  if (!res.ok)
    throw new Error(`uploadFile ${file.filename}: HTTP ${res.status} ${text.slice(0, 300)}`);
  const data = unwrapGraphql<{ uploadFile?: { fileUrl?: string } }>(
    JSON.parse(text),
    `uploadFile ${file.filename}`,
  );
  const url = data.uploadFile?.fileUrl;
  if (!url) throw new Error(`uploadFile ${file.filename}: no fileUrl in response`);
  return url;
}

/**
 * Step 2. The shape is verbatim what the Admin's media gallery sends — a content with one variant,
 * one configuration data set named `Image`, holding the URL and its metadata.
 */
export async function registerInGallery(
  cfg: Config,
  item: { fileUrl: string; filename: string; mimetype: string; size: number; alt?: string },
): Promise<string> {
  const body = {
    query: `mutation($input: CreateContentInput!) {
      createContent(input: $input) @context(provider: "${ADMIN_CMS}") { content { id } }
    }`,
    variables: {
      input: {
        contentInput: { contentName: item.filename, contentTypeId: "image", builderId: "cms" },
        variantInput: [
          {
            variantConfigurationDataSet: [
              {
                configurationDataSetName: "Image",
                configurations: [
                  {
                    configurationDataName: "Image",
                    data: {
                      url: item.fileUrl,
                      name: item.filename,
                      mimetype: item.mimetype,
                      encoding: "",
                      extension: "",
                      alternativeText: item.alt ?? "",
                      size: item.size,
                    },
                  },
                ],
              },
            ],
            variantSections: [],
          },
        ],
      },
    },
  };

  const res = await fetch(gatewayUrl(cfg), {
    method: "POST",
    headers: { ...authHeaders(cfg), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok)
    throw new Error(`createContent ${item.filename}: HTTP ${res.status} ${text.slice(0, 300)}`);
  const data = unwrapGraphql<{ createContent?: { content?: { id?: string } } }>(
    JSON.parse(text),
    `createContent ${item.filename}`,
  );
  const id = data.createContent?.content?.id;
  if (!id) throw new Error(`createContent ${item.filename}: no content id in response`);
  return id;
}

/**
 * The gallery item with this exact name and byte size, if one is already there. Without this,
 * rehosting a second entry that shares an image with the first silently adds a duplicate — a
 * recipe listing and its 16 detail pages use the same photos, so one job would have put every
 * picture in the gallery 17 times.
 *
 * Name plus size, rather than a hash: the gallery stores both and stores no hash, and two
 * different images that share a filename AND a byte count is not a case worth a second round trip.
 */
async function galleryUrlFor(cfg: Config, filename: string, size: number): Promise<string | null> {
  // `filters` has to travel as a typed variable. Inlining the filter literal and passing only the
  // name as `$name: String!` answers `GraphQL validation failed` — which reads like a broken query
  // and is really the wrong variable shape.
  const body = {
    query: `query($filters: ContentsFiltersInput) {
      contents(first: 25, filters: $filters) @context(provider: "${ADMIN_CMS}") {
        edges { node { variants { edges { node { configurationDataSets { configurations { data } } } } } } }
      }
    }`,
    variables: { filters: { builderId: { value: "cms" }, name: { value: filename } } },
  };
  try {
    const res = await fetch(gatewayUrl(cfg), {
      method: "POST",
      headers: { ...authHeaders(cfg), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    const parsed = (await res.json()) as {
      data?: {
        contents?: {
          edges?: {
            node?: {
              variants?: {
                edges?: {
                  node?: {
                    configurationDataSets?: {
                      configurations?: { data?: { url?: string; name?: string; size?: number } }[];
                    }[];
                  };
                }[];
              };
            };
          }[];
        };
      };
    };
    for (const edge of parsed.data?.contents?.edges ?? []) {
      for (const variant of edge.node?.variants?.edges ?? []) {
        for (const set of variant.node?.configurationDataSets ?? []) {
          for (const conf of set.configurations ?? []) {
            const d = conf.data;
            if (d?.url && d.name === filename && d.size === size) return d.url;
          }
        }
      }
    }
    return null;
  } catch {
    // A failed lookup must not fail the upload — worst case is a duplicate gallery item.
    return null;
  }
}

/**
 * Both steps, skipping the upload when this account already has the file — checked against the
 * gallery, so it holds across runs, and against a per-process hash so a repeated image inside one
 * run costs nothing at all.
 */
export function putMedia(cfg: Config): MediaPutter {
  const seen = new Map<string, string>();
  return async (file) => {
    const digest = createHash("sha256").update(file.bytes).digest("hex");
    const hit = seen.get(digest);
    if (hit) return hit;
    const existing = await galleryUrlFor(cfg, file.filename, file.bytes.byteLength);
    if (existing) {
      seen.set(digest, existing);
      return existing;
    }
    // One retry. Rehosting a store is hundreds of uploads and the gateway drops one now and then —
    // 1 in 131 on the run this was written for, with an error that says nothing useful
    // ("Cannot read properties of undefined"). The same bytes and name succeeded immediately after.
    const fileUrl = await uploadToFileManager(cfg, file).catch(() =>
      uploadToFileManager(cfg, file),
    );
    await registerInGallery(cfg, {
      fileUrl,
      filename: file.filename,
      mimetype: file.mimetype,
      size: file.bytes.byteLength,
    });
    seen.set(digest, fileUrl);
    return fileUrl;
  };
}

/**
 * Every image URL in an entry, with its path. Authoring wraps leaves as locale switches
 * (see `authoring.ts`), so the walk has to descend into `defaultCase` and `cases` — a naive
 * `typeof v === "string"` walk finds them anyway, since it recurses through plain objects.
 */
export function collectMediaUrls(data: unknown): MediaRef[] {
  const out: MediaRef[] = [];
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      const url = node.trim();
      if (isImageUrl(url)) out.push({ path, url });
    } else if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(data, "");
  return out;
}

/**
 * The URLs that are not already served by the target account. Anything else — the source site's
 * CDN, an Azure blob with a signed URL, a partner's bucket — is a link that can rot without anyone
 * touching this store, which is exactly the failure this module exists to prevent.
 */
export function foreignMedia(refs: MediaRef[], account: string): MediaRef[] {
  const own = new RegExp(`^${account}\\.vtexassets\\.com$|^${account}\\.vteximg\\.com\\.br$`, "i");
  return refs.filter((r) => {
    try {
      return !own.test(new URL(r.url.startsWith("//") ? `https:${r.url}` : r.url).hostname);
    } catch {
      return false;
    }
  });
}

function filenameFor(url: string): string {
  try {
    const base = new URL(url, "https://x").pathname.split("/").filter(Boolean).pop() ?? "image";
    // Keep accents: this name is what shows in the Admin's picker, and "Albóndigas.jpg" turning
    // into "Alb_ndigas.jpg" makes the gallery unsearchable for the person who has to pick it.
    return (
      decodeURIComponent(base)
        .replace(/[/\\?%*:|"<>]/g, "_")
        .slice(-80) || "image"
    );
  } catch {
    return "image";
  }
}

export interface RehostEntry {
  url: string;
  paths: string[];
  /** The new URL, or null when the source could not be fetched — those keep the original value. */
  rehosted: string | null;
  reason?: string;
}

/**
 * Fetch every foreign image, put it on the target account, and return the entry data with the URLs
 * swapped. Unreachable sources are reported and left alone: half-rewritten content is worse than
 * content that still points at a dead URL and says so.
 */
export async function rehostMedia(
  data: unknown,
  opts: { fetchBytes: FetchBytes; put: MediaPutter; account: string },
): Promise<{ data: unknown; report: RehostEntry[] }> {
  const byUrl = new Map<string, string[]>();
  for (const ref of foreignMedia(collectMediaUrls(data), opts.account)) {
    byUrl.set(ref.url, [...(byUrl.get(ref.url) ?? []), ref.path]);
  }

  const report: RehostEntry[] = [];
  const swap = new Map<string, string>();
  for (const [url, paths] of byUrl) {
    const got = await opts.fetchBytes(url.startsWith("//") ? `https:${url}` : url);
    if (!got) {
      report.push({ url, paths, rehosted: null, reason: "source unreachable" });
      continue;
    }
    try {
      const rehosted = await opts.put({
        bytes: got.buf,
        filename: filenameFor(url),
        mimetype: got.contentType?.split(";")[0]?.trim() || "application/octet-stream",
      });
      swap.set(url, rehosted);
      report.push({ url, paths, rehosted });
    } catch (err) {
      report.push({
        url,
        paths,
        rehosted: null,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const replace = (node: unknown): unknown => {
    if (typeof node === "string") return swap.get(node.trim()) ?? node;
    if (Array.isArray(node)) return node.map(replace);
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, replace(v)]));
    }
    return node;
  };

  return { data: replace(data), report };
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { localeSwitch } from "../src/authoring.ts";
import { collectMediaUrls, foreignMedia, putMedia, rehostMedia } from "../src/media.ts";
import type { FetchBytes } from "../src/media.ts";

/** The dead Cuida recipe image that prompted this module: an Azure blob with an expired SAS. */
const AZURE =
  "https://elxa3nsprod0015.blob.core.windows.net/servicehub-cms-files-prod/12%20-%20Strogonoff.jpg?sv=2020-08-04&sig=x";
const OWN =
  "https://electroluxecfaststore.vtexassets.com/assets/vtex.file-manager-graphql/images/a___b.jpg";

/** An entry the way the Content Platform stores it: collections keyed by id, every leaf a switch. */
function entry(...urls: string[]) {
  return {
    sections: {
      $fnType: "collection",
      values: Object.fromEntries(
        urls.map((url, i) => [
          `${i}`,
          {
            id: i,
            $componentKey: "RecipeGrid",
            items: {
              $fnType: "collection",
              values: { "0": { id: 0, title: localeSwitch("R"), imageUrl: localeSwitch(url) } },
            },
          },
        ]),
      ),
    },
  };
}

const fetchOk: FetchBytes = async () => ({
  buf: Buffer.from("jpegbytes"),
  contentType: "image/jpeg",
});
const fetchDead: FetchBytes = async () => null;

describe("collectMediaUrls", () => {
  it("finds image leaves inside locale switches and keyed collections", () => {
    const refs = collectMediaUrls(entry(AZURE));
    expect(refs).toHaveLength(1);
    expect(refs[0]!.url).toBe(AZURE);
    expect(refs[0]!.path).toContain("imageUrl.defaultCase");
  });

  it("ignores non-image strings", () => {
    expect(collectMediaUrls({ href: localeSwitch("https://site.com/recetas") })).toEqual([]);
  });
});

describe("foreignMedia", () => {
  it("keeps what the target account does not serve and drops what it does", () => {
    const refs = collectMediaUrls(entry(AZURE, OWN));
    expect(foreignMedia(refs, "electroluxecfaststore").map((r) => r.url)).toEqual([AZURE]);
  });

  it("treats another VTEX account as foreign — that is the migration case", () => {
    const refs = collectMediaUrls(entry("https://electroluxec.vtexassets.com/assets/x/a___b.jpg"));
    expect(foreignMedia(refs, "electroluxecfaststore")).toHaveLength(1);
  });
});

describe("rehostMedia", () => {
  it("swaps every occurrence and uploads each distinct URL once", async () => {
    const uploaded: string[] = [];
    const { data, report } = await rehostMedia(entry(AZURE, AZURE), {
      fetchBytes: fetchOk,
      put: async (f) => {
        uploaded.push(f.filename);
        return OWN;
      },
      account: "electroluxecfaststore",
    });

    expect(uploaded).toEqual(["12 - Strogonoff.jpg"]); // decoded, and only once for two references
    expect(report[0]!.paths).toHaveLength(2);
    expect(collectMediaUrls(data).every((r) => r.url === OWN)).toBe(true);
  });

  it("keeps accents in the uploaded name — that name is what the Admin's picker shows", async () => {
    const uploaded: string[] = [];
    await rehostMedia(entry("https://cdn.old.com/files/7%20-%20Alb%C3%B3ndigas.jpg"), {
      fetchBytes: fetchOk,
      put: async (f) => {
        uploaded.push(f.filename);
        return OWN;
      },
      account: "electroluxecfaststore",
    });
    expect(uploaded).toEqual(["7 - Albóndigas.jpg"]);
  });

  it("leaves an unreachable source alone and says why", async () => {
    const { data, report } = await rehostMedia(entry(AZURE), {
      fetchBytes: fetchDead,
      put: async () => OWN,
      account: "electroluxecfaststore",
    });

    expect(report[0]).toMatchObject({ rehosted: null, reason: "source unreachable" });
    expect(collectMediaUrls(data)[0]!.url).toBe(AZURE); // untouched, not half-rewritten
  });

  it("does not re-upload what the account already serves", async () => {
    let calls = 0;
    await rehostMedia(entry(OWN), {
      fetchBytes: fetchOk,
      put: async () => {
        calls++;
        return OWN;
      },
      account: "electroluxecfaststore",
    });
    expect(calls).toBe(0);
  });
});

describe("putMedia — o gateway GraphQL", () => {
  const cfg = { account: "acme", store: "s", token: "tok" };
  const file = { bytes: Buffer.from("jpegbytes"), filename: "hero.jpg", mimetype: "image/jpeg" };
  const UPLOADED = "https://acme.vtexassets.com/assets/vtex.file-manager-graphql/images/x___1.jpg";

  /** Routes each POST by the GraphQL operation it carries and records the headers it was sent with. */
  function gateway(
    opts: { galleryHit?: string; uploadFailures?: number; uploadError?: string } = {},
  ) {
    const seen: { op: string; headers: Record<string, string> }[] = [];
    let failures = opts.uploadFailures ?? 0;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        if (init.body instanceof FormData) {
          seen.push({ op: "upload", headers });
          if (opts.uploadError) return json({ errors: [{ message: opts.uploadError }] });
          if (failures-- > 0) return new Response("boom", { status: 500 });
          return json({ data: { uploadFile: { fileUrl: UPLOADED } } });
        }
        const query = JSON.parse(String(init.body)).query as string;
        if (query.includes("contents(")) {
          seen.push({ op: "lookup", headers });
          const data = opts.galleryHit
            ? { url: opts.galleryHit, name: file.filename, size: file.bytes.byteLength }
            : null;
          const edges = data
            ? [
                {
                  node: {
                    variants: {
                      edges: [
                        { node: { configurationDataSets: [{ configurations: [{ data }] }] } },
                      ],
                    },
                  },
                },
              ]
            : [];
          return json({ data: { contents: { edges } } });
        }
        seen.push({ op: "register", headers });
        return json({ data: { createContent: { content: { id: "c1" } } } });
      }),
    );
    return seen;
  }

  afterEach(() => vi.unstubAllGlobals());

  it("procura, sobe e registra na galeria — sem o registro a imagem nao aparece no picker", async () => {
    const seen = gateway();
    expect(await putMedia(cfg)(file)).toBe(UPLOADED);
    expect(seen.map((s) => s.op)).toEqual(["lookup", "upload", "register"]);
  });

  it("autentica por cookie, nunca Bearer — o gateway responde 401 ao Bearer", async () => {
    const seen = gateway();
    await putMedia(cfg)(file);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s.headers.cookie).toBe("VtexIdclientAutCookie=tok");
      expect(s.headers).not.toHaveProperty("authorization");
    }
  });

  it("reaproveita o item que ja esta na galeria em vez de duplicar", async () => {
    const seen = gateway({ galleryHit: UPLOADED });
    expect(await putMedia(cfg)(file)).toBe(UPLOADED);
    expect(seen.map((s) => s.op)).toEqual(["lookup"]);
  });

  it("os mesmos bytes duas vezes no mesmo job sobem uma vez so", async () => {
    const seen = gateway();
    const put = putMedia(cfg);
    await put(file);
    await put({ ...file, filename: "hero-copy.jpg" });
    expect(seen.filter((s) => s.op === "upload")).toHaveLength(1);
  });

  it("tenta o upload de novo uma vez — o gateway derruba um de vez em quando", async () => {
    const seen = gateway({ uploadFailures: 1 });
    expect(await putMedia(cfg)(file)).toBe(UPLOADED);
    expect(seen.filter((s) => s.op === "upload")).toHaveLength(2);
  });

  it("erro de token vem em HTTP 200 e ganha a dica de login", async () => {
    gateway({ uploadError: "No admin or user token" });
    await expect(putMedia(cfg)(file)).rejects.toThrow(/vtex-cms login/);
  });
});

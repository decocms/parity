import { describe, expect, it } from "vitest";
import { localeSwitch } from "../../src/cms/authoring.ts";
import { collectMediaUrls, foreignMedia, rehostMedia } from "../../src/cms/media.ts";
import type { FetchBytes } from "../../src/migrate/assets.ts";

/** The dead Cuida recipe image that prompted this module: an Azure blob with an expired SAS. */
const AZURE =
  "https://elxa3nsprod0015.blob.core.windows.net/servicehub-cms-files-prod/12%20-%20Strogonoff.jpg?sv=2020-08-04&sig=x";
const OWN = "https://electroluxecfaststore.vtexassets.com/assets/vtex.file-manager-graphql/images/a___b.jpg";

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
        ])
      ),
    },
  };
}

const fetchOk: FetchBytes = async () => ({ buf: Buffer.from("jpegbytes"), contentType: "image/jpeg" });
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

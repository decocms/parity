import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { localeSwitch } from "../../src/authoring.ts";
import { mediaRehostCommand, mediaScanCommand } from "../../src/commands/media.ts";
import type { FetchBytes, MediaPutter } from "../../src/media.ts";
import { stdout, useTarget } from "./env.ts";

useTarget();

const OWN = "https://acme.vtexassets.com/assets/vtex.file-manager-graphql/images/a___1.jpg";
const FOREIGN = "https://cdn.other-store.com/banners/hero.jpg";

function entryWith(...urls: string[]): string {
  const values = Object.fromEntries(
    urls.map((url, i) => [
      String(i + 1),
      { id: i + 1, $position: i, $componentKey: "Hero", image: localeSwitch(url) },
    ]),
  );
  const file = join(mkdtempSync(join(tmpdir(), "vtex-cms-media-")), "entry.json");
  writeFileSync(
    file,
    JSON.stringify({ entryId: "e1", contentType: "home", data: { sections: { values } } }),
  );
  return file;
}

function headAnswers(status: number) {
  const fetch = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("media scan", () => {
  it("nada estrangeiro — nao faz HEAD nenhum", async () => {
    const fetch = headAnswers(200);
    expect(await mediaScanCommand({ file: entryWith(OWN) })).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(stdout()).toContain("all served by acme");
  });

  it("imagem estrangeira que ainda responde e risco latente, nao falha o exit", async () => {
    headAnswers(200);
    expect(await mediaScanCommand({ file: entryWith(OWN, FOREIGN), json: true })).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.total).toBe(2);
    expect(result.foreign).toHaveLength(1);
    expect(result.foreign[0]).toMatchObject({ url: FOREIGN, status: 200 });
  });

  it("imagem estrangeira quebrada falha o exit", async () => {
    headAnswers(403);
    expect(await mediaScanCommand({ file: entryWith(FOREIGN) })).toBe(1);
  });
});

describe("media rehost", () => {
  const fetchOk: FetchBytes = async () => ({ buf: Buffer.from("jpeg"), contentType: "image/jpeg" });

  it("dry run nao sobe nem reescreve nada", async () => {
    const file = entryWith(FOREIGN);
    const before = readFileSync(file, "utf8");
    const put = vi.fn<MediaPutter>();
    expect(await mediaRehostCommand({ file }, fetchOk, () => put)).toBe(0);
    expect(put).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("--yes sobe e reescreve o arquivo para a URL nova", async () => {
    const file = entryWith(FOREIGN);
    const put = vi.fn<MediaPutter>(async () => OWN);
    expect(await mediaRehostCommand({ file, yes: true }, fetchOk, () => put)).toBe(0);
    expect(put).toHaveBeenCalledTimes(1);
    const written = readFileSync(file, "utf8");
    expect(written).toContain(OWN);
    expect(written).not.toContain(FOREIGN);
  });

  it("download que falha mantem a URL original e falha o exit", async () => {
    const file = entryWith(FOREIGN);
    const put = vi.fn<MediaPutter>(async () => OWN);
    expect(
      await mediaRehostCommand(
        { file, yes: true },
        async () => null,
        () => put,
      ),
    ).toBe(1);
    expect(put).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toContain(FOREIGN);
  });
});

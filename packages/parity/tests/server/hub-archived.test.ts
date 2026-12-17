import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadHubConfig } from "../../src/server/hub-config.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir("hub-archived-");
let hub: Awaited<ReturnType<typeof startHub>> | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  tmp.cleanup();
});

const mk = (name: string) => {
  const d = join(tmp.path, name, ".parity");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "migration.json"), JSON.stringify({ phase: "fix", source: { prodUrl: `https://${name}.example.com/` } }));
  return d;
};

describe("archived migrations", () => {
  const sources = () => [
    { id: "live", name: "Live", dir: mk("live") },
    { id: "old", name: "Old", dir: mk("old"), archived: true },
    { id: "gone", name: "Gone", dir: join(tmp.path, "nowhere", ".parity"), archived: true },
  ];
  const ids = async (path: string) => ((await (await fetch(`${hub?.url}${path}`)).json()) as Array<{ id: string; archived?: boolean }>).map((c) => `${c.id}${c.archived ? "*" : ""}`);

  it("the config flag survives loading, and only `true` archives", () => {
    const f = join(tmp.path, "hub.json");
    writeFileSync(f, JSON.stringify([{ id: "a", dir: "/x", archived: true }, { id: "b", dir: "/y", archived: "yes" }, { id: "c", url: "https://h.example.com", archived: true }]));
    expect(loadHubConfig(f).map((s) => s.archived)).toEqual([true, undefined, true]);
  });

  it("is off the home list and counted, listed on request, and a missing directory does not stop the hub", async () => {
    hub = await startHub({ port: 0, uiDir: "", migrations: sources() });
    expect(await ids("/api/migrations")).toEqual(["live"]);
    expect(await (await fetch(`${hub.url}/api/migrations/archived`)).json()).toEqual({ count: 1 }); // `gone` was dropped, `old` kept
    expect((await ids("/api/migrations?archived=1")).sort()).toEqual(["live", "old*"]);
    expect((await fetch(`${hub.url}/m/old/api/hub`)).status).toBe(200); // hidden, not deleted
  });

  it("--include-archived lists them as ordinary migrations", async () => {
    hub = await startHub({ port: 0, uiDir: "", includeArchived: true, migrations: sources().slice(0, 2) });
    expect((await ids("/api/migrations")).sort()).toEqual(["live", "old"]);
  });
});

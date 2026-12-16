import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cockpitSources } from "../../src/commands/cockpit.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("cockpitSources", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => tmp.cleanup());

  const own = () => ({ id: "default", dir: join(tmp.path, "technos", ".parity") });

  it("alone, its own migration is the unscoped `default`, with writes", () => {
    const out = cockpitSources(own(), join(tmp.path, "missing.json"));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "default", writes: true });
  });

  it("lists hub.json beside its own, drops the duplicate of its own, and writes only to its own", () => {
    const config = join(tmp.path, "hub.json");
    writeFileSync(
      config,
      JSON.stringify([
        { id: "dup", dir: own().dir },
        { id: "store-b", dir: join(tmp.path, "b", ".parity") },
        { id: "remote", url: "https://hub.example.net" },
      ]),
    );
    const out = cockpitSources(own(), config);
    expect(out).toHaveLength(3);
    expect(out.map((s) => s.id)).toEqual(["technos", "store-b", "remote"]);
    expect(out.filter((s) => "writes" in s && s.writes).map((s) => s.id)).toEqual(["technos"]);
  });

  it("takes `<name>-local` when an entry already has its repo's name", () => {
    const config = join(tmp.path, "hub.json");
    writeFileSync(config, JSON.stringify([{ id: "technos", dir: join(tmp.path, "elsewhere") }]));
    expect(cockpitSources(own(), config).map((s) => s.id)).toEqual(["technos-local", "technos"]);
  });
});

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

  it("a malformed hub.json is ignored: its own migration still starts, alone, with writes", () => {
    const config = join(tmp.path, "hub.json");
    writeFileSync(config, "{ not json");
    const out = cockpitSources(own(), config);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "default", writes: true });
  });

  it("slugs its own id, so a repo dir with a space or an accent is still reachable at /m/<id>/", () => {
    const config = join(tmp.path, "hub.json");
    writeFileSync(config, JSON.stringify([{ id: "store-b", dir: join(tmp.path, "b", ".parity") }]));
    const mine = { id: "default", dir: join(tmp.path, "Minha Loja Ação", ".parity") };
    expect(cockpitSources(mine, config).map((s) => s.id)).toEqual(["minha-loja-a-o", "store-b"]);
  });

  it("a repeated id in hub.json keeps the first, so the cockpit still starts", () => {
    const config = join(tmp.path, "hub.json");
    writeFileSync(
      config,
      JSON.stringify([
        { id: "store-b", dir: join(tmp.path, "b", ".parity") },
        { id: "store-b", dir: join(tmp.path, "b2", ".parity") },
      ]),
    );
    const out = cockpitSources(own(), config);
    expect(out).toHaveLength(2);
    expect(out.map((s) => s.id)).toEqual(["technos", "store-b"]);
    expect(out[1]).toMatchObject({ dir: join(tmp.path, "b", ".parity") });
    expect(out[0]).toMatchObject({ writes: true });
  });

  it("its own id skips every taken one: `x` and `x-local` taken → `x-local-2`", () => {
    const config = join(tmp.path, "hub.json");
    writeFileSync(
      config,
      JSON.stringify([
        { id: "technos", dir: join(tmp.path, "e1") },
        { id: "technos-local", dir: join(tmp.path, "e2") },
      ]),
    );
    const out = cockpitSources(own(), config);
    expect(out).toHaveLength(3);
    expect(new Set(out.map((s) => s.id)).size).toBe(3);
    expect(out[0]?.id).toBe("technos-local-2");
  });
});

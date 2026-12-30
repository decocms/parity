import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orgCredential } from "../../src/commands/loop-page.ts";
import { createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const KEY = "sk-ant-api03-RECOGNIZABLE-OF-A";
let tmp: ReturnType<typeof makeTmpDir>;
let config: string;
const parity = (name: string) => join(tmp.path, name, ".parity");
beforeEach(async () => {
  tmp = makeTmpDir("loop-page-");
  vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "");
  for (const n of ["acme", "store-b", "alone"]) mkdirSync(parity(n), { recursive: true });
  config = join(tmp.path, "hub.json");
  const at = (id: string, orgId?: string) => ({ id, dir: parity(id), orgId });
  writeFileSync(config, JSON.stringify([at("acme", "org_a"), at("store-b", "org_b"), at("alone")]));
  // The hub's own store, where the hub keeps it.
  const store = createOrgAccounts({
    dir: join(tmp.path, "claude-accounts"),
    keyFile: join(tmp.path, "hub-credentials.key"),
  });
  expect(store.of("org_a").addAccount({ label: "main", token: KEY }).status).toBe(200);
});
afterEach(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

describe("whose Claude credential a page loop runs on", () => {
  it("the organization that owns the migration, from the hub's store", () => {
    expect(orgCredential(parity("acme"), config)?.()).toMatchObject({
      label: "main",
      env: { ANTHROPIC_API_KEY: KEY },
    });
  });
  it("an organization without a key gets an error, not another account", () => {
    expect(orgCredential(parity("store-b"), config)?.()).toEqual({ error: expect.any(String) });
  });
  it("with sign-in, a migration nobody owns gets an error too", () => {
    vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "org_a");
    expect(orgCredential(parity("alone"), config)?.()).toEqual({ error: expect.any(String) });
  });
  it("without sign-in nothing changes: the machine's pool or login", () => {
    expect(orgCredential(parity("alone"), config)).toBeUndefined();
    expect(orgCredential(parity("acme"), join(tmp.path, "absent.json"))).toBeUndefined();
  });
  it("a hub.json that cannot be read stops it: the owner is not known", () => {
    writeFileSync(config, "{");
    expect(() => orgCredential(parity("acme"), config)).toThrow(/cannot read/);
  });
});

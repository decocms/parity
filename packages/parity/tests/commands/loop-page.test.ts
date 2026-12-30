import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orgAccess } from "../../src/commands/loop-page.ts";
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

describe("whose credentials a page loop runs on", () => {
  it("the organization that owns the migration, from the hub's store", () => {
    expect(orgAccess(parity("acme"), config)?.credential()).toMatchObject({
      label: "main",
      env: { ANTHROPIC_API_KEY: KEY },
    });
  });
  it("an organization without a key gets an error, not another account", () => {
    expect(orgAccess(parity("store-b"), config)?.credential()).toEqual({
      error: expect.any(String),
    });
  });
  it("the tools are the same organization's, and what is missing is said before the page is claimed", () => {
    const token = "github_pat_RECOGNIZABLE_OF_A";
    expect(orgAccess(parity("acme"), config)?.missing()).toMatch(/GitHub/);
    const store = createOrgAccounts({
      dir: join(tmp.path, "claude-accounts"),
      keyFile: join(tmp.path, "hub-credentials.key"),
    });
    expect(store.of("org_a", "github").addAccount({ label: "gh", token }).status).toBe(200);
    expect(orgAccess(parity("acme"), config)?.missing()).toBeUndefined();
    expect(orgAccess(parity("acme"), config)?.tools("fixer")).toMatchObject({
      env: { GH_TOKEN: token },
    });
    // The loop's own `git` and `gh` (fetch, push, PR lookups): the same organization's token.
    expect(orgAccess(parity("acme"), config)?.git()).toEqual({ token });
    const other = orgAccess(parity("store-b"), config);
    expect(other?.missing()).toMatch(/Claude.*GitHub/);
    expect(JSON.stringify(other?.tools("fixer"))).not.toContain(token);
    expect(other?.git()).toEqual({ error: expect.stringContaining("GitHub") });
  });
  it("with sign-in, a migration nobody owns gets an error too", () => {
    vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "org_a");
    expect(orgAccess(parity("alone"), config)?.credential()).toEqual({ error: expect.any(String) });
    expect(orgAccess(parity("alone"), config)?.git()).toEqual({ error: expect.any(String) });
  });
  it("without sign-in nothing changes: the machine's pool or login", () => {
    expect(orgAccess(parity("alone"), config)).toBeUndefined();
    expect(orgAccess(parity("acme"), join(tmp.path, "absent.json"))).toBeUndefined();
  });
  it("a hub.json that cannot be read stops it: the owner is not known", () => {
    writeFileSync(config, "{");
    expect(() => orgAccess(parity("acme"), config)).toThrow(/cannot read/);
  });
});

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orgInUse } from "../../../cockpit/src/lib/accounts.ts";
import type { AccountsView } from "../../../cockpit/src/lib/hub.ts";
import { createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ORG = "org_example";
const REFUSED = "sk-ant-api03-FAKE-REFUSED-0001";
const KEY = (n: number) => `sk-ant-api03-FAKE-KEY-000${n}`;
const SUB = "sk-ant-oat01-FAKE-SUBSCRIPTION-0001";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("org-in-use-");
});
afterEach(() => tmp.cleanup());

/** The organization's store as the hub builds it; `subscription`: whether this org may use one (`--subscription-org`). */
const store = (subscription: boolean) =>
  createOrgAccounts({
    dir: join(tmp.path, "accounts"),
    keyFile: join(tmp.path, "credentials.key"),
    subscriptionOrg: subscription ? ORG : undefined,
    // Anthropic, faked: the one key it refuses answers 401 to the free check.
    probeFetch: (async (_url: string, init: RequestInit) =>
      new Response("{}", {
        status: (init.headers as Record<string, string>)["x-api-key"] === REFUSED ? 401 : 200,
      })) as typeof fetch,
  });
/** What the screen reads: the route's body, with `subscription` as the route adds it. */
const viewOf = (subscription: boolean) =>
  ({
    ...(store(subscription).of(ORG).view().body as unknown as AccountsView),
    ...(subscription ? { subscription: true } : {}),
  }) as AccountsView;
/** The label the server would hand a migration now, or null when it would refuse. */
const served = (subscription: boolean) => {
  const c = store(subscription).credentialFor(ORG);
  return "label" in c ? c.label : null;
};

describe("which credential the screen says an organization's migrations spend", () => {
  it("is the one the server hands out: the first in name order it was not refused, one nobody checked included", async () => {
    const s = store(false).of(ORG);
    for (const [label, token] of [
      ["c-spare", KEY(3)],
      ["a-refused", REFUSED],
      ["b-main", KEY(2)],
    ] as const)
      expect(s.addAccount({ label, token }).status).toBe(200);
    expect((await s.probe("a-refused")).status).toBe(200);
    const view = viewOf(false);
    expect(view.accounts.map((a) => a.label)).toEqual(["a-refused", "b-main", "c-spare"]); // floor: three were read
    const use = orgInUse(view);
    expect(use.current).toBe(served(false));
    expect(use).toEqual({
      current: "b-main",
      next: "c-spare",
      skipped: [{ label: "a-refused", why: "refused" }],
    });
  });

  it("a subscription serves only the organization allowed one, as the server decides at each use", () => {
    expect(store(true).of(ORG).addAccount({ label: "mine", token: SUB }).status).toBe(200);
    expect(orgInUse(viewOf(true)).current).toBe("mine");
    expect(served(true)).toBe("mine");
    // The same saved subscription, on a hub started without the flag: neither hands it out.
    expect(served(false)).toBeNull();
    expect(orgInUse(viewOf(false))).toEqual({
      current: null,
      next: null,
      skipped: [{ label: "mine", why: "subscription" }],
    });
  });

  it("none at all is none, never a pass", () => {
    expect(viewOf(false).accounts).toEqual([]);
    expect([orgInUse(viewOf(false)).current, served(false)]).toEqual([null, null]);
  });
});

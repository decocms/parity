import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orgInUse } from "../../../cockpit/src/lib/accounts.ts";
import type { AccountsView } from "../../../cockpit/src/lib/hub.ts";
import { createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ORG = "org_example";
const SUB = (n: string) => `sk-ant-oat01-FAKE-SUBSCRIPTION-${n}`;
const NIGHT = { days: [0, 1, 2, 3, 4, 5, 6], from: "00:00", to: "06:00", tz: "America/Sao_Paulo" };
const HOUR = 3_600_000;

let tmp: ReturnType<typeof makeTmpDir>;
/** 14:00 in São Paulo. */
let t = Date.parse("2026-06-10T17:00:00Z");
/** What Anthropic says each account has used (0-1) of its five hours and of its week, and when each resets. */
let used: Record<string, [number, number]>;
beforeEach(() => {
  tmp = makeTmpDir("org-rotation-");
  t = Date.parse("2026-06-10T17:00:00Z");
  used = {};
});
afterEach(() => tmp.cleanup());

const orgs = (subscriptionOrg: string | undefined = ORG) =>
  createOrgAccounts({
    dir: join(tmp.path, "accounts"),
    keyFile: join(tmp.path, "credentials.key"),
    subscriptionOrg,
    now: () => t,
    probeFetch: (async (_url: string, init: RequestInit) => {
      const token = String((init.headers as Record<string, string>).authorization).slice(7);
      const [h5, d7] = used[token] ?? [0, 0];
      const head = (w: string, pct: number, resetMs: number) => ({
        [`anthropic-ratelimit-unified-${w}-utilization`]: String(pct),
        [`anthropic-ratelimit-unified-${w}-reset`]: String(Math.floor(resetMs / 1000)),
      });
      return new Response("{}", { headers: { ...head("5h", h5, t + 2 * HOUR), ...head("7d", d7, t + 72 * HOUR) } });
    }) as typeof fetch,
  });
const add = (...labels: string[]) => {
  for (const l of labels) expect(orgs().of(ORG).addAccount({ label: l, token: SUB(l) }).status).toBe(200);
};
const rule = (label: string, body: object) => orgs().of(ORG).patchAccount(label, body);
const got = (request?: { role?: string; model?: string }) => orgs().credentialFor(ORG, request);
const label = () => {
  const c = got();
  return "label" in c ? c.label : null;
};
/** The screen must name the account the server hands out, whatever the rules say. */
const screen = () => orgInUse({ ...(orgs().of(ORG).view().body as unknown as AccountsView), subscription: true }, t);

describe("which of an organization's accounts works now", () => {
  it("one kept for the night is not used by day, and goes first while its hours last", () => {
    add("acme", "mine");
    expect(rule("mine", { window: NIGHT }).status).toBe(200);
    expect([label(), screen().current]).toEqual(["acme", "acme"]);
    expect(screen().skipped).toEqual([{ label: "mine", why: "outside-window" }]);
    t += 12 * HOUR; // 02:00
    expect([label(), screen().current, screen().next]).toEqual(["mine", "mine", "acme"]);
  });

  it("stops at its share of the five hours as Anthropic reads it, whoever used them, and is back at the reset", async () => {
    add("acme", "mine");
    used[SUB("acme")] = [0.39, 0.1];
    rule("acme", { cap5h: 40 });
    await orgs().of(ORG).probe("acme");
    expect(label()).toBe("acme"); // 39 of 40: not yet
    used[SUB("acme")] = [0.4, 0.1];
    t += 3 * 60_000;
    await orgs().of(ORG).probe("acme");
    expect([label(), screen().current]).toEqual(["mine", "mine"]);
    expect(screen().skipped).toEqual([{ label: "acme", why: "cap-5h" }]);
    t += 3 * HOUR; // past the reset the old reading is another window's
    expect(label()).toBe("acme");
  });

  it("asks Anthropic for a reading when a share is set, without waiting for somebody to press a button", async () => {
    add("acme", "mine");
    used[SUB("acme")] = [0, 0.8];
    rule("acme", { capWeek: 70 });
    await expect.poll(label).toBe("mine");
  });

  it("keeps what 1% of each account's week was worth, from what its agents cost", async () => {
    add("acme");
    const read = async (d7: number) => {
      used[SUB("acme")] = [0, d7];
      t += 3 * 60_000;
      await orgs().of(ORG).probe("acme");
    };
    const weeks = () => (orgs().of(ORG).view().body as unknown as AccountsView).accounts[0]?.weeks;
    expect(weeks()).toEqual([]);
    await read(0.1);
    const c = got();
    if (!("env" in c)) throw new Error("no account");
    c.spent?.(12);
    await read(0.14);
    expect(weeks()).toHaveLength(1);
    expect(weeks()?.[0]).toMatchObject({ from: 0.1, to: 0.14, usd: 12, waiting: 0 });
    expect(rule("acme", { brlMonth: -1 }).status).toBe(400);
    expect(rule("acme", { brlMonth: 90 }).status).toBe(200);
    expect((orgs().of(ORG).view().body as unknown as AccountsView).accounts[0]?.brlMonth).toBe(90);
    expect(orgs().of(ORG).removeAccount("acme").status).toBe(200);
    add("acme"); // the same name may be another account
    expect(weeks()).toEqual([]);
  });

  it("stops a margin before the real limit, of the week and of the five hours, and waits for the first back", async () => {
    add("acme", "mine");
    const store = orgs().of(ORG);
    const read = async (a: [number, number], b: [number, number]) => {
      used = { [SUB("acme")]: a, [SUB("mine")]: b };
      t += 3 * 60_000;
      for (const l of ["acme", "mine"]) expect((await orgs().of(ORG).probe(l)).status).toBe(200);
    };
    await read([0.95, 0.95], [0, 0]);
    // Off by default, as the plugin's.
    expect([store.view().body.marginPct, label()]).toEqual([0, "acme"]);
    expect(store.patchPool({ marginPct: 10 }).status).toBe(200);
    await read([0.89, 0.89], [0, 0]);
    expect(label()).toBe("acme");
    await read([0.1, 0.9], [0, 0]);
    expect([label(), screen().current]).toEqual(["mine", "mine"]);
    expect(screen().skipped).toEqual([{ label: "acme", why: "margin-week" }]);
    // Both inside it: the run is told when the first is back, and then that one works.
    await read([0.1, 0.9], [0.9, 0.1]);
    const back = t + 2 * HOUR;
    expect(got()).toEqual({
      error: expect.stringContaining("margem de segurança"),
      earliestAt: new Date(back).toISOString(),
    });
    expect(orgs().forLoop(ORG).missing() ?? "").not.toContain("nenhuma conta do Claude");
    t = back;
    expect(label()).toBe("mine");
  });

  it("the stricter of an account's own share and the margin applies", async () => {
    add("acme", "mine");
    orgs().of(ORG).patchPool({ marginPct: 20 });
    const why = async (cap5h: number, h5: number) => {
      used[SUB("acme")] = [h5, 0];
      rule("acme", { cap5h });
      t += 3 * 60_000;
      await orgs().of(ORG).probe("acme");
      return screen().skipped[0]?.why;
    };
    expect(await why(50, 0.5)).toBe("cap-5h");
    expect(await why(90, 0.79)).toBeUndefined();
    expect(await why(90, 0.8)).toBe("margin-5h");
  });

  it("invents no reading: an account nobody read is used, and an API key has no window to stop before", async () => {
    add("acme");
    orgs().of(ORG).patchPool({ marginPct: 99 });
    expect(label()).toBe("acme");
    const store = orgs("org_other").of("org_keys");
    expect(store.addAccount({ label: "key", token: "sk-ant-api03-FAKE-KEY-0001" }).status).toBe(200);
    expect(store.patchPool({ marginPct: 99 }).status).toBe(200);
    expect((await store.probe("key")).status).toBe(200);
    expect(orgs("org_other").credentialFor("org_keys")).toMatchObject({ label: "key" });
    // Inside the margin it is not used at all, so 100 would be no account, ever.
    for (const marginPct of [100, -1, "5", undefined])
      expect(store.patchPool({ marginPct }).status).toBe(400);
  });

  it("an account that met its limit rests until the reset said, and the next takes over", () => {
    add("acme", "mine");
    const c = got();
    if (!("env" in c)) throw new Error(c.error);
    c.limited?.(new Date(t + HOUR).toISOString());
    expect([label(), screen().current]).toEqual(["mine", "mine"]);
    t += HOUR + 1;
    expect(label()).toBe("acme");
  });

  it("with none able to work it says when the first is back, and that is not a missing account", () => {
    add("mine");
    rule("mine", { window: NIGHT });
    expect(got()).toEqual({ error: expect.stringContaining("fora do horário"), earliestAt: "2026-06-11T03:00:00.000Z" });
    expect(screen().current).toBeNull();
    expect(orgs().forLoop(ORG).missing() ?? "").not.toContain("nenhuma conta do Claude");
    // Paused by a person: no time brings it back.
    rule("mine", { window: null, parked: true });
    expect(got()).not.toHaveProperty("earliestAt");
    expect(orgs().forLoop(ORG).missing()).toContain("pausada");
  });

  it("one kept for an agent serves only it; asking whether there is one at all still finds it", () => {
    add("mine");
    rule("mine", { roles: ["porter"] });
    expect(got({ role: "porter" })).toMatchObject({ label: "mine" });
    expect(got({ role: "fixer" })).toMatchObject({ error: expect.stringContaining("outros agentes") });
    expect(got()).toMatchObject({ label: "mine" });
  });

  it("refuses a share of a window an API key does not have, and a subscription where none may be used", () => {
    const store = orgs("org_other").of(ORG);
    expect(store.addAccount({ label: "key", token: "sk-ant-api03-FAKE-KEY-0001" }).status).toBe(200);
    expect(store.patchAccount("key", { cap5h: 40 }).status).toBe(400);
    expect(store.patchAccount("key", { token: SUB("x") }).status).toBe(403);
    // A key's own rate limit has no reset: it is not taken out for it.
    const c = orgs("org_other").credentialFor(ORG);
    if (!("env" in c)) throw new Error(c.error);
    c.limited?.();
    expect(orgs("org_other").credentialFor(ORG)).toMatchObject({ label: "key" });
  });
});

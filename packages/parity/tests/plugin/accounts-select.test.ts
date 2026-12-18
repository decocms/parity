import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const acc = await import(resolve(root, "hooks", "lib", "accounts.mjs"));
const pool = await import(resolve(root, "hooks", "lib", "token-pool.mjs"));

const H = 3_600_000;
// Wed 2026-03-04 12:00 UTC
const NOW = Date.UTC(2026, 2, 4, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const noLimits = { limited: {}, switches: [], trips: {} };
const meta = (accounts: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  acc.normalizeMeta({ accounts, ...extra });
const A = ["acct-a", "acct-b", "acct-c"];

describe("selectAccount without metadata is token-pool's decide", () => {
  const cases = [
    { limits: noLimits, current: "acct-a" },
    { limits: { ...noLimits, limited: { "acct-a": iso(NOW + H) } }, current: "acct-a" },
    { limits: { ...noLimits, limited: { "acct-b": iso(NOW + H) } }, current: "acct-a" },
    { limits: { ...noLimits, limited: { "acct-a": iso(NOW + H), "acct-b": iso(NOW + 2 * H), "acct-c": iso(NOW + 3 * H) } }, current: "acct-b" },
    { limits: { ...noLimits, limited: { "acct-a": iso(NOW - H) } }, current: "acct-a" },
    { limits: { ...noLimits, switches: [iso(NOW - 1000), iso(NOW - 2000), iso(NOW - 3000)] }, current: "acct-a" },
    { limits: noLimits, current: "gone" },
    { limits: noLimits, current: undefined },
  ];
  it("agrees on every case (floor: there are cases)", () => {
    expect(cases.length).toBeGreaterThan(5);
    for (const c of cases) {
      const d = pool.decide({ labels: A, ...c, now: NOW });
      const s = acc.selectAccount({ labels: A, ...c, now: NOW });
      expect({ to: s.to, switched: s.switched, wait: s.wait }).toEqual({ to: d.to, switched: d.switched, wait: d.wait });
    }
  });
});

describe("eligibility", () => {
  it("rotation: keeps the current account while eligible, moves on in name order when it is limited", () => {
    expect(acc.selectAccount({ labels: A, limits: noLimits, current: "acct-b", now: NOW, keepCurrent: true })).toEqual({ to: "acct-b", switched: false });
    const limited = { ...noLimits, limited: { "acct-b": iso(NOW + H) } };
    expect(acc.selectAccount({ labels: A, limits: limited, current: "acct-b", now: NOW, keepCurrent: true })).toEqual({ to: "acct-c", switched: true });
    const two = { ...noLimits, limited: { "acct-b": iso(NOW + H), "acct-c": iso(NOW + H) } };
    expect(acc.selectAccount({ labels: A, limits: two, current: "acct-b", now: NOW, keepCurrent: true })).toEqual({ to: "acct-a", switched: true });
  });

  it("a parked account is never chosen, even if it is the current one", () => {
    const m = meta({ "acct-a": { parked: true } });
    expect(acc.selectAccount({ labels: A, limits: noLimits, current: "acct-a", now: NOW, meta: m, keepCurrent: true })).toEqual({ to: "acct-b", switched: true });
  });

  it("a limit that has passed no longer blocks, one in the future does", () => {
    const m = meta({});
    expect(acc.whyNot({ label: "acct-a", meta: m, limits: { ...noLimits, limited: { "acct-a": iso(NOW - 1) } }, now: NOW })).toBeNull();
    expect(acc.whyNot({ label: "acct-a", meta: m, limits: { ...noLimits, limited: { "acct-a": iso(NOW + 1) } }, now: NOW })).toBe("limited");
  });

  it("role and model filters: restricted accounts only take what they list; an unknown role is 'other'", () => {
    const m = meta({ "acct-a": { roles: ["orchestrator"] }, "acct-b": { models: ["haiku"] }, "acct-c": { roles: ["other"] } });
    const pick = (request: Record<string, string>) =>
      acc.selectAccount({ labels: A, limits: noLimits, current: "acct-a", now: NOW, meta: m, request, keepCurrent: true }).to;
    expect(pick({ role: "orchestrator", model: "claude-opus-4" })).toBe("acct-a");
    expect(pick({ role: "reviewer", model: "claude-haiku-4" })).toBe("acct-b");
    expect(pick({ model: "sonnet" })).toBe("acct-c"); // no role = other
    expect(acc.tierOf("claude-haiku-4-5-20251001")).toBe("haiku");
    // a model-restricted account is not used when the model is unknown
    expect(acc.whyNot({ label: "acct-b", meta: m, limits: noLimits, now: NOW, request: { role: "x" } })).toBe("model");
  });

  it("everyone limited: no account is picked and the answer names when the first one is back", () => {
    const limits = { ...noLimits, limited: { "acct-a": iso(NOW + 3 * H), "acct-b": iso(NOW + 2 * H), "acct-c": iso(NOW + 4 * H) } };
    const s = acc.selectAccount({ labels: A, limits, current: "acct-a", now: NOW, meta: meta({}), keepCurrent: true });
    expect(s.to).toBeUndefined();
    expect(s.wait).toBe(NOW + 2 * H);
    expect(s.earliestAt).toBe(iso(NOW + 2 * H));
    expect(s.reasons).toEqual({ "acct-a": "limited", "acct-b": "limited", "acct-c": "limited" });
  });

  it("nothing will ever be eligible (all parked, or no account for the role): none, not a wait", () => {
    const parked = meta({ "acct-a": { parked: true }, "acct-b": { parked: true }, "acct-c": { parked: true } });
    expect(acc.selectAccount({ labels: A, limits: noLimits, current: "acct-a", now: NOW, meta: parked })).toMatchObject({ none: true });
    const roles = meta({ "acct-a": { roles: ["x"] }, "acct-b": { roles: ["x"] }, "acct-c": { roles: ["x"] } });
    expect(acc.selectAccount({ labels: A, limits: noLimits, current: "acct-a", now: NOW, meta: roles, request: { role: "y" } })).toMatchObject({ none: true });
  });

  it("a limited account is not 'back' before its window opens", () => {
    const w = { days: [3], from: "20:00", to: "23:00", tz: "UTC" };
    const m = meta({ "acct-a": { window: w, parked: false }, "acct-b": { parked: true }, "acct-c": { parked: true } });
    const limits = { ...noLimits, limited: { "acct-a": iso(NOW + H) } };
    const s = acc.selectAccount({ labels: A, limits, current: "acct-a", now: NOW, meta: m });
    expect(s.wait).toBe(Date.UTC(2026, 2, 4, 20, 0, 0));
  });

  it("the margin moves off an account near its estimated allowance, but uses it when nothing else is eligible", () => {
    const m = meta({ "acct-a": { type: "pro" }, "acct-b": { type: "pro" } }, { marginPct: 20 });
    // 85% of the 5h allowance used on acct-a: inside the 20% margin
    const rows = { "acct-a": [{ ts: NOW - H, tokens: 850_000 }] };
    const s = acc.selectAccount({ labels: ["acct-a", "acct-b"], limits: noLimits, current: "acct-a", now: NOW, meta: m, usageRows: rows, keepCurrent: true });
    expect(s).toEqual({ to: "acct-b", switched: true });
    const only = acc.selectAccount({ labels: ["acct-a", "acct-b"], limits: { ...noLimits, limited: { "acct-b": iso(NOW + H) } }, current: "acct-a", now: NOW, meta: m, usageRows: rows, keepCurrent: true });
    expect(only).toEqual({ to: "acct-a", switched: false });
    // margin 0 (the default) never moves anyone off
    const off = acc.selectAccount({ labels: ["acct-a", "acct-b"], limits: noLimits, current: "acct-a", now: NOW, meta: meta({ "acct-a": { type: "pro" } }), usageRows: rows, keepCurrent: true });
    expect(off.to).toBe("acct-a");
  });
});

describe("time windows", () => {
  const day = { days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00", tz: "UTC" };
  it("[from, to) on the listed days", () => {
    const at = (h: number, mi = 0, d = 4) => Date.UTC(2026, 2, d, h, mi); // Wed 4 March
    expect(acc.inWindow(day, at(9, 0))).toBe(true);
    expect(acc.inWindow(day, at(8, 59))).toBe(false);
    expect(acc.inWindow(day, at(17, 59))).toBe(true);
    expect(acc.inWindow(day, at(18, 0))).toBe(false);
    expect(acc.inWindow(day, at(12, 0, 7))).toBe(false); // Saturday
    expect(acc.inWindow(undefined, at(3))).toBe(true);
  });

  it("an overnight window belongs to the day it starts", () => {
    const night = { days: [1], from: "22:00", to: "06:00", tz: "UTC" }; // Monday nights
    const mon = (h: number, mi = 0) => Date.UTC(2026, 2, 2, h, mi);
    const tue = (h: number, mi = 0) => Date.UTC(2026, 2, 3, h, mi);
    expect(acc.inWindow(night, mon(21, 59))).toBe(false);
    expect(acc.inWindow(night, mon(22, 0))).toBe(true);
    expect(acc.inWindow(night, tue(5, 59))).toBe(true);
    expect(acc.inWindow(night, tue(6, 0))).toBe(false);
    expect(acc.inWindow(night, tue(23, 0))).toBe(false); // Tuesday is not listed
  });

  it("the timezone decides the day and the hour", () => {
    const sp = { days: [3], from: "09:00", to: "10:00", tz: "America/Sao_Paulo" }; // UTC-3, no DST in 2026
    expect(acc.inWindow(sp, Date.UTC(2026, 2, 4, 12, 0))).toBe(true); // 09:00 Wed in Sao Paulo
    expect(acc.inWindow(sp, Date.UTC(2026, 2, 4, 9, 0))).toBe(false); // 06:00 there
    const tokyo = { days: [4], from: "00:00", to: "03:00", tz: "Asia/Tokyo" };
    expect(acc.inWindow(tokyo, Date.UTC(2026, 2, 4, 16, 0))).toBe(true); // Thu 01:00 in Tokyo, still Wed in UTC
  });

  it("nextOpen finds the next opening, and a bad window is dropped at read time instead of locking the pool", () => {
    expect(acc.nextOpen(day, Date.UTC(2026, 2, 4, 19, 0))).toBe(Date.UTC(2026, 2, 5, 9, 0));
    expect(acc.normalizeWindow({ days: [1], from: "09:00", to: "09:00", tz: "UTC" })).toBeNull();
    expect(acc.normalizeWindow({ days: [1], from: "09:00", to: "10:00", tz: "Mars/Olympus" })).toBeNull();
    expect(acc.normalizeWindow({ days: [], from: "09:00", to: "10:00", tz: "UTC" })).toBeNull();
    expect(acc.normalizeMeta({ accounts: { "acct-a": { type: "bogus", window: { days: [9] } } } }).accounts["acct-a"]).toEqual({ type: "other", parked: false, roles: [], models: [] });
  });
});

describe("the estimate", () => {
  const m = acc.normalizeMeta({});
  it("is labelled an estimate and is relative to the plan's allowance", () => {
    const rows = [{ ts: NOW - H / 2, tokens: 100_000 }, { ts: NOW - 4 * H, tokens: 300_000 }, { ts: NOW - 2 * 24 * H, tokens: 1_000_000 }];
    const e = acc.estimate({ type: "pro", meta: m, rows, now: NOW });
    expect(e.estimated).toBe(true);
    expect(e.used5h).toBe(400_000);
    expect(e.usedWeek).toBe(1_400_000);
    expect(e.pct5h).toBeCloseTo(0.4);
    // 600k left in the 5h window at 100k in the last hour: 6 hours
    expect(e.etaMs).toBe(6 * H);
    expect(e.basis).toBe("recent-rate");
    const big = acc.estimate({ type: "max5x", meta: m, rows, now: NOW });
    expect(big.pct5h).toBeCloseTo(0.08);
  });
  it("says why there is no number rather than inventing one", () => {
    expect(acc.estimate({ type: "api", meta: m, rows: [{ ts: NOW - 1, tokens: 5 }], now: NOW }).basis).toBe("no-allowance");
    expect(acc.estimate({ type: "pro", meta: m, rows: [], now: NOW })).toMatchObject({ etaMs: null, basis: "no-recent-use" });
    expect(acc.estimate({ type: "pro", meta: m, rows: [], limitedUntil: NOW + H, now: NOW })).toMatchObject({ etaMs: 0, basis: "limited" });
    expect(acc.estimate({ type: "pro", meta: m, rows: [{ ts: NOW - 1000, tokens: 2_000_000 }], now: NOW })).toMatchObject({ etaMs: 0, basis: "over-allowance" });
  });
  it("the allowances are editable in the metadata", () => {
    const edited = acc.normalizeMeta({ allowances: { pro: { fiveHour: 2_000_000, week: 20_000_000 }, team: null } });
    expect(acc.allowanceFor(edited, "pro")).toEqual({ fiveHour: 2_000_000, week: 20_000_000 });
    expect(acc.allowanceFor(edited, "team")).toBeNull();
    expect(acc.allowanceFor(edited, "max5x")).toEqual(acc.DEFAULT_ALLOWANCES.max5x);
  });
  it("usage lines are grouped by account; lines without one are counted apart", () => {
    const u = acc.usageByAccount([{ ts: iso(NOW - 1000), account: "acct-a", input: 10, output: 5 }, { ts: iso(NOW - 1000), input: 7 }, { ts: iso(NOW + H), account: "acct-a", input: 99 }], NOW);
    expect(u.by["acct-a"]).toEqual([{ ts: NOW - 1000, tokens: 15 }]);
    expect(u.unattributed).toBe(7);
  });
});

describe("per-account caps on the estimated 5h and weekly allowance", () => {
  const pro = acc.allowanceFor(meta({}), "pro");
  // 60% of the 5h allowance spent an hour ago; a negligible share of the week.
  const rows = { "acct-a": [{ ts: NOW - H, tokens: Math.round(pro.fiveHour * 0.6) }] };
  const pick = (a: Record<string, unknown>, labels = ["acct-a", "acct-b"]) =>
    acc.selectAccount({ labels, limits: noLimits, current: "acct-a", now: NOW, meta: meta({ "acct-a": { type: "pro", ...a } }), usageRows: rows, keepCurrent: true });

  it("100% (the default) changes nothing; a cap under the spent share takes the account out", () => {
    expect(pick({})).toEqual({ to: "acct-a", switched: false });
    expect(pick({ cap5h: 100 })).toEqual({ to: "acct-a", switched: false });
    expect(pick({ cap5h: 70 })).toEqual({ to: "acct-a", switched: false });
    expect(pick({ cap5h: 50 })).toEqual({ to: "acct-b", switched: true });
  });

  it("the weekly cap is judged on its own window", () => {
    expect(pick({ capWeek: 1 })).toEqual({ to: "acct-b", switched: true });
    expect(pick({ capWeek: 90 })).toEqual({ to: "acct-a", switched: false });
  });

  it("a capped account alone is a wait (recheck), never a lease past its cap", () => {
    const s = pick({ cap5h: 50 }, ["acct-a"]);
    expect(s.to).toBeUndefined();
    expect(s.reasons).toEqual({ "acct-a": "cap-5h" });
    expect(s.wait).toBe(NOW + acc.CAP_RECHECK_MS);
  });

  it("an imported credential past its expiry is never chosen", () => {
    const s = pick({ expiresAt: iso(NOW - 1) }, ["acct-a"]);
    expect(s).toMatchObject({ none: true, reasons: { "acct-a": "expired" } });
  });
});

describe("credentialEnv", () => {
  it("puts an API key and an OAuth token in their own variables and unsets the other", () => {
    expect(acc.credentialEnv("sk-ant-api03-x")).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-x", CLAUDE_CODE_OAUTH_TOKEN: undefined });
    expect(acc.credentialEnv("sk-ant-oat01-x")).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x", ANTHROPIC_API_KEY: undefined });
  });
});

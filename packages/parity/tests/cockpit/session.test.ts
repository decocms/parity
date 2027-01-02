import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { siteLink } from "../../../cockpit/src/lib/hub.ts";
import { paneMessage, paneTarget } from "../../../cockpit/src/lib/pane.ts";
import {
  adminSeed,
  asksAdminToken,
  canCompare,
  loadSession,
  loginHref,
  me,
  mayOperate,
  panesApart,
  reason,
  signedIn,
} from "../../../cockpit/src/lib/session.ts";
import { S } from "../../../cockpit/src/lib/strings.ts";

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status }));
const person = {
  id: "user_ana",
  name: "Ana",
  email: null,
  org: { id: "org_example", slug: "acme", name: "Acme" },
  admin: false,
  operator: false,
};

describe("cockpit: the session", () => {
  afterEach(async () => {
    answer(200, { signIn: false });
    await loadSession();
    vi.unstubAllGlobals();
  });

  it("says why there is nobody, and each reason has its own words", () => {
    expect(reason("none", false, "")).toBe("none");
    expect(reason("none", true, "")).toBe("ended"); // it was there a moment ago
    expect(reason("none", false, "?auth=not-member")).toBe("not-member");
    expect(reason("none", false, "?auth=<script>")).toBe("none");
    expect(reason("unreachable", true, "?auth=failed")).toBe("unreachable");
    const titles = (["none", "ended", "not-member", "unreachable", "failed"] as const).map(
      (w) => S.auth[w].title,
    );
    expect(new Set(titles).size).toBe(5);
  });

  it("the link comes back to this page without the last attempt's result", () => {
    expect(loginHref("https://hub.example.com/m/alpha/?v=board&auth=failed#card=1")).toBe(
      `/auth/login?return=${encodeURIComponent("/m/alpha/?v=board#card=1")}`,
    );
    expect(loginHref("https://hub.example.com/", true)).toBe("/auth/login?return=%2F&switch=1");
  });

  it("a hub without sign-in keeps the typed admin token and the proxied links", async () => {
    for (const [status, body] of [
      [200, { signIn: false }],
      [404, { error: "not found" }],
      [401, { error: "unauthorized" }],
    ] as const) {
      answer(status, body);
      expect(await loadSession()).toEqual({ signIn: false });
    }
    expect(adminSeed("typed")).toBe("typed");
    expect(mayOperate()).toBe(true);
    vi.stubGlobal("location", { pathname: "/" });
    expect(siteLink("https://www.example.com/")).toContain("/proxy?url=");
  });

  it("a browser the hub knows as the admin types no token, and its panes leave the hub's origin", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => kept.set(k, v),
    });
    const at = { pathname: "/", search: "", hash: "" };
    vi.stubGlobal("location", at);
    vi.stubGlobal("history", { replaceState: () => (at.hash = "") });
    // The cookie without the key (its storage was cleared): the token is asked, as on any hub.
    answer(200, { signIn: false, admin: true });
    await loadSession();
    expect([asksAdminToken(), adminSeed("typed")]).toEqual([true, "typed"]);
    at.hash = "#admin=the-key";
    await loadSession();
    expect(at.hash).toBe(""); // out of the address at once
    expect([asksAdminToken(), adminSeed(), signedIn(), mayOperate(), canCompare()]).toEqual([false, "the-key", false, true, true]);
    expect(panesApart()).toBe(true);
    expect(siteLink("https://www.example.com/")).toContain("/api/pane?url=");
    // The hub restarted: its memory is gone, and the screens ask again.
    answer(200, { signIn: false });
    await loadSession();
    expect([asksAdminToken(), adminSeed(), panesApart()]).toEqual([true, "", false]);
  });

  it("signed in, a member gets no admin control, an admin does, and links skip the refused proxy", async () => {
    answer(200, { signIn: true, person });
    await loadSession();
    expect([signedIn(), me()?.id, adminSeed("left over")]).toEqual([true, "user_ana", ""]);
    expect(siteLink("https://www.example.com/")).toBe("https://www.example.com/");
    expect(canCompare()).toBe(false);
    answer(200, { signIn: true, person, compare: true });
    await loadSession();
    vi.stubGlobal("location", { pathname: "/m/alpha/" });
    expect(siteLink("https://www.example.com/", true)).toBe(
      "/m/alpha/api/pane?url=https%3A%2F%2Fwww.example.com%2F&viewport=mobile",
    );
    answer(200, { signIn: true, person: { ...person, admin: true } });
    await loadSession();
    expect(adminSeed()).toBe("session");
    // An organization admin does not run the hub: its accounts, machines and launch stay the operator's.
    expect(mayOperate()).toBe(false);
    answer(200, { signIn: true, person: { ...person, operator: true } });
    await loadSession();
    expect(mayOperate()).toBe(true);
  });

  it("a pane's message counts only from that window and origin, and only as numbers", () => {
    const frame = {} as Window;
    const at = "https://k.compare.example.com";
    const data = { parity: "scroll", top: 5, left: 0 };
    expect(paneMessage({ source: frame, origin: at, data }, frame, at)).toEqual(data);
    expect(
      paneMessage({ source: frame, origin: at, data: { parity: "ready" } }, frame, at),
    ).toEqual({ parity: "ready" });
    for (const e of [
      { source: {} as Window, origin: at, data },
      { source: frame, origin: "https://www.example.com", data },
      { source: frame, origin: at, data: { ...data, top: "5" } },
      { source: frame, origin: at, data: { ...data, left: Number.NaN } },
      { source: frame, origin: at, data: { parity: "focus", selector: "x" } },
      { source: frame, origin: at, data: null },
    ])
      expect(paneMessage(e, frame, at)).toBeNull();
    expect(paneMessage({ source: null, origin: at, data }, null, at)).toBeNull();
    // Each site on a host of its own: the hub gives the pattern.
    const any = "http://*.localhost:4400";
    const key = "a1".repeat(16);
    const from = (origin: string) => paneMessage({ source: frame, origin, data }, frame, any);
    expect(from(`http://${key}.localhost:4400`)).toEqual(data);
    for (const o of [
      `http://${key}.localhost:4401`,
      `https://${key}.localhost:4400`,
      "http://x.localhost:4400",
      `http://evil.example/${key}.localhost:4400`,
      any,
    ])
      expect(from(o), o).toBeNull();
    expect([paneTarget(any), paneTarget(at)]).toEqual(["*", at]);
  });

  it("no answer from the hub is not a lost session", async () => {
    answer(200, { signIn: true, person });
    await loadSession();
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    expect(await loadSession()).toBeNull();
    expect(me()?.id).toBe("user_ana");
    // The proxy in front of a hub that restarts answers for it.
    for (const status of [502, 503]) {
      answer(status, "<html>");
      expect(await loadSession()).toBeNull();
      expect([signedIn(), me()?.id]).toEqual([true, "user_ana"]);
    }
  });
});

describe("cockpit: the page's organization", () => {
  const A = { id: "org_example", slug: "acme", name: "Acme" };
  const B = { id: "org_b", slug: "store-b", name: "Store B" };
  const at = (org: typeof A, more = {}) => ({
    signIn: true,
    person: { ...person, org, orgs: [A, B], ...more },
  });
  const answers = (status: number, body: unknown) => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(body, { status }));
    vi.stubGlobal("fetch", spy);
    return spy;
  };
  /** A page is a load of the module: what it was loaded in is set once. */
  const load = async () => {
    vi.resetModules();
    return import("../../../cockpit/src/lib/session.ts");
  };
  afterEach(() => vi.unstubAllGlobals());

  it("is said on every call, and stays the first one when the session moves", async () => {
    const s = await load();
    answers(200, at(A));
    await s.loadSession();
    answers(200, at(B));
    const next = await s.loadSession();
    expect(next && s.movedAway(next)).toBe(true);
    expect(s.me()?.org).toEqual(A); // what is on screen is still A's
    const calls = answers(200, {});
    await s.hubFetch("/api/x", { method: "PUT", headers: { "content-type": "application/json" } });
    expect(calls.mock.calls).toEqual([
      [
        "/api/x",
        {
          method: "PUT",
          headers: { "content-type": "application/json", "x-parity-page-org": A.id },
        },
      ],
    ]);
  });

  it("losing the session, or no answer, is not a move", async () => {
    const s = await load();
    answers(200, at(A));
    await s.loadSession();
    expect(s.movedAway({ signIn: true, why: "ended" })).toBe(false);
    expect(s.movedAway({ signIn: false })).toBe(false);
    expect(s.movedAway(at(A) as never)).toBe(false);
  });

  it("without sign-in a call goes out as it was written", async () => {
    const s = await load();
    answers(200, { signIn: false });
    await s.loadSession();
    const calls = answers(200, {});
    await s.hubFetch("/api/x");
    expect(calls.mock.calls).toEqual([["/api/x", { headers: {} }]]);
    expect([s.readOnly(), s.mayOperate()]).toEqual([false, true]);
  });

  it("a refused call makes the gate look, and switching tells the other tabs only when it worked", async () => {
    const s = await load();
    const asked = vi.fn();
    vi.stubGlobal("dispatchEvent", asked);
    const posted = vi.fn();
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        postMessage = posted;
        close() {}
      },
    );
    for (const status of [401, 403, 409, 503]) {
      answers(status, {});
      await s.hubFetch("/api/x");
    }
    expect(asked).toHaveBeenCalledTimes(4);
    answers(200, {});
    await s.hubFetch("/api/x");
    expect(asked).toHaveBeenCalledTimes(4);
    answers(404, {});
    expect(await s.switchOrg("org_nowhere")).toBe(false);
    expect(posted).not.toHaveBeenCalled();
    const calls = answers(200, {});
    expect(await s.switchOrg(B.id)).toBe(true);
    expect(calls.mock.calls[0]).toMatchObject(["/auth/org", { body: '{"org":"org_b"}' }]);
    expect(posted).toHaveBeenCalledTimes(1);
  });

  it("who may do what follows the gate: a member reads, an admin writes, an operator runs the hub", async () => {
    for (const [more, expected] of [
      [{}, [true, false]],
      [{ admin: true }, [false, false]],
      [{ admin: true, operator: true }, [false, true]],
    ] as const) {
      const s = await load();
      answers(200, at(A, more));
      await s.loadSession();
      expect([s.readOnly(), s.mayOperate()]).toEqual(expected);
    }
  });

  const src = join(import.meta.dirname, "../../../cockpit/src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => [f, readFileSync(join(src, f), "utf8")] as const);

  it("no call to the hub goes around `hubFetch`", () => {
    expect(files.length).toBeGreaterThanOrEqual(50);
    const uses = files.flatMap(([, text]) => text.match(/\bhubFetch\(/g) ?? []);
    expect(uses.length).toBeGreaterThanOrEqual(18);
    const raw = files.flatMap(([f, text]) =>
      [...text.matchAll(/\b(?:fetch\(([^,)]*)|sendBeacon|new XMLHttpRequest)/g)].map(
        (m) => `${f} ${m[1] ?? m[0]}`,
      ),
    );
    expect(raw).toEqual([
      "lib/hub.ts new XMLHttpRequest", // the .fig upload, for its progress
      'lib/session.ts "/auth/session"',
      "lib/session.ts url",
      'lib/session.ts "/auth/org"',
      'lib/session.ts "/auth/logout"',
    ]);
    expect(files.find(([f]) => f === "lib/hub.ts")?.[1]).toMatch(
      /new XMLHttpRequest[\s\S]*pageHeaders\(\)\)\) xhr\.setRequestHeader/,
    );
  });

  it("the browser's storage holds preferences and the admin's own secrets, nothing of a migration", () => {
    const all = files.map(([, text]) => text).join("\n");
    // A new key: say in docs/hub.md what it holds, and clear it on a switch if a migration's data is in it.
    expect([...all.matchAll(/useStoredState\(([^,]+),/g)].map((m) => m[1])).toEqual([
      "THEME_KEY",
      '"parity.syncedScroll"',
    ]);
    const session = [...all.matchAll(/sessionStorage\.\w+\((\w+)/g)].map((m) => m[1]);
    expect(session.length).toBeGreaterThanOrEqual(4);
    expect(new Set(session)).toEqual(new Set(["KEY"]));
    expect(all.match(/localStorage\.\w+/g)).toHaveLength(4); // the hook's own, and the local admin's key
    // Every token field asks the same question: one that asked `signedIn` would ask an admin the hub knows.
    const fields = files.filter(([, text]) => /type="password"/.test(text) && /adminSeed\(/.test(text));
    expect(fields.length).toBeGreaterThanOrEqual(7);
    for (const [f, text] of fields) expect(text, f).toMatch(/asksAdminToken\(\)/);
    expect(all).not.toMatch(/indexedDB|\bcaches\.|serviceWorker/);
  });
});

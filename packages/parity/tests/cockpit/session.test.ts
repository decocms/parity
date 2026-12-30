import { afterEach, describe, expect, it, vi } from "vitest";
import { siteLink } from "../../../cockpit/src/lib/hub.ts";
import {
  adminSeed,
  loadSession,
  loginHref,
  me,
  mayOperate,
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

  it("signed in, a member gets no admin control, an admin does, and links skip the refused proxy", async () => {
    answer(200, { signIn: true, person });
    await loadSession();
    expect([signedIn(), me()?.id, adminSeed("left over")]).toEqual([true, "user_ana", ""]);
    expect(siteLink("https://www.example.com/")).toBe("https://www.example.com/");
    answer(200, { signIn: true, person: { ...person, admin: true } });
    await loadSession();
    expect(adminSeed()).toBe("session");
    // An organization admin does not run the hub: its accounts, machines and launch stay the operator's.
    expect(mayOperate()).toBe(false);
    answer(200, { signIn: true, person: { ...person, operator: true } });
    await loadSession();
    expect(mayOperate()).toBe(true);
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

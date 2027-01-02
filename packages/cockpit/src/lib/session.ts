/** Who is signed in with Studio, when the hub asks for it (docs/hub.md, "Sign in with Studio"). A hub without sign-in answers `signIn: false`, and every screen is what it always was. */
export type Why = "none" | "ended" | "not-member" | "unreachable" | "failed";
export interface Org {
  id: string;
  slug: string;
  name: string;
}
export interface Me {
  id: string;
  name: string | null;
  email: string | null;
  org: Org;
  /** Every organization this session can be in, `org` included. Absent from a hub that knows only one. */
  orgs?: Org[];
  admin: boolean;
  operator: boolean;
}
export interface HubSession {
  signIn: boolean;
  /** Without sign-in: this browser opened the address `parity hub` printed, so the hub knows it as the admin. */
  admin?: boolean;
  person?: Me;
  why?: Why;
  /** The compared sites have an origin of their own, so the side by side works signed in. */
  compare?: boolean;
}

let current: HubSession = { signIn: false };
export const me = () => current.person ?? null;
export const signedIn = () => current.signIn;
/** Signed in, the hub serves the compared sites only if it was given another origin for them. */
export const canCompare = () => !current.signIn || current.compare === true;
/** What the "admin token" fields start with. Signed in there is no such token: the role is the server's to check, and this only enables the buttons. */
export const adminSeed = (stored = "") => (current.signIn ? (current.person?.admin ? "session" : "") : current.admin ? localKey() : stored);

/**
 * The half of a local admin's session that is not the cookie (hub-local-admin.ts says why there are two). It arrives
 * in the address, once, and is sent where the admin token is. Unlike the token it is kept across tabs: alone it opens nothing.
 */
const LOCAL_KEY = "parity-admin-key";
function localKey(): string {
  try {
    const got = /^#admin=([\w-]+)$/.exec(globalThis.location?.hash ?? "")?.[1];
    if (got) {
      localStorage.setItem(LOCAL_KEY, got);
      history.replaceState(null, "", location.pathname + location.search);
    }
    return globalThis.localStorage?.getItem(LOCAL_KEY) ?? "";
  } catch {
    return ""; // no storage: this browser types the token
  }
}
/** Whether a screen asks for the admin token: not when the hub already knows this browser, by its sign-in or by the one-time address. */
export const asksAdminToken = () => !current.signIn && !current.admin;
/** The compared sites have an origin of their own, reached by message: where the session is, their scripts must not run. */
export const panesApart = () => current.signIn || current.admin === true;

/** Signed in, only an admin writes: everyone else gets the reason instead of a button the hub refuses. */
export const readOnly = () => current.signIn && !current.person?.admin;
/** Launching, the general chat and the Claude accounts: without sign-in the admin token decides, as always. */
export const mayOperate = () => !current.signIn || current.person?.operator === true;

/** The organization this page was loaded in. Set once: the session can move under it (another tab), the page cannot. */
let pageOrg: string | null = null;
export const movedAway = (s: HubSession) => Boolean(s.person && pageOrg !== null && s.person.org.id !== pageOrg);

/** null = the hub did not answer. One that does not know the route, or wants its token first, has no sign-in screen to show. */
export async function loadSession(): Promise<HubSession | null> {
  try {
    const r = await fetch("/auth/session");
    // A proxy in front of a hub that is restarting: not the hub's word about sign-in.
    if (r.status >= 500) return null;
    const b = r.ok ? ((await r.json().catch(() => null)) as HubSession | null) : null;
    const next: HubSession = b?.signIn ? b : { signIn: false, ...(b?.admin && localKey() ? { admin: true } : {}) };
    pageOrg ??= next.person?.org.id ?? null;
    // This page keeps saying who it was loaded for until it is gone: the gate takes it down.
    if (!movedAway(next)) current = next;
    return next;
  } catch {
    return null;
  }
}

/** The screen's reason: a session that was there a moment ago ended; before that, what Studio's redirect brought back. */
export function reason(why: Why, had: boolean, search: string): Why {
  if (why !== "none") return why;
  if (had) return "ended";
  const q = new URLSearchParams(search).get("auth");
  return q === "not-member" || q === "unreachable" || q === "failed" ? q : "none";
}

/** Where the sign-in link goes: back to this page, without the last attempt's result. */
export function loginHref(href: string, other = false): string {
  const u = new URL(href);
  u.searchParams.delete("auth");
  return `/auth/login?return=${encodeURIComponent(u.pathname + u.search + u.hash)}${other ? "&switch=1" : ""}`;
}

/** A refused read asks the gate to look again now, instead of at its next poll. */
export const AUTH_EVENT = "parity:auth";

/** What a call says about its page: which organization it was loaded in. Nothing without sign-in. */
export const pageHeaders = (): Record<string, string> => (pageOrg === null ? {} : { "x-parity-page-org": pageOrg });
const ask = () => globalThis.dispatchEvent?.(new Event(AUTH_EVENT));

/**
 * Every call to the hub but `/auth/*`. The hub refuses it (409) once the session is in another organization than the
 * page: that is the guard, and the message between tabs only makes it quick.
 */
export async function hubFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...pageHeaders() } });
  if ([401, 403, 409, 503].includes(r.status)) ask();
  return r;
}

/** Tabs tell each other that the session moved; each one then asks the hub where it is. */
export const ORG_CHANNEL = "parity:org";

/** Moves the session, for every tab. The gate then leaves the page: nothing of the previous organization outlives it. */
export async function switchOrg(id: string): Promise<boolean> {
  const r = await fetch("/auth/org", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ org: id }) }).catch(() => null);
  if (r?.ok) {
    const c = new BroadcastChannel(ORG_CHANNEL);
    c.postMessage(null);
    c.close();
  }
  ask(); // also when refused: the person may have lost that organization, or the session
  return Boolean(r?.ok);
}

export async function signOut(): Promise<boolean> {
  const r = await fetch("/auth/logout", { method: "POST" }).catch(() => null);
  if (r?.ok) location.assign("/");
  return Boolean(r?.ok);
}

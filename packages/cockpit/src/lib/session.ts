/** Who is signed in with Studio, when the hub asks for it (docs/hub.md, "Sign in with Studio"). A hub without sign-in answers `signIn: false`, and every screen is what it always was. */
export type Why = "none" | "ended" | "not-member" | "unreachable" | "failed";
export interface Me {
  id: string;
  name: string | null;
  email: string | null;
  org: { id: string; slug: string; name: string };
  admin: boolean;
  operator: boolean;
}
export interface HubSession {
  signIn: boolean;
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
/** Whether this page may show what belongs to the hub, not to an organization: its accounts, its machines, launching. A hub without sign-in has nobody to tell apart. */
export const mayOperate = () => !current.signIn || Boolean(current.person?.operator);
/** What the "admin token" fields start with. Signed in there is no such token: the role is the server's to check, and this only enables the buttons. */
export const adminSeed = (stored = "") => (current.signIn ? (current.person?.admin ? "session" : "") : stored);

/** null = the hub did not answer. One that does not know the route, or wants its token first, has no sign-in screen to show. */
export async function loadSession(): Promise<HubSession | null> {
  try {
    const r = await fetch("/auth/session");
    // A proxy in front of a hub that is restarting: not the hub's word about sign-in.
    if (r.status >= 500) return null;
    const b = r.ok ? ((await r.json().catch(() => null)) as HubSession | null) : null;
    current = b?.signIn ? b : { signIn: false };
    return current;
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

export async function signOut(): Promise<boolean> {
  const r = await fetch("/auth/logout", { method: "POST" }).catch(() => null);
  if (r?.ok) location.assign("/");
  return Boolean(r?.ok);
}

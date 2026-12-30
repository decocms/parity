import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { AUTH_EVENT, type HubSession, ORG_CHANNEL, type Why, loadSession, loginHref, me, movedAway, reason, signOut, switchOrg } from "../lib/session.ts";
import { useDetailsDismiss } from "./hub-parts.tsx";
import { S } from "../lib/strings.ts";

const POLL_MS = 15_000;
/** Until the first answer there is nothing on screen to keep. */
const RETRY_MS = 2_000;

/** Nothing of the hub renders without a session, and what was on screen goes away with it. A hub without sign-in passes straight through. */
export function AuthGate({ children }: { children: ReactNode }) {
  const [s, setS] = useState<HubSession | null | undefined>(undefined);
  const had = useRef(false);
  useEffect(() => {
    let busy = false;
    let again = false;
    let left = false;
    let answered = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      // Asked while an answer is on its way: that answer may be from before what made us ask.
      again = busy;
      if (busy || left) return;
      busy = true;
      let next: HubSession | null;
      do {
        again = false;
        next = await loadSession();
      } while (again);
      busy = false;
      // The session is in another organization. Everything here is the previous one's (state, module caches, the
      // address, the open stream): take it off the screen now and start over from `/`.
      if (next && movedAway(next)) {
        left = true;
        setS(undefined);
        return location.replace("/");
      }
      if (next?.person) had.current = true;
      // No answer from the hub itself is not a lost session: keep what is there, the loading line included.
      if (next) setS(next);
      else if (!answered) retry = setTimeout(look, RETRY_MS);
      answered ||= next !== null;
    };
    void look();
    const t = setInterval(look, POLL_MS);
    addEventListener(AUTH_EVENT, look);
    const others = new BroadcastChannel(ORG_CHANNEL);
    others.onmessage = look;
    // Back can bring a whole page back from memory, with what it showed and no request made.
    const back = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      left = answered = false;
      void look();
    };
    addEventListener("pageshow", back);
    return () => {
      clearInterval(t);
      clearTimeout(retry);
      removeEventListener(AUTH_EVENT, look);
      removeEventListener("pageshow", back);
      others.close();
    };
  }, []);
  if (!s) return <p className="p-6 text-sm text-muted-foreground">{S.loading}</p>;
  if (s.signIn && !s.person) return <SignInScreen why={reason(s.why ?? "none", had.current, location.search)} />;
  return children;
}

function SignInScreen({ why }: { why: Why }) {
  const t = S.auth[why];
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-4 text-foreground" data-testid="sign-in" data-why={why}>
      <div className="surface grid w-full max-w-sm gap-4 p-6">
        <div className="flex items-center gap-2">
          <div className="size-5 rounded-md bg-brand" />
          <span className="font-semibold tracking-tight">parity</span>
        </div>
        <div role={why === "none" ? undefined : "alert"} className="grid gap-1">
          <h1 className="text-base font-semibold">{t.title}</h1>
          <p className="text-sm text-muted-foreground">{t.text}</p>
        </div>
        <Button variant="brand" asChild><a href={loginHref(location.href, why === "not-member")}>{why === "not-member" ? S.auth.other : S.auth.enter}</a></Button>
      </div>
    </main>
  );
}

/** Who is signed in and in which organization, in every header; with several, where to change it. Nothing on a hub without sign-in. */
export function AccountChip() {
  const [failed, setFailed] = useState(false);
  const [moving, setMoving] = useState<"no" | "yes" | "failed">("no");
  const ref = useDetailsDismiss();
  const p = me();
  if (!p) return null;
  const name = p.name ?? p.email ?? p.id;
  const several = (p.orgs?.length ?? 0) > 1;
  return (
    <details ref={ref} className="relative text-xs" data-testid="account">
      <summary aria-label={`${S.auth.chip(name, p.org.name)}${several ? `. ${S.auth.switchOrg}` : ""}`} title={p.org.name} className="flex cursor-pointer list-none items-center gap-1.5 rounded-md border border-border px-1.5 py-1">
        <span aria-hidden="true" className="grid size-5 place-items-center rounded-full bg-accent font-semibold uppercase">{name[0]}</span>
        <span className="max-w-20 truncate sm:max-w-28" data-testid="active-org">{p.org.name}</span>
        {several && <span aria-hidden="true">▾</span>}
      </summary>
      <div className="fixed inset-x-3 z-50 mt-1 grid sm:absolute sm:inset-x-auto sm:right-0 sm:w-60 gap-2 rounded-md border border-border bg-popover p-3 text-foreground shadow-md">
        <div className="min-w-0">
          <p className="truncate font-medium">{name}</p>
          {p.email && p.email !== name && <p className="truncate text-muted-foreground">{p.email}</p>}
          <p className="truncate text-muted-foreground">{p.org.name} · {p.admin ? S.auth.admin : S.auth.member}</p>
        </div>
        {several && (
          <div role="group" aria-label={S.auth.switchOrg} className="grid max-h-60 gap-0.5 overflow-auto border-y border-border py-2">
            <p aria-hidden="true" className="text-muted-foreground">{S.auth.switchOrg}</p>
            {p.orgs?.map((o) => (
              <button
                key={o.id}
                type="button"
                aria-current={o.id === p.org.id ? "true" : undefined}
                disabled={moving === "yes"}
                onClick={() => {
                  if (o.id === p.org.id) return;
                  setMoving("yes");
                  void switchOrg(o.id).then((ok) => ok || setMoving("failed"));
                }}
                className="flex min-h-8 min-w-0 items-center gap-2 rounded px-2 py-1 text-left hover:bg-accent aria-[current=true]:font-semibold"
              >
                <span className="min-w-0 flex-1 truncate">{o.name}</span>
                {/* Names repeat; the slug tells two apart. */}
                <span className="max-w-24 truncate font-normal text-muted-foreground">{o.id === p.org.id ? S.auth.current : o.slug}</span>
              </button>
            ))}
            {moving === "failed" && <p role="alert" className="text-tone-bad">{S.auth.switchFailed}</p>}
          </div>
        )}
        <Button size="sm" variant="outline" onClick={() => void signOut().then((ok) => setFailed(!ok))}>{S.auth.leave}</Button>
        {failed && <p role="alert" className="text-tone-bad">{S.auth.leaveFailed}</p>}
      </div>
    </details>
  );
}

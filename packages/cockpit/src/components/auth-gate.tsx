import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { AUTH_EVENT, type HubSession, type Why, loadSession, loginHref, me, reason, signOut } from "../lib/session.ts";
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
    let answered = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      if (busy) return;
      busy = true;
      const next = await loadSession();
      busy = false;
      if (next?.person) had.current = true;
      // No answer from the hub itself is not a lost session: keep what is there, the loading line included.
      if (next) setS(next);
      else if (!answered) retry = setTimeout(look, RETRY_MS);
      answered ||= next !== null;
    };
    void look();
    const t = setInterval(look, POLL_MS);
    addEventListener(AUTH_EVENT, look);
    return () => {
      clearInterval(t);
      clearTimeout(retry);
      removeEventListener(AUTH_EVENT, look);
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

/** Who is signed in and in which organization, in every header. Nothing on a hub without sign-in. */
export function AccountChip() {
  const [failed, setFailed] = useState(false);
  const p = me();
  if (!p) return null;
  const name = p.name ?? p.email ?? p.id;
  return (
    <details className="relative text-xs" data-testid="account">
      <summary aria-label={S.auth.chip(name, p.org.name)} className="flex cursor-pointer list-none items-center gap-1.5 rounded-md border border-border px-1.5 py-1">
        <span aria-hidden="true" className="grid size-5 place-items-center rounded-full bg-accent font-semibold uppercase">{name[0]}</span>
        <span className="hidden max-w-40 truncate sm:inline">{p.org.name}</span>
      </summary>
      <div className="absolute right-0 z-50 mt-1 grid w-60 gap-2 rounded-md border border-border bg-popover p-3 text-foreground shadow-md">
        <div className="min-w-0">
          <p className="truncate font-medium">{name}</p>
          {p.email && p.email !== name && <p className="truncate text-muted-foreground">{p.email}</p>}
          <p className="truncate text-muted-foreground">{p.org.name} · {p.admin ? S.auth.admin : S.auth.member}</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => void signOut().then((ok) => setFailed(!ok))}>{S.auth.leave}</Button>
        {failed && <p role="alert" className="text-tone-bad">{S.auth.leaveFailed}</p>}
      </div>
    </details>
  );
}

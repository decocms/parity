import { useEffect, useRef, useState } from "react";
import { MachineChips } from "./hub-machine.tsx";
import { Button } from "@ui/components/button.tsx";
import type { ChatItem } from "../lib/hub.ts";
import { adminSeed, asksAdminToken, hubFetch } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { turns } from "../lib/chat.ts";
import { Said, Tools } from "./hub-sessions.tsx";

interface View {
  items: ChatItem[];
  running: boolean;
  error?: string;
  canSend: boolean;
}

// Unscoped on purpose: the general chat belongs to the hub, not to a migration.
async function load(): Promise<View | string | null> {
  try {
    const r = await hubFetch("/api/chat");
    if (r.ok) return (await r.json()) as View;
    // Who may use it depends on the role and on how many organizations the hub serves: the hub says which.
    return r.status === 403 ? (((await r.json()) as { error?: string }).error ?? null) : null;
  } catch {
    return null;
  }
}

async function post(text: string, admin: string): Promise<string | null> {
  try {
    const r = await hubFetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-parity-admin": admin },
      body: JSON.stringify({ text }),
    });
    if (r.ok) return null;
    return ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}

// The admin token lives for the tab only: it lets whoever holds it run an agent on the hub's machine.
const KEY = "parity-admin";

/** `/chat`: the hub's own conversation as a page. The same pane opens as a drawer on every screen. */
export function GeneralChat() {
  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      <header className="flex items-center gap-3 border-b border-border px-4 py-2 text-sm">
        <a href="/?todas" className="text-muted-foreground hover:text-foreground">← {S.header.all}</a>
        <span className="font-semibold">{S.chat.title}</span>
        <span className="text-xs text-muted-foreground">{S.chat.subtitle}</span>
        <div className="ml-auto"><MachineChips /></div>
      </header>
      <GeneralChatPane />
    </div>
  );
}

/** The hub's own conversation, about every migration and none in particular. */
export function GeneralChatPane() {
  const [view, setView] = useState<View | null | undefined>(undefined);
  const [refused, setRefused] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [admin, setAdmin] = useState(() => adminSeed(sessionStorage.getItem(KEY) ?? ""));
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const end = useRef<HTMLDivElement>(null);
  const running = !!view?.running;

  useEffect(() => {
    let live = true;
    const go = async () => {
      const v = await load();
      if (!live) return;
      setRefused(typeof v === "string" ? v : null);
      setView((p) => (typeof v === "string" ? null : (v ?? p ?? null)));
    };
    void go();
    if (!running && !tick) return () => { live = false; };
    const t = setInterval(go, 2500);
    return () => { live = false; clearInterval(t); };
  }, [running, tick]);

  const last = view?.items.at(-1)?.id;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [last]);

  const send = async () => {
    const t = text.trim();
    if (!t || running) return;
    if (asksAdminToken()) sessionStorage.setItem(KEY, admin);
    const e = await post(t, admin);
    setErr(e);
    if (e) return;
    setText("");
    setTick((n) => n + 1);
  };

  const items = view?.items ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto px-4 py-4">
        {view === undefined ? (
          <p className="text-sm text-muted-foreground">{S.sessions.chatLoading}</p>
        ) : view === null ? (
          <p className="text-sm text-muted-foreground">{refused ?? S.chat.failed}</p>
        ) : !items.length ? (
          <p className="mx-auto max-w-3xl text-sm text-muted-foreground">{S.chat.empty}</p>
        ) : (
          <ol className="mx-auto max-w-3xl space-y-4">
            {turns(items).map((t, i, all) =>
              t.kind === "tools" ? (
                <Tools key={t.key} rows={t.rows} live={running && i === all.length - 1} running={running} />
              ) : (
                <Said key={t.item.id} m={t.item} switched={t.switched} />
              ),
            )}
            {running && <li className="text-xs text-muted-foreground">{S.chat.thinking}</li>}
            {view.error && !running && <li className="text-xs text-tone-bad">{view.error}</li>}
          </ol>
        )}
        <div ref={end} />
      </div>
      <div className="mx-auto w-full max-w-3xl px-4 pb-4">
        {refused ? null : view && !view.canSend ? (
          <p className="text-xs text-muted-foreground">{S.chat.off}</p>
        ) : (
          <div className="rounded-2xl border border-border bg-card p-3 focus-within:border-foreground/30">
            <textarea
              value={text}
              onChange={(x) => setText(x.target.value)}
              onKeyDown={(x) => {
                if (x.key === "Enter" && !x.shiftKey) {
                  x.preventDefault();
                  void send();
                }
              }}
              rows={2}
              aria-label={S.chat.placeholder}
              placeholder={S.chat.placeholder}
              className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
              {asksAdminToken() && <input
                type="password"
                value={admin}
                onChange={(x) => setAdmin(x.target.value)}
                placeholder={S.chat.admin}
                aria-label={S.chat.admin}
                autoComplete="off"
                className="w-40 rounded-md border border-border bg-transparent px-2 py-1 outline-none"
              />}
              {err && <span className="truncate text-tone-bad">{err}</span>}
              <Button size="icon" className="ml-auto size-8 rounded-lg" disabled={!text.trim() || !admin || running} onClick={() => void send()} aria-label={S.sessions.send} title={S.sessions.send}>↑</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

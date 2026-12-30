import { useEffect } from "react";
import type { SessionsView } from "../lib/hub.ts";
import { me } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { oneOf } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { GeneralChatPane } from "./hub-general-chat.tsx";
import { ChatPane } from "./hub-sessions.tsx";

type Tab = "orchestrator" | "hub";

/**
 * The chat as a drawer on the right, over any screen: talking to the run should not cost leaving
 * the screen being looked at. Two conversations — this migration's orchestrator, and the hub's
 * own assistant that belongs to no migration.
 */
export function ChatDrawer({ open, onClose, sessions }: { open: boolean; onClose: () => void; sessions: SessionsView | null }) {
  const orch = sessions?.groups.flatMap((g) => g.entries).find((e) => e.role === "orchestrator");
  const [tab, setTab] = useUrlState("chat.tab", oneOf(["orchestrator", "hub"] as const, "orchestrator"));
  const shown: Tab = tab === "orchestrator" && !orch ? "hub" : tab;
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open, onClose]);
  if (!open) return null;
  const tabCls = "rounded-md px-2 py-1 text-xs aria-[selected=true]:bg-accent aria-[selected=true]:text-foreground text-muted-foreground hover:text-foreground";
  return (
    <aside aria-label={S.chat.title} className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-border bg-background shadow-2xl sm:w-[32rem]">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <div role="tablist" className="flex gap-1">
          {orch && (
            <button type="button" role="tab" aria-selected={shown === "orchestrator"} onClick={() => setTab("orchestrator")} className={tabCls}>
              {S.chat.tabOrchestrator}
            </button>
          )}
          <button type="button" role="tab" aria-selected={shown === "hub"} onClick={() => setTab("hub")} className={tabCls}>
            {S.chat.tabHub}
          </button>
        </div>
        {/* The drawer lies over the header, where the organization is. */}
        {me() && <span className="max-w-32 shrink-0 truncate text-xs font-medium" data-testid="drawer-org">{me()?.org.name}</span>}
        <span className="truncate text-xs text-muted-foreground">{shown === "hub" ? S.chat.subtitle : S.chat.orchSubtitle}</span>
        <button type="button" onClick={onClose} aria-label={S.chat.close} title={S.chat.close} className="ml-auto rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground">✕</button>
      </div>
      {shown === "orchestrator" && orch ? <ChatPane key={orch.key} e={orch} /> : <GeneralChatPane />}
    </aside>
  );
}

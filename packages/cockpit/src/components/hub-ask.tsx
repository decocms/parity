import { createContext, useContext, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { S } from "../lib/strings.ts";

interface Ask {
  /** The item in the host's context. One at a time: each update replaces the one before. */
  on: string | null;
  failed: string | null;
  /** `text: null` takes the item out. */
  send: (id: string, text: string | null) => void;
}
/** Null outside a host that takes context, the browser included: then there is no button at all. */
export const AskHost = createContext<Ask | null>(null);

/**
 * `ui/update-model-context`, not `ui/message`: a message is a turn of the user's and sets the model to work,
 * on text the user did not write. Context waits for the question they ask themselves.
 */
export function useAsk(rpc: (method: string, params: unknown) => Promise<unknown>): Ask {
  const [state, setState] = useState<Pick<Ask, "on" | "failed">>({ on: null, failed: null });
  return {
    ...state,
    send: (id, text) =>
      void rpc("ui/update-model-context", { content: text === null ? [] : [{ type: "text", text }] }).then(
        () => setState({ on: text === null ? null : id, failed: null }),
        () => setState((s) => ({ ...s, failed: id })),
      ),
  };
}

/** `text` is built on the click: a list draws one button per row. */
export function AskButton({ id, text, compact }: { id: string; text: () => string; compact?: boolean }) {
  const ask = useContext(AskHost);
  if (!ask) return null;
  const on = ask.on === id;
  const state = ask.failed === id ? "failed" : on ? "on" : "about";
  const props = { type: "button", "aria-pressed": on, title: on ? S.ask.onTitle : S.ask.aboutTitle, onClick: () => ask.send(id, on ? null : text()) } as const;
  return compact ? (
    <button {...props} aria-label={S.ask[state]} className={`block whitespace-nowrap underline underline-offset-2 hover:text-foreground ${on ? "text-foreground" : "text-muted-foreground"}`}>{S.ask.short[state]}</button>
  ) : (
    <Button {...props} size="sm" variant="outline">{S.ask[state]}</Button>
  );
}

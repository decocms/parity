/**
 * Panes on another origin (docs/hub.md, "The side by side with sign-in"). The app cannot reach into them, so
 * the synced scroll and the focus go by message. The site's own scripts share the pane's window and can send
 * whatever they like, so a message is a number to clamp or a "loaded", never something to act on.
 */
export type PaneMessage = { parity: "scroll"; top: number; left: number } | { parity: "ready" };

/**
 * `origin` from the hub is one origin, or a pattern (`http://*.localhost:4400`) when each compared site has a host of
 * its own. Nothing secret goes to a pane (a scroll position, a selector), and the page's `frame-src` lets only
 * the panes' hosts into the frame, so the pattern is sent to as `*`.
 */
export const paneTarget = (origin: string) => (origin.includes("*") ? "*" : origin);
const fromPane = (from: string, origin: string) => {
  const [head, tail] = origin.split("*") as [string, string?];
  if (tail === undefined) return from === origin;
  return from.startsWith(head) && from.endsWith(tail) && /^[0-9a-f]{32}$/.test(from.slice(head.length, -tail.length));
};

export function paneMessage(e: Pick<MessageEvent, "source" | "origin" | "data">, frame: Window | null | undefined, origin: string): PaneMessage | null {
  if (!frame || e.source !== frame || !fromPane(e.origin, origin)) return null;
  const d = (e.data ?? {}) as { parity?: unknown; top?: unknown; left?: unknown };
  if (d.parity === "ready") return { parity: "ready" };
  const px = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  return d.parity === "scroll" && px(d.top) && px(d.left) ? { parity: "scroll", top: d.top as number, left: d.left as number } : null;
}

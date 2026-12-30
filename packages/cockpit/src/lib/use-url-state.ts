import { useCallback, useEffect, useRef, useState } from "react";
import { type Codec, readParam, withParam } from "./url-state.ts";

/**
 * `useState` whose value lives in `?key=`. The URL is the source on mount, so a component that
 * remounts (the side-by-side panes are keyed by URL) or a reload comes back to what was chosen.
 * Writes use replaceState: a viewport toggle or a keystroke in a filter is not a Back step — only a
 * screen change pushes (App's `setScreen`), and Back to it restores these via popstate.
 * One owner per key: two components holding the same key would not see each other's writes.
 * `start` opens on a value the address does not carry: a view in an MCP host has no address of its own.
 */
export function useUrlState<T>(key: string, codec: Codec<T>, start?: T): [T, (v: T) => void] {
  const ref = useRef(codec);
  ref.current = codec;
  const [v, setV] = useState(() => start ?? readParam(location.search, key, codec));
  useEffect(() => {
    const on = () => setV(readParam(location.search, key, ref.current));
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, [key]);
  const set = useCallback(
    (next: T) => {
      setV(next);
      const href = withParam(location.href, key, ref.current.format(next));
      try {
        if (href !== location.href) history.replaceState(history.state, "", href);
      } catch {
        /* a host's `srcdoc` view has no address of its own to change: the choice lasts this view */
      }
    },
    [key],
  );
  return [v, set];
}

/**
 * The same over localStorage, for a personal preference that is not part of what a link shows
 * (the theme, synced scroll). Storage can throw (disabled, private mode): then it is plain state.
 */
export function useStoredState<T>(key: string, codec: Codec<T>): [T, (v: T) => void] {
  const ref = useRef(codec);
  ref.current = codec;
  const [v, setV] = useState(() => codec.parse(readStored(key)));
  const set = useCallback(
    (next: T) => {
      setV(next);
      try {
        const raw = ref.current.format(next);
        if (raw === null) localStorage.removeItem(key);
        else localStorage.setItem(key, raw);
      } catch {
        /* storage unavailable: the choice lasts this page */
      }
    },
    [key],
  );
  return [v, set];
}

export function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

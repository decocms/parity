import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Columns03,
  Cursor04,
  Maximize01,
  Minimize01,
  Monitor04,
  Phone02,
  Square,
  SwitchHorizontal01,
  Tablet01,
  Thermometer01,
  XClose,
} from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
// The one pairing engine — `parity pair` and `parity section --task` run the
// same code, so what a reviewer clicks is what QA compares.
import {
  type PairSnapshot,
  findByName,
  matchSignature,
  signatureOf,
} from "../../../parity/src/engine/pair.ts";
import { canShots, siteLink } from "../lib/hub.ts";
import { HeatNote, useHeatmap } from "./compare-heatmap.tsx";
import { paneMessage, paneTarget } from "../lib/pane.ts";
import { S } from "../lib/strings.ts";
import { intIn, oneOf } from "../lib/url-state.ts";
import { useStoredState, useUrlState } from "../lib/use-url-state.ts";
import type { Resolved } from "../lib/resolve.ts";

/** Logical device frames — fixed pixel sizes scaled to fit, à la Studio's preview.
 *  The SAME sizes as parity's VIEWPORT_PRESETS (engine/browser.ts: Pixel 7,
 *  iPad Mini, 1440×900): a note reported here is verified by `parity section
 *  --viewport <name>`, and a different width there is a different breakpoint.
 *  tests/cockpit/devices.test.ts fails when the two drift. */
const DEVICES = {
  mobile: { w: 412, h: 839, label: "Mobile", Icon: Phone02 },
  tablet: { w: 768, h: 1024, label: "Tablet", Icon: Tablet01 },
  desktop: { w: 1440, h: 900, label: "Desktop", Icon: Monitor04 },
} as const;
type Device = keyof typeof DEVICES;
const DEVICE_IDS = Object.keys(DEVICES) as Device[];
/** The width input's own bounds, so a hand-edited `?w=` cannot ask for a 0 or 99999 px frame. */
const WIDTH = intIn(320, 2560);
type Side = "prod" | "cand";

/** One side of the click, measured in the live pane: the engine's snapshot
 *  plus where it was and how the cockpit was scaling it. */
export interface ElementSnapshot extends Omit<PairSnapshot, "viewport"> {
  url: string;
  viewport: PairSnapshot["viewport"] & { scale: number };
}

export interface AnchoredNote {
  side: Side;
  selector: string;
  text: string;
  device: Device;
  /** The same element on the other side, when one could be found. */
  counterpart: string | null;
  matchedBy: "text" | "image" | "position" | null;
  context: { prod?: ElementSnapshot; cand?: ElementSnapshot };
  /** The plan component the click resolved to, or null (outside any component). */
  resolved: Resolved | null;
}

/** Where a click landed, in viewport coordinates, plus what it hit. */
interface Pick {
  resolved?: Resolved | null;
  side: Side;
  selector: string;
  x: number;
  y: number;
  counterpart: string | null;
  matchedBy: "text" | "image" | "position" | null;
  context: { prod?: ElementSnapshot; cand?: ElementSnapshot };
}

// Absolute URLs always go through the hub (`/proxy`, or `/api/pane` signed in). A direct embed is
// cross-origin, and the browser refuses to let us script it — synced scroll,
// annotate and focus all silently die on that pane. The proxy serves both sites
// same-origin (signed in, from an origin of their own: lib/pane.ts), and keeps links inside itself (see proxy-server's origin shim).
// `viewport=mobile` makes the proxy send a mobile UA: stacks that pick the
// layout on the server (VTEX IO does) never re-render on a width change alone.
function frameSrc(url: string, device: Device): string {
  if (!/^https?:\/\//.test(url)) return url;
  return siteLink(url, device !== "desktop");
}

/** Host shown in each frame's chrome bar. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^\//, "");
  }
}

/**
 * Put an element in the middle of ITS OWN frame. Not `scrollIntoView`: on a
 * same-origin iframe that also scrolls every ancestor — the cockpit page
 * itself jumps, which reads as the whole screen flickering.
 */
function centerIn(el: Element) {
  const win = el.ownerDocument.defaultView;
  if (!win) return;
  const r = el.getBoundingClientRect();
  const top = win.scrollY + r.top - Math.max(0, (win.innerHeight - r.height) / 2);
  win.scrollTo({ top: Math.max(0, top), behavior: "instant" as ScrollBehavior });
}

/** Outline an element; `ms = 0` keeps it — a paired component stays marked
 *  while someone compares the two sides. */
function flash(el: Element, ms = 2500) {
  const h = el as HTMLElement;
  const prev = h.style.outline;
  h.style.outline = "2px solid #A595FF";
  h.style.outlineOffset = "-1px";
  if (ms) {
    setTimeout(() => {
      h.style.outline = prev;
    }, ms);
  }
}

interface PaneProps {
  side: Side;
  url: string;
  device: Device;
  /** Exact frame width over the device's; the device still picks the UA. */
  width: number | null;
  annotate: boolean;
  /** Extra context shown in the chrome bar (e.g. the target stack on the cand). */
  sublabel?: string;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  /** The other pane's frame, where the counterpart is looked up. */
  otherRef: React.RefObject<HTMLIFrameElement | null>;
  otherUrl: string;
  focus: string | null;
  onScroll: (from: Side, top: number, left: number) => void;
  onPick: (pick: Pick) => void;
  /** Maps a clicked element to a plan component (cand clicks also try the prod counterpart). */
  resolve?: (el: Element) => Resolved | null;
  onEnter: (side: Side) => void;
  /** The panes' own origin, when it is not the app's (signed in): then they are reached by message only. */
  paneOrigin: string | null;
  /** A measured heatmap laid over this frame (`src`, 0..1 opacity), or null. */
  heat?: { src: string; opacity: number } | null;
}

/** Scroll a proxied (same-origin) frame to a component's selector and flash it. */
function focusIn(frame: HTMLIFrameElement | null, selector: string | null) {
  if (!frame || !selector) return;
  try {
    const el = frame.contentDocument?.querySelector<HTMLElement>(selector);
    if (!el) return;
    centerIn(el);
    const prev = el.style.outline;
    el.style.outline = "2px solid #A595FF";
    el.style.outlineOffset = "-1px";
    setTimeout(() => {
      el.style.outline = prev;
    }, 1200);
  } catch {
    /* cross-origin / bad selector */
  }
}

function Pane({ side, url, device, width, annotate, sublabel, frameRef, otherRef, otherUrl, focus, onScroll, onPick, resolve, onEnter, paneOrigin, heat }: PaneProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [frameH, setFrameH] = useState(0); // logical iframe height (fills the pane)
  // The heatmap is a picture of the whole page over a frame that scrolls inside itself: it follows the frame's scrollY.
  const [scrollY, setScrollY] = useState(0);
  const { h, label } = DEVICES[device];
  const w = width ?? DEVICES[device].w;

  // Scale to fit the device WIDTH, then stretch the logical height so the frame
  // fills the pane vertically (shows more of the page) instead of a short box
  // centered in empty space.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => {
      const availW = wrap.clientWidth - 32;
      const availH = wrap.clientHeight - 32 - 30; // padding + chrome bar
      const s = Math.round(Math.max(0.1, Math.min(availW / w, 1)) * 1000) / 1000;
      // Sub-pixel changes are noise from the observer itself; ignoring them
      // keeps a resize from feeding back into another one.
      setScale((prev) => (Math.abs(prev - s) < 0.002 ? prev : s));
      const fh = Math.floor(Math.max(h, (availH - 2) / s)); // never shorter than the device height
      setFrameH((prev) => (Math.abs(prev - fh) < 2 ? prev : fh));
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [w, h]);

  // Same-origin frames (sample pages / a same-origin candidate) unlock synced
  // scroll + focus. A cross-origin real site renders and navigates natively but
  // can't be scripted — degrade silently, never hide the frame.
  const onScrollRef = useRef(onScroll);
  onScrollRef.current = onScroll;
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const wire = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    try {
      const win = frame.contentWindow;
      const d = frame.contentDocument; // throws cross-origin
      if (d && !d.getElementById("__parity_scroll")) {
        const s = d.createElement("style");
        s.id = "__parity_scroll";
        s.textContent = "html{scroll-behavior:auto !important}";
        d.head.appendChild(s);
      }
      // A device switch reloads both frames; the browser restores one to its old
      // offset and not the other, and the panes start out of step.
      if (win) {
        win.history.scrollRestoration = "manual";
        win.scrollTo(0, 0);
      }
      // Through the ref: this listener outlives every re-render until the next
      // load, so a captured `onScroll` would keep the `synced` value of load time.
      win?.addEventListener(
        "scroll",
        () => {
          onScrollRef.current(side, win.scrollY, win.scrollX);
          setScrollY(win.scrollY);
        },
        { passive: true },
      );
      setScrollY(0);
      focusIn(frame, focusRef.current);
    } catch {
      /* cross-origin embed — native render, no scripting */
    }
  }, [frameRef, side]);

  // Selecting a different component scrolls this frame to it.
  useEffect(() => {
    if (!paneOrigin) return focusIn(frameRef.current, focus);
    const send = () => {
      if (focus) frameRef.current?.contentWindow?.postMessage({ parity: "focus", selector: focus }, paneTarget(paneOrigin));
    };
    const on = (e: MessageEvent) => {
      const m = paneMessage(e, frameRef.current?.contentWindow, paneOrigin);
      if (m?.parity === "ready") send();
      if (m?.parity === "scroll") {
        onScrollRef.current(side, m.top, m.left);
        setScrollY(m.top);
      }
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [focus, frameRef, paneOrigin, side]);

  // Toggle the crosshair + hover outline inside the frame, and map a click to a
  // viewport point so the note card can float exactly over it.
  useEffect(() => {
    const frame = frameRef.current;
    let doc: Document | null = null;
    try {
      doc = frame?.contentDocument ?? null;
    } catch {
      return;
    }
    if (!doc) return;
    const STYLE_ID = "__parity_annotate";
    doc.getElementById(STYLE_ID)?.remove();
    if (!annotate) return;
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `* { cursor: crosshair !important; }
      *:hover { outline: 2px solid #A595FF !important; outline-offset: -1px; }`;
    doc.head.appendChild(style);
    const onClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = frame!.getBoundingClientRect();
      const target = e.target as Element;
      const sig = signatureOf(target, doc!);
      if (!sig) return;
      let match: ReturnType<typeof matchSignature> = null;
      let otherDoc: Document | null = null;
      try {
        otherDoc = otherRef.current?.contentDocument ?? null;
        if (otherDoc) match = matchSignature({ words: sig.words, imageKey: sig.imageKey, point: { x: e.clientX, y: e.clientY } }, otherDoc);
      } catch {
        /* other pane not scriptable */
      }
      const found = match && otherDoc?.querySelector(match.snapshot.selector);
      if (found) flash(found);
      const other = side === "prod" ? "cand" : "prod";
      const at = (snap: PairSnapshot, u: string): ElementSnapshot => ({ ...snap, url: u, viewport: { ...snap.viewport, scale } });
      const context: Pick["context"] = { [side]: at(sig.snapshot, url) };
      if (match) context[other] = at(match.snapshot, otherUrl);
      const resolved = resolve?.(target) ?? (side === "cand" && found ? resolve?.(found) ?? null : null);
      onPick({
        resolved,
        context,
        side,
        selector: sig.snapshot.selector,
        x: rect.left + e.clientX * scale,
        y: rect.top + e.clientY * scale,
        counterpart: match?.snapshot.selector ?? null,
        matchedBy: match?.by ?? null,
      });
    };
    doc.addEventListener("click", onClick, true);
    return () => {
      doc.getElementById(STYLE_ID)?.remove();
      doc.removeEventListener("click", onClick, true);
    };
  }, [annotate, frameRef, otherRef, otherUrl, url, onPick, resolve, scale, side]);

  return (
    <div
      ref={wrapRef}
      onPointerEnter={() => onEnter(side)}
      // overflow-hidden, not auto: the frame scrolls itself. With `auto`, the
      // fitted frame's height made a scrollbar appear, which narrowed the pane,
      // which shrank the scale, which removed the scrollbar — a resize loop
      // that shook both panes several times a second.
      className="relative flex min-w-0 flex-1 items-start justify-center overflow-hidden p-4"
    >
      {
        // A browser-window frame around the native embed of the real site.
        <div
          className="shrink-0 overflow-hidden rounded-xl border border-border bg-white shadow-sm dark:bg-neutral-900"
          style={{ width: w * scale }}
        >
          <div className="flex items-center gap-1.5 border-b border-border bg-muted px-2.5 py-1.5">
            <span className={`size-2 rounded-full ${side === "prod" ? "bg-chart-1" : "bg-chart-2"}`} />
            <span className="truncate font-mono text-xs text-muted-foreground">{hostOf(url)}</span>
            {sublabel && (
              <Badge variant="outline" className="shrink-0 text-xs text-muted-foreground">
                {sublabel}
              </Badge>
            )}
            {/* Above the frame, never in it: "prod" / "cand" left a person asking which site this was. */}
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{side === "prod" ? "Site atual" : "Site novo"}</span>
          </div>
          <div style={{ width: w * scale, height: (frameH || h) * scale }} className="relative overflow-hidden">
            <iframe
              ref={frameRef}
              src={frameSrc(url, device)}
              title={side}
              onLoad={wire}
              aria-label={`${side} · ${label}`}
              sandbox="allow-same-origin allow-scripts allow-forms allow-popups"
              style={{
                width: w,
                height: frameH || h,
                transform: `scale(${scale})`,
                transformOrigin: "top left",
                border: "0",
                background: "#fff",
              }}
            />
            {heat && (
              // The frame's width, so the capture (taken at the device width) lines up with the page; the offset is
              // the frame's scroll. It never takes a click: the site and Annotate are under it.
              <img
                src={heat.src}
                alt=""
                aria-hidden="true"
                data-testid="heatmap-overlay"
                draggable={false}
                className="pointer-events-none absolute left-0 max-w-none select-none"
                style={{ width: w * scale, top: -scrollY * scale, opacity: heat.opacity, mixBlendMode: "multiply" }}
              />
            )}
          </div>
        </div>
      }
    </div>
  );
}

/** The floating note card — fixed to the viewport, right where the click landed. */
function NoteCard({
  pick,
  onSubmit,
  onClose,
}: {
  pick: Pick;
  onSubmit: (text: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("");
  const W = 320;
  const left = Math.max(8, Math.min(pick.x - W / 2, window.innerWidth - W - 8));
  // Flip above the point when it would overflow the bottom.
  const below = pick.y + 150 < window.innerHeight;
  const top = below ? pick.y + 12 : pick.y - 162;

  return createPortal(
    <>
      {/* click-away catcher */}
      <div className="fixed inset-0 z-[60]" onClick={onClose} aria-hidden />
      {/* the point marker */}
      <div
        className="fixed z-[61] size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-special ring-2 ring-background"
        style={{ left: pick.x, top: pick.y }}
        aria-hidden
      />
      <div
        className="fixed z-[61] rounded-xl border border-border bg-popover p-3 shadow-lg"
        style={{ left, top, width: W }}
      >
        <div className="mb-2 flex items-center gap-2">
          <Badge variant="outline" className="border-special/40 text-xs text-special">
            {pick.side}
          </Badge>
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={pick.selector}>
            {pick.selector}
          </code>
          <button type="button" onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <XClose className="size-3.5" />
          </button>
        </div>
        <div className="mb-2 text-xs text-muted-foreground">
          {pick.counterpart ? (
            <>
              {pick.side === "prod" ? "cand" : "prod"} counterpart{" "}
              <span className={pick.matchedBy === "position" ? "text-tone-warn" : "text-tone-ok"}>
                {pick.matchedBy === "position" ? "guessed by position" : "matched by content"}
              </span>{" "}
              — highlighted
            </>
          ) : (
            <span className="text-tone-warn">no counterpart found on the other side — the agent will locate it</span>
          )}
          <div className="mt-0.5 truncate">
            {pick.resolved ? (
              <>component <span className="font-mono text-foreground">{pick.resolved.component}</span></>
            ) : (
              <span className="text-tone-warn">outside every known component</span>
            )}
          </div>
        </div>
        <textarea
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (draft.trim()) onSubmit(draft.trim());
            }
            if (e.key === "Escape") onClose();
          }}
          placeholder="What should change here? (becomes an instruction for the agent)"
          className="h-16 w-full resize-none rounded-lg border border-input bg-background p-2 text-sm outline-none focus:ring-2 focus:ring-ring/20"
        />
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="ghost" size="xs" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="brand"
            size="xs"
            disabled={!draft.trim()}
            title="Screenshot both sides and send the task to the run's inbox — the orchestrator picks it up"
            onClick={() => draft.trim() && onSubmit(draft.trim())}
          >
            Create task
          </Button>
        </div>
      </div>
    </>,
    document.body,
  );
}

export interface PairResult {
  prod: string | null;
  cand: string | null;
  by: "text" | "image" | "position" | null;
  /** Where the element on the starting side came from. */
  via?: "selector" | "name";
  error?: string;
}

function ComparePanesImpl({
  prodUrl,
  candUrl,
  candLabel,
  focusSelector = null,
  onNote,
  pairFrom = null,
  onPaired,
  pickSide = null,
  onPickElement,
  resolve,
  paneOrigin = null,
  page,
  component = false,
}: {
  paneOrigin?: string | null;
  /** The page both panes show: what the heatmap is looked up by, with the device. None = no heatmap (not a hub). */
  page?: string;
  /** The screen is about one component (opened from its card): the heatmap says it is the whole page's. */
  component?: boolean;
  prodUrl: string;
  candUrl: string;
  candLabel?: string;
  focusSelector?: string | null;
  onNote: (n: AnchoredNote) => void;
  /** Find this element on its side, its counterpart on the other, and show both.
   *  `name` is the fallback when the selector matches nothing plausible;
   *  `trust` (a person pinned it) skips the plausibility check. */
  pairFrom?: { side: Side; selector: string | null; name?: string; trust?: boolean } | null;
  onPaired?: (r: PairResult) => void;
  /** While set, a click on this side picks the element instead of opening a note. */
  pickSide?: Side | null;
  onPickElement?: (side: Side, r: PairResult) => void;
  /** Maps a clicked element to a plan component; shown on the note card and carried on the note. */
  resolve?: (el: Element) => Resolved | null;
}) {
  // The view choices live in the URL, not in this component: the side by side keys this component
  // by URL, so a page change remounts it, and `useState` here reset the viewport on every page pick.
  const narrow = window.innerWidth < 768;
  const [device, setDevice] = useUrlState("vp", oneOf(DEVICE_IDS, narrow ? "mobile" : "desktop"));
  // Bugs live at breakpoints between the presets (a grid that wraps at 1280
  // and not at 1440). The note records the real width; `parity section --task`
  // replays it exactly.
  const [width, setWidth] = useUrlState("w", WIDTH);
  // A phone shows one side at a time (switch with the prod/cand control); two 195px panes tell nothing.
  const [mode, setMode] = useUrlState("mode", oneOf(["compare", "single"] as const, narrow ? "single" : "compare"));
  const compare = mode === "compare";
  const setCompare = (on: boolean) => setMode(on ? "compare" : "single");
  const [single, setSingle] = useUrlState("side", oneOf(["cand", "prod"] as const, "cand"));
  // How someone likes to read two panes, not part of what a link shows.
  const [syncPref, setSyncPref] = useStoredState("parity.syncedScroll", oneOf(["on", "off"] as const, "on"));
  const synced = syncPref === "on";
  const [annotate, setAnnotate] = useState(false);
  // Off by default and not in the URL: it is a look at a past measurement, not part of what a link shows.
  const [heatOn, setHeatOn] = useState(false);
  const [heatOpacity, setHeatOpacity] = useState(0.6);
  const heatable = Boolean(page) && canShots();
  const heat = useHeatmap(heatOn && heatable, page, device, candUrl);
  const [expanded, setExpanded] = useState(false);
  const [pick, setPick] = useState<Pick | null>(null);

  const prodRef = useRef<HTMLIFrameElement>(null);
  const candRef = useRef<HTMLIFrameElement>(null);
  /** Which pane the pointer is over — only it drives synced scroll, so the
   *  mirrored frame's own scroll events don't bounce back (the ping-pong). */
  const driver = useRef<Side | null>(null);

  // Esc exits fullscreen (the note card handles its own Esc first).
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !pick && setExpanded(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, pick]);

  // Programmatic scrolls (pairing puts each element in view on its own) must
  // not be mirrored — the mirror would drag the other pane off its element.
  const quietUntil = useRef(0);
  const onScroll = useCallback(
    (from: Side, top: number, left: number) => {
      if (!synced || !compare || Date.now() < quietUntil.current) return;
      // The pane under the pointer is the driver; the other frame's scroll
      // events (from the mirror below) are ignored, so they can't bounce back.
      if (driver.current == null) driver.current = from;
      if (from !== driver.current) return;
      const other = from === "prod" ? candRef.current : prodRef.current;
      if (paneOrigin) return void other?.contentWindow?.postMessage({ parity: "scroll", top, left }, paneTarget(paneOrigin));
      try {
        other?.contentWindow?.scrollTo(left, top);
      } catch {
        /* cross-origin */
      }
    },
    [synced, compare, paneOrigin],
  );

  const handlePick = useCallback(
    (p: Pick) => {
      if (pickSide && p.side === pickSide && onPickElement) {
        onPickElement(p.side, {
          prod: p.side === "prod" ? p.selector : p.counterpart,
          cand: p.side === "cand" ? p.selector : p.counterpart,
          by: p.matchedBy,
        });
        return;
      }
      setPick(p);
    },
    [pickSide, onPickElement],
  );

  // Pair once both frames are loaded: the element on its side, then its
  // counterpart by the shared engine — the same code `parity pair` runs.
  useEffect(() => {
    if (!pairFrom) return;
    let tries = 0;
    const src = () => (pairFrom.side === "prod" ? prodRef : candRef).current?.contentDocument ?? null;
    const dst = () => (pairFrom.side === "prod" ? candRef : prodRef).current?.contentDocument ?? null;
    const holds: number[] = [];
    let warmed: "no" | "warming" | "yes" = "no";
    // Lazy sections (a VTEX footer) do not exist until scrolled to: walk both
    // frames to the bottom and back first — what `settlePage` does in the CLI
    // before it measures anything.
    const warm = async (docs: Document[]) => {
      warmed = "warming";
      await Promise.all(
        docs.map(async (d) => {
          const w = d.defaultView;
          if (!w) return;
          for (let y = 0; y < d.documentElement.scrollHeight; y += w.innerHeight * 0.8) {
            quietUntil.current = Date.now() + 1000;
            w.scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
            await new Promise((r) => setTimeout(r, 180));
          }
          w.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
        }),
      );
      warmed = "yes";
    };
    const t = window.setInterval(() => {
      tries += 1;
      try {
        let a = src() as Document;
        let b = dst() as Document;
        if (!a || !b || a.readyState !== "complete" || b.readyState !== "complete") return;
        if (warmed === "no") {
          void warm([a, b]);
          return;
        }
        if (warmed === "warming") return;
        // The capture's selector is a positional guess; take it only when it
        // matches something the size of a component, else go by the name.
        const plausible = (x: Element | null) => {
          if (!x) return false;
          if (pairFrom.trust) return true;
          const r = x.getBoundingClientRect();
          return r.width >= 40 && r.height >= 20 && r.height <= (a.defaultView?.innerHeight ?? 900) * 3;
        };
        let via: PairResult["via"] = "selector";
        let el: Element | null = pairFrom.selector ? a.querySelector(pairFrom.selector) : null;
        let flipped = false;
        if (!plausible(el)) {
          const byName = pairFrom.name ? findByName(pairFrom.name, a) : null;
          el = byName ? a.querySelector(byName) : null;
          via = "name";
          // Not on this side by name either: try the other side and pair back.
          if (!el && pairFrom.name) {
            const other = findByName(pairFrom.name, b);
            if (other) {
              [a, b] = [b, a];
              el = a.querySelector(other);
              flipped = true;
            }
          }
        }
        if (!el) {
          if (tries > 20) {
            window.clearInterval(t);
            onPaired?.({
              prod: null,
              cand: null,
              by: null,
              error: `could not find it on ${pairFrom.side} — neither the selector nor the name “${pairFrom.name ?? ""}” match`,
            });
          }
          return;
        }
        window.clearInterval(t);
        quietUntil.current = Date.now() + 1500;
        centerIn(el);
        flash(el, 0);
        const sig = signatureOf(el, a);
        // Same document offset on the other side, so a positional fallback lands near it.
        b.defaultView?.scrollTo(0, a.defaultView?.scrollY ?? 0);
        const r = el.getBoundingClientRect();
        let m = sig
          ? matchSignature(
              { words: sig.words, imageKey: sig.imageKey, size: sig.size, point: { x: r.left + r.width / 2, y: r.top + 20 } },
              b,
            )
          : null;
        // A named region (footer, header) is found by its name on the other
        // side too; that beats a text match that grabbed a much bigger box.
        const named = pairFrom.name ? findByName(pairFrom.name, b) : null;
        const namedEl = named ? b.querySelector(named) : null;
        if (namedEl) {
          const area = (x: Element) => {
            const q = x.getBoundingClientRect();
            return q.width * q.height;
          };
          const textEl = m ? b.querySelector(m.snapshot.selector) : null;
          if (!textEl || m?.by === "position" || area(textEl) > area(namedEl) * 2) {
            const snap = signatureOf(namedEl, b)?.snapshot;
            if (snap) m = { by: "text", snapshot: snap, ambiguous: 0 };
          }
        }
        const found = m ? b.querySelector(m.snapshot.selector) : null;
        if (found) {
          centerIn(found);
          flash(found, 0);
        }
        // Lazy sections keep loading after "complete" and push the element
        // down — a footer centred once ends up off-screen. Re-centre a few
        // times, and stop the moment the person scrolls or clicks themselves.
        let moved = false;
        const stop = () => {
          moved = true;
        };
        for (const doc of [a, b]) {
          doc.addEventListener("wheel", stop, { once: true, passive: true });
          doc.addEventListener("pointerdown", stop, { once: true });
          doc.addEventListener("keydown", stop, { once: true });
        }
        for (const ms of [400, 1200, 2500, 4500, 7000]) {
          holds.push(
            window.setTimeout(() => {
              if (moved) return;
              quietUntil.current = Date.now() + 800;
              centerIn(el);
              if (found) centerIn(found);
            }, ms),
          );
        }
        const mine = sig?.snapshot.selector ?? pairFrom.selector ?? null;
        const theirs = m?.snapshot.selector ?? null;
        const start = flipped ? (pairFrom.side === "prod" ? "cand" : "prod") : pairFrom.side;
        onPaired?.({
          prod: start === "prod" ? mine : theirs,
          cand: start === "cand" ? mine : theirs,
          by: m?.by ?? null,
          via,
          ...(m ? {} : { error: "no counterpart found on the other side" }),
        });
      } catch {
        /* a frame is mid-navigation; try again */
      }
    }, 1000);
    return () => {
      window.clearInterval(t);
      for (const h of holds) window.clearTimeout(h);
    };
  }, [pairFrom?.side, pairFrom?.selector, pairFrom?.name, pairFrom?.trust, device, width, prodUrl, candUrl, onPaired]);

  // No prod URL (a design-only migration): the candidate is the only site pane, and the toggles that
  // choose between sides have nothing to choose.
  const hasProd = Boolean(prodUrl);
  const showProd = hasProd && (compare || single === "prod");
  const showCand = !hasProd || compare || single === "cand";

  const seg =
    "flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm";

  return (
    <div
      className={
        expanded
          ? "fixed inset-0 z-50 flex flex-col overflow-hidden border-0 bg-card"
          : "flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card"
      }
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        {/* comparison mode */}
        {hasProd && <div className="flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
          <button type="button" className={seg} data-active={compare} onClick={() => setCompare(true)} title="Compare prod × candidate">
            <Columns03 className="size-3.5" /> Compare
          </button>
          <button type="button" className={seg} data-active={!compare} onClick={() => setCompare(false)} title="Single screen">
            <Square className="size-3.5" /> Single
          </button>
        </div>}

        {hasProd && !compare && (
          <Button variant="ghost" size="xs" onClick={() => setSingle(single === "cand" ? "prod" : "cand")}>
            <SwitchHorizontal01 className="size-3.5" />
            <span className="flex items-center gap-1.5">
              <span className={`size-2 rounded-full ${single === "prod" ? "bg-chart-1" : "bg-chart-2"}`} />
              {single}
            </span>
          </Button>
        )}

        {/* device */}
        <div className="flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
          {DEVICE_IDS.map((d) => {
            const { Icon, label } = DEVICES[d];
            return (
              <button
                key={d}
                type="button"
                title={`${label} · ${DEVICES[d].w}px`}
                className={seg}
                data-active={device === d && width === null}
                onClick={() => {
                  setDevice(d);
                  setWidth(null);
                }}
              >
                <Icon className="size-3.5" />
              </button>
            );
          })}
        </div>
        <label className="flex items-center gap-1 text-xs text-muted-foreground" title="Exact frame width (the device above still sets the user agent)">
          <input
            type="number"
            min={320}
            max={2560}
            step={10}
            placeholder={String(DEVICES[device].w)}
            value={width ?? ""}
            onChange={(e) => setWidth(e.target.value ? Number(e.target.value) : null)}
            className="h-6 w-16 rounded border border-input bg-background px-1.5 font-mono text-xs text-foreground outline-none focus:ring-2 focus:ring-ring/20"
          />
          px
        </label>

        <div className="ml-auto flex items-center gap-1.5">
          {compare && (
            <Button
              variant={synced ? "special" : "ghost"}
              size="xs"
              aria-pressed={synced}
              title={synced ? "Scrolling one pane scrolls the other — click to unlink" : "Panes scroll independently — click to link"}
              onClick={() => setSyncPref(synced ? "off" : "on")}
            >
              <Columns03 className="size-3.5" /> {synced ? "Synced scroll · on" : "Synced scroll · off"}
            </Button>
          )}
          {heatable && (
            <>
              {heat?.state === "ok" && (
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={Math.round(heatOpacity * 100)}
                  onChange={(e) => setHeatOpacity(Number(e.target.value) / 100)}
                  aria-label={S.side.heat.opacity}
                  className="h-1 w-20 accent-[#A595FF]"
                />
              )}
              <Button variant={heatOn ? "special" : "ghost"} size="xs" aria-pressed={heatOn} title={S.side.heat.tip} onClick={() => setHeatOn((v) => !v)}>
                <Thermometer01 className="size-3.5" /> {S.side.heat.button}
              </Button>
            </>
          )}
          <Button variant={annotate ? "special" : "ghost"} size="xs" disabled={Boolean(paneOrigin)} onClick={() => setAnnotate((a) => !a)}>
            <Cursor04 className="size-3.5" /> {annotate ? "Click an element…" : "Annotate"}
          </Button>
          <Button variant="ghost" size="icon-sm" title={expanded ? "Exit full screen (Esc)" : "Full screen"} onClick={() => setExpanded((e) => !e)}>
            {expanded ? <Minimize01 className="size-4" /> : <Maximize01 className="size-4" />}
          </Button>
        </div>
      </div>

      {paneOrigin && <p className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground">{S.side.annotateOff}</p>}
      {heat && (
        <HeatNote heat={heat} device={DEVICES[device].label} width={width} deviceWidth={DEVICES[device].w} prodShown={!showCand} component={component} />
      )}
      {/* Panes */}
      <div className="flex min-h-0 flex-1">
        {showProd && (
          <Pane
            side="prod"
            url={prodUrl}
            device={device}
            width={width}
            annotate={annotate || pickSide === "prod"}
            frameRef={prodRef}
            otherRef={candRef}
            otherUrl={candUrl}
            focus={focusSelector}
            onScroll={onScroll}
            onPick={handlePick}
            resolve={resolve}
            onEnter={(s) => {
              driver.current = s;
            }}
            paneOrigin={paneOrigin}
          />
        )}
        {hasProd && compare && <div className="w-px shrink-0 bg-border" />}
        {showCand && (
          <Pane
            side="cand"
            url={candUrl}
            device={device}
            width={width}
            annotate={annotate || pickSide === "cand"}
            sublabel={candLabel}
            heat={heat?.state === "ok" && width === null ? { src: heat.src, opacity: heatOpacity } : null}
            frameRef={candRef}
            otherRef={prodRef}
            otherUrl={prodUrl}
            focus={focusSelector}
            onScroll={onScroll}
            onPick={handlePick}
            resolve={resolve}
            onEnter={(s) => {
              driver.current = s;
            }}
            paneOrigin={paneOrigin}
          />
        )}
      </div>

      {pick && (
        <NoteCard
          pick={pick}
          onClose={() => setPick(null)}
          onSubmit={(text) => {
            onNote({
              side: pick.side,
              selector: pick.selector,
              text,
              device,
              counterpart: pick.counterpart,
              matchedBy: pick.matchedBy,
              context: pick.context,
              resolved: pick.resolved ?? null,
            });
            setPick(null);
          }}
        />
      )}
    </div>
  );
}

// Memoized so live status updates in the component list (which re-render the
// parent PageView on every event) don't re-render the panes — and reload the
// embedded site — when none of the compare props actually changed.
export const ComparePanes = memo(ComparePanesImpl);

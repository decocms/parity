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
  XClose,
} from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { checkEmbeddable } from "../lib/api.ts";

/** Logical device frames — fixed pixel sizes scaled to fit, à la Studio's preview. */
const DEVICES = {
  mobile: { w: 412, h: 823, label: "Mobile", Icon: Phone02 },
  tablet: { w: 1024, h: 1366, label: "Tablet", Icon: Tablet01 },
  desktop: { w: 1280, h: 800, label: "Desktop", Icon: Monitor04 },
} as const;
type Device = keyof typeof DEVICES;
type Side = "prod" | "cand";

export interface AnchoredNote {
  side: Side;
  selector: string;
  text: string;
}

/** Where a click landed, in viewport coordinates, plus what it hit. */
interface Pick {
  side: Side;
  selector: string;
  x: number;
  y: number;
}

/** Absolute URLs go through the cockpit's `/proxy` (strips X-Frame-Options/CSP,
 *  serves same-origin so annotate + scroll-sync keep working); relative paths
 *  (the bundled samples) load directly. */
// Embed the URL directly when the site allows it (deco storefronts list
// localhost in their CSP `frame-ancestors`): it renders natively and stays
// navigable. For sites that refuse framing, fall back to the proxy (strips the
// headers so at least the shell renders). Direct embed is cross-origin so it
// can't be scripted — annotate + synced scroll only work on same-origin frames
// (the sample pages, or a proxied frame).
type FrameMode = "embed" | "proxy";
function frameSrc(url: string, mode: FrameMode): string {
  if (/^https?:\/\//.test(url) && mode === "proxy") return `/proxy?url=${encodeURIComponent(url)}`;
  return url;
}

/** Host shown in each frame's chrome bar. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^\//, "");
  }
}

/** A short CSS-ish breadcrumb for a clicked element — what the note is anchored to. */
function describe(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  for (let depth = 0; node && depth < 3; depth++) {
    let seg = node.tagName.toLowerCase();
    if (node.id) seg += `#${node.id}`;
    else if (typeof node.className === "string" && node.className.trim()) {
      seg += `.${node.className.trim().split(/\s+/).join(".")}`;
    }
    parts.unshift(seg);
    node = node.parentElement;
  }
  return parts.join(" > ");
}

interface PaneProps {
  side: Side;
  url: string;
  device: Device;
  annotate: boolean;
  /** Extra context shown in the chrome bar (e.g. the target stack on the cand). */
  sublabel?: string;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  focus: string | null;
  onScroll: (from: Side, top: number, left: number) => void;
  onPick: (pick: Pick) => void;
  onEnter: (side: Side) => void;
}

/** Scroll a proxied (same-origin) frame to a component's selector and flash it. */
function focusIn(frame: HTMLIFrameElement | null, selector: string | null) {
  if (!frame || !selector) return;
  try {
    const el = frame.contentDocument?.querySelector<HTMLElement>(selector);
    if (!el) return;
    el.scrollIntoView({ block: "start" });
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

function Pane({ side, url, device, annotate, sublabel, frameRef, focus, onScroll, onPick, onEnter }: PaneProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [frameH, setFrameH] = useState(0); // logical iframe height (fills the pane)
  const [mode, setMode] = useState<FrameMode>("embed");
  const { w, h, label } = DEVICES[device];

  // Pick embed vs proxy per URL: embed if the site allows framing, else proxy.
  useEffect(() => {
    let ok = true;
    if (/^https?:\/\//.test(url)) {
      checkEmbeddable(url).then((embed) => {
        if (ok) setMode(embed ? "embed" : "proxy");
      });
    } else {
      setMode("embed");
    }
    return () => {
      ok = false;
    };
  }, [url]);

  // Scale to fit the device WIDTH, then stretch the logical height so the frame
  // fills the pane vertically (shows more of the page) instead of a short box
  // centered in empty space.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => {
      const availW = wrap.clientWidth - 32;
      const availH = wrap.clientHeight - 32 - 30; // padding + chrome bar
      const s = Math.max(0.1, Math.min(availW / w, 1));
      setScale(s);
      setFrameH(Math.max(h, availH / s)); // never shorter than the device height
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [w, h]);

  // Same-origin frames (sample pages / a same-origin candidate) unlock synced
  // scroll + focus. A cross-origin real site renders and navigates natively but
  // can't be scripted — degrade silently, never hide the frame.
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
      win?.addEventListener("scroll", () => onScroll(side, win.scrollY, win.scrollX), { passive: true });
      focusIn(frame, focus);
    } catch {
      /* cross-origin embed — native render, no scripting */
    }
  }, [frameRef, onScroll, side, focus]);

  // Selecting a different component scrolls this frame to it.
  useEffect(() => {
    focusIn(frameRef.current, focus);
  }, [focus, frameRef]);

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
      onPick({
        side,
        selector: describe(e.target as Element),
        x: rect.left + e.clientX * scale,
        y: rect.top + e.clientY * scale,
      });
    };
    doc.addEventListener("click", onClick, true);
    return () => {
      doc.getElementById(STYLE_ID)?.remove();
      doc.removeEventListener("click", onClick, true);
    };
  }, [annotate, frameRef, onPick, scale, side]);

  return (
    <div
      ref={wrapRef}
      onPointerEnter={() => onEnter(side)}
      className="relative flex min-w-0 flex-1 items-start justify-center overflow-auto p-4"
    >
      {
        // A browser-window frame around the native embed of the real site.
        <div
          className="shrink-0 overflow-hidden rounded-xl border border-border bg-white shadow-sm dark:bg-neutral-900"
          style={{ width: w * scale }}
        >
          <div className="flex items-center gap-1.5 border-b border-border bg-muted px-2.5 py-1.5">
            <span className={`size-2 rounded-full ${side === "prod" ? "bg-chart-1" : "bg-chart-2"}`} />
            <span className="truncate font-mono text-[11px] text-muted-foreground">{hostOf(url)}</span>
            {sublabel && (
              <Badge variant="outline" className="shrink-0 text-[9px] text-muted-foreground">
                {sublabel}
              </Badge>
            )}
            {mode === "proxy" && (
              <span className="rounded bg-muted-foreground/15 px-1 text-[9px] uppercase tracking-wide text-muted-foreground">
                proxied
              </span>
            )}
            <span className="ml-auto text-[10px] uppercase tracking-wide text-muted-foreground/70">{side}</span>
          </div>
          <div style={{ width: w * scale, height: (frameH || h) * scale }} className="overflow-hidden">
            <iframe
              ref={frameRef}
              src={frameSrc(url, mode)}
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
          <Badge variant="outline" className="border-special/40 text-[10px] text-special">
            {pick.side}
          </Badge>
          <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
            {pick.selector}
          </code>
          <button type="button" onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <XClose className="size-3.5" />
          </button>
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
          <Button variant="brand" size="xs" onClick={() => draft.trim() && onSubmit(draft.trim())}>
            Add note
          </Button>
        </div>
      </div>
    </>,
    document.body,
  );
}

function ComparePanesImpl({
  prodUrl,
  candUrl,
  candLabel,
  focusSelector = null,
  onNote,
}: {
  prodUrl: string;
  candUrl: string;
  candLabel?: string;
  focusSelector?: string | null;
  onNote: (n: AnchoredNote) => void;
}) {
  const [device, setDevice] = useState<Device>("desktop");
  const [compare, setCompare] = useState(true);
  const [single, setSingle] = useState<Side>("cand");
  const [synced, setSynced] = useState(true);
  const [annotate, setAnnotate] = useState(false);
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

  const onScroll = useCallback(
    (from: Side, top: number, left: number) => {
      if (!synced || !compare) return;
      // The pane under the pointer is the driver; the other frame's scroll
      // events (from the mirror below) are ignored, so they can't bounce back.
      if (driver.current == null) driver.current = from;
      if (from !== driver.current) return;
      const other = from === "prod" ? candRef.current : prodRef.current;
      try {
        other?.contentWindow?.scrollTo(left, top);
      } catch {
        /* cross-origin */
      }
    },
    [synced, compare],
  );

  const showProd = compare || single === "prod";
  const showCand = compare || single === "cand";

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
        <div className="flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
          <button type="button" className={seg} data-active={compare} onClick={() => setCompare(true)} title="Compare prod × candidate">
            <Columns03 className="size-3.5" /> Compare
          </button>
          <button type="button" className={seg} data-active={!compare} onClick={() => setCompare(false)} title="Single screen">
            <Square className="size-3.5" /> Single
          </button>
        </div>

        {!compare && (
          <Button variant="ghost" size="xs" onClick={() => setSingle((s) => (s === "cand" ? "prod" : "cand"))}>
            <SwitchHorizontal01 className="size-3.5" />
            <span className="flex items-center gap-1.5">
              <span className={`size-2 rounded-full ${single === "prod" ? "bg-chart-1" : "bg-chart-2"}`} />
              {single}
            </span>
          </Button>
        )}

        {/* device */}
        <div className="flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
          {(Object.keys(DEVICES) as Device[]).map((d) => {
            const { Icon, label } = DEVICES[d];
            return (
              <button key={d} type="button" title={label} className={seg} data-active={device === d} onClick={() => setDevice(d)}>
                <Icon className="size-3.5" />
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          {compare && (
            <Button variant={synced ? "secondary" : "ghost"} size="xs" onClick={() => setSynced((s) => !s)}>
              <Columns03 className="size-3.5" /> Synced scroll
            </Button>
          )}
          <Button variant={annotate ? "special" : "ghost"} size="xs" onClick={() => setAnnotate((a) => !a)}>
            <Cursor04 className="size-3.5" /> {annotate ? "Click an element…" : "Annotate"}
          </Button>
          <Button variant="ghost" size="icon-sm" title={expanded ? "Exit full screen (Esc)" : "Full screen"} onClick={() => setExpanded((e) => !e)}>
            {expanded ? <Minimize01 className="size-4" /> : <Maximize01 className="size-4" />}
          </Button>
        </div>
      </div>

      {/* Panes */}
      <div className="flex min-h-0 flex-1">
        {showProd && (
          <Pane
            side="prod"
            url={prodUrl}
            device={device}
            annotate={annotate}
            frameRef={prodRef}
            focus={focusSelector}
            onScroll={onScroll}
            onPick={setPick}
            onEnter={(s) => {
              driver.current = s;
            }}
          />
        )}
        {compare && <div className="w-px shrink-0 bg-border" />}
        {showCand && (
          <Pane
            side="cand"
            url={candUrl}
            device={device}
            annotate={annotate}
            sublabel={candLabel}
            frameRef={candRef}
            focus={focusSelector}
            onScroll={onScroll}
            onPick={setPick}
            onEnter={(s) => {
              driver.current = s;
            }}
          />
        )}
      </div>

      {pick && (
        <NoteCard
          pick={pick}
          onClose={() => setPick(null)}
          onSubmit={(text) => {
            onNote({ side: pick.side, selector: pick.selector, text });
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

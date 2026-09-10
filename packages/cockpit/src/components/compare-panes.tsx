import { useCallback, useEffect, useRef, useState } from "react";
import { Columns03, Cursor04, Monitor04, Phone02, Tablet01 } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";

/** Logical device frames — fixed pixel sizes scaled to fit, à la Studio's preview. */
const DEVICES = {
  mobile: { w: 412, h: 823, label: "Mobile", Icon: Phone02 },
  tablet: { w: 1024, h: 1366, label: "Tablet", Icon: Tablet01 },
  desktop: { w: 1280, h: 800, label: "Desktop", Icon: Monitor04 },
} as const;
type Device = keyof typeof DEVICES;

export interface AnchoredNote {
  side: "prod" | "cand";
  selector: string;
  text: string;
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
  side: "prod" | "cand";
  url: string;
  device: Device;
  annotate: boolean;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  onScroll: (from: "prod" | "cand", top: number, left: number) => void;
  onPick: (side: "prod" | "cand", selector: string, x: number, y: number) => void;
}

function Pane({ side, url, device, annotate, frameRef, onScroll, onPick }: PaneProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [error, setError] = useState(false);
  const { w, h, Icon, label } = DEVICES[device];

  // Fit the logical frame to the available width; height scrolls inside.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => {
      setScale(Math.min(1, (wrap.clientWidth - 24) / w));
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [w]);

  // Same-origin frames let us read scroll + wire click-to-annotate directly.
  // A cross-origin (proxied) site throws on contentDocument — caught and shown.
  const wire = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let doc: Document | null = null;
    try {
      doc = frame.contentDocument;
    } catch {
      setError(true);
      return;
    }
    if (!doc) return;
    setError(false);
    const win = frame.contentWindow;
    win?.addEventListener("scroll", () => onScroll(side, win.scrollY, win.scrollX), {
      passive: true,
    });
  }, [frameRef, onScroll, side]);

  // Toggle the crosshair + hover outline inside the frame as annotate flips.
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
      const target = e.target as Element;
      const r = target.getBoundingClientRect();
      onPick(side, describe(target), (r.left + r.width / 2) * scale, r.top * scale);
    };
    doc.addEventListener("click", onClick, true);
    return () => {
      doc.getElementById(STYLE_ID)?.remove();
      doc.removeEventListener("click", onClick, true);
    };
  }, [annotate, frameRef, onPick, scale, side]);

  return (
    <div ref={wrapRef} className="relative flex min-w-0 flex-1 justify-center overflow-auto p-3">
      {error ? (
        <div className="flex h-full items-center justify-center px-6 text-center font-mono text-xs text-muted-foreground">
          {side} frame is cross-origin — needs the parity proxy to render here.
        </div>
      ) : (
        <div style={{ width: w * scale, height: h * scale }} className="shrink-0">
          <iframe
            ref={frameRef}
            src={url}
            title={side}
            onLoad={wire}
            aria-label={`${side} · ${label}`}
            sandbox="allow-same-origin allow-scripts"
            style={{
              width: w,
              height: h,
              transform: `scale(${scale})`,
              transformOrigin: "top left",
              border: "0",
              background: "#fff",
              borderRadius: 8,
            }}
          />
        </div>
      )}
    </div>
  );
}

export function ComparePanes({
  prodUrl,
  candUrl,
  onNote,
}: {
  prodUrl: string;
  candUrl: string;
  onNote: (n: AnchoredNote) => void;
}) {
  const [device, setDevice] = useState<Device>("desktop");
  const [synced, setSynced] = useState(true);
  const [annotate, setAnnotate] = useState(false);
  const [bubble, setBubble] = useState<{ side: "prod" | "cand"; selector: string; x: number; y: number } | null>(null);
  const [draft, setDraft] = useState("");

  const prodRef = useRef<HTMLIFrameElement>(null);
  const candRef = useRef<HTMLIFrameElement>(null);
  const echo = useRef(false);

  const onScroll = useCallback(
    (from: "prod" | "cand", top: number, left: number) => {
      if (!synced || echo.current) return;
      echo.current = true;
      const other = from === "prod" ? candRef.current : prodRef.current;
      try {
        other?.contentWindow?.scrollTo(left, top);
      } catch {
        /* cross-origin */
      }
      requestAnimationFrame(() => {
        echo.current = false;
      });
    },
    [synced],
  );

  const onPick = useCallback(
    (side: "prod" | "cand", selector: string, x: number, y: number) => {
      setBubble({ side, selector, x, y });
      setDraft("");
    },
    [],
  );

  function submitNote() {
    if (bubble && draft.trim()) onNote({ side: bubble.side, selector: bubble.selector, text: draft.trim() });
    setBubble(null);
    setDraft("");
  }

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card">
      {/* Toolbar */}
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="size-2 rounded-full bg-chart-1" /> prod
        </span>
        <div className="mx-1 flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
          {(Object.keys(DEVICES) as Device[]).map((d) => {
            const { Icon, label } = DEVICES[d];
            return (
              <button
                key={d}
                type="button"
                title={label}
                onClick={() => setDevice(d)}
                data-active={device === d}
                className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm"
              >
                <Icon className="size-3.5" />
              </button>
            );
          })}
        </div>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          cand <span className="size-2 rounded-full bg-chart-2" />
        </span>

        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant={synced ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setSynced((s) => !s)}
          >
            <Columns03 className="size-3.5" /> Synced scroll
          </Button>
          <Button
            variant={annotate ? "special" : "ghost"}
            size="xs"
            onClick={() => setAnnotate((a) => !a)}
          >
            <Cursor04 className="size-3.5" /> {annotate ? "Click an element…" : "Annotate"}
          </Button>
        </div>
      </div>

      {/* Panes */}
      <div className="relative flex min-h-0 flex-1">
        <Pane
          side="prod"
          url={prodUrl}
          device={device}
          annotate={annotate}
          frameRef={prodRef}
          onScroll={onScroll}
          onPick={onPick}
        />
        <div className="w-px shrink-0 bg-border" />
        <Pane
          side="cand"
          url={candUrl}
          device={device}
          annotate={annotate}
          frameRef={candRef}
          onScroll={onScroll}
          onPick={onPick}
        />

        {/* Annotation bubble, anchored near the clicked element */}
        {bubble && (
          <div
            className="absolute z-50 w-80 rounded-xl border border-border bg-popover p-3 shadow-lg"
            style={{
              left: Math.min(bubble.x + (bubble.side === "cand" ? window.innerWidth / 2 : 0), 9999),
              top: bubble.y + 52,
            }}
          >
            <div className="mb-2 flex items-center gap-2">
              <Badge variant="outline" className="border-special/40 text-[10px] text-special">
                {bubble.side}
              </Badge>
              <code className="truncate font-mono text-[11px] text-muted-foreground">
                {bubble.selector}
              </code>
            </div>
            <textarea
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitNote();
                }
                if (e.key === "Escape") setBubble(null);
              }}
              placeholder="What should change here? (becomes an instruction for the agent)"
              className="h-16 w-full resize-none rounded-lg border border-input bg-background p-2 text-sm outline-none focus:ring-2 focus:ring-ring/20"
            />
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="ghost" size="xs" onClick={() => setBubble(null)}>
                Cancel
              </Button>
              <Button variant="brand" size="xs" onClick={submitNote}>
                Send to agent
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

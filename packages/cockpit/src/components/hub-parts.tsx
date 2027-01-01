import { type ReactNode, createContext, useEffect, useRef, useState } from "react";
import type { RoundStep, PhaseStep } from "../lib/hub.ts";
import { S, type Tone } from "../lib/strings.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip.tsx";

// Whole class names, so Tailwind sees them. Text uses the `tone-*` pair (styles.css), measured at
// >= 4.5:1 in both modes; the fill colours (`success`, `chart-1`) are not.
const CHIP: Record<Tone, string> = {
  ok: "border-tone-ok/40 text-tone-ok",
  bad: "border-tone-bad/40 text-tone-bad",
  warn: "border-tone-warn/45 text-tone-warn",
  info: "border-tone-info/40 text-tone-info",
  neutral: "border-border text-muted-foreground",
};

/** The one status chip: dot + word + tone. Run state, card state and milestone flags all use it. */
export function StatusChip({ tone, children, dot, className = "", title, toneClass }: { tone: Tone; children: ReactNode; dot?: ReactNode; className?: string; title?: string; toneClass?: string }) {
  return (
    <span title={title} className={`inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 text-xs font-medium ${toneClass ?? CHIP[tone]} ${className}`}>
      {dot ?? <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

/** A label with a dotted underline that explains itself on hover and on keyboard focus. */
export function Tip({ tip, children }: { tip: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-4">{children}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64 text-xs">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** A segmented bar: each segment has a label, count and colour; the legend says what the colours are. */
export function SplitBar({ segments, total }: { segments: Array<{ label: string; n: number; cls: string }>; total: number }) {
  return (
    <div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={segments.map((s) => `${s.n} ${s.label}`).join(", ")}>
        {segments.map((s) => (
          <div key={s.label} className={`${s.cls} transition-[width] duration-300 ease-out`} style={{ width: `${total ? (s.n / total) * 100 : 0}%` }} title={`${s.n} ${s.label}`} />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {segments.map((s) => (
          <span key={s.label} className="flex items-center gap-1">
            <span className={`size-2 rounded-full ${s.cls}`} />
            <span className="font-mono text-foreground">{s.n}</span> {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** In the place of a control that only an administrator has: the reason, where the button would be. */
export const ReadOnlyNote = () => <p className="text-xs text-muted-foreground" data-testid="read-only">{S.auth.readOnly}</p>;

/**
 * <details> has no light dismiss: close it on Escape (focus back on the summary) and on a press
 * outside, or it stays open over the page and a click there lands on one of its links.
 */
export function useDetailsDismiss() {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (ev: Event) => {
      const d = ref.current;
      if (!d?.open) return;
      if (ev instanceof KeyboardEvent ? ev.key === "Escape" : !d.contains(ev.target as Node)) {
        d.open = false;
        if (ev instanceof KeyboardEvent) d.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => {
      document.removeEventListener("keydown", close);
      document.removeEventListener("pointerdown", close);
    };
  }, []);
  return ref;
}

/** Ref callback for a `.hscroll` row: marks which edge still has content past it. */
export const hscroll = (el: HTMLElement | null) => {
  if (!el) return;
  const upd = () => {
    const l = el.scrollLeft > 2;
    const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    el.dataset.fade = `${l ? "l" : ""}${r ? "r" : ""}`;
  };
  upd();
  el.addEventListener("scroll", upd, { passive: true });
  const ro = new ResizeObserver(upd);
  ro.observe(el);
  return () => {
    el.removeEventListener("scroll", upd);
    ro.disconnect();
  };
};

const stepCls: Record<string, string> = {
  current: "border-brand bg-brand/15 text-foreground font-semibold",
  done: "border-tone-ok/40 bg-success/10 text-tone-ok",
  skipped: "border-dashed border-border text-muted-foreground line-through",
  upcoming: "border-border text-muted-foreground",
};

/** Horizontal stepper that scrolls on a phone and keeps the current step in view. */
export function Stepper({ steps, nowrap }: { steps: Array<PhaseStep | RoundStep>; nowrap?: boolean }) {
  const rowRef = useRef<HTMLOListElement | null>(null);
  const current = steps.find((s) => s.state === "current")?.id;
  // Center the current step by scrolling the ROW only, and only when the step changes. Not
  // `scrollIntoView`: it also scrolls the page vertically to reach the row, and an inline ref
  // re-runs on every render — with the overview polling, the page jumped back up while reading.
  useEffect(() => {
    const row = rowRef.current;
    const el = row?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!row || !el) return;
    const r = row.getBoundingClientRect();
    const e = el.getBoundingClientRect();
    row.scrollLeft += e.left - r.left - (r.width - e.width) / 2;
  }, [current]);
  return (
    <ol
      ref={(el) => {
        rowRef.current = el;
        hscroll(el);
      }}
      className={`hscroll flex gap-1.5 ${nowrap ? "" : "md:flex-wrap"}`}
      aria-label="steps"
    >
      {steps.map((s, i) => (
        <li
          key={s.id}
          aria-current={s.state === "current" ? "step" : undefined}
          className={`flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors duration-300 ${stepCls[s.state]} ${s.state === "current" ? "chip-sweep" : ""}`}
        >
          <span className="font-mono text-xs opacity-60">{i + 1}</span>
          {s.label}
          {s.state === "done" && <span aria-hidden>✓</span>}
        </li>
      ))}
    </ol>
  );
}

/** What the web hub adds to an empty screen: what fills it, after which step, the step now (hub-empty.tsx). */
export const EmptyNote = createContext<{ board?: ReactNode; openCards?: ReactNode; tasks?: ReactNode }>({});

export function Section({ title, right, children, id }: { title: string; right?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section id={id} className="rounded-xl border border-border bg-card">
      {/* Wraps: controls beside a title on a phone squeezed it into one letter per line. */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <h3 className="shrink-0 text-sm font-semibold">{title}</h3>
        {right && <div className="ml-auto text-xs text-muted-foreground">{right}</div>}
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

export const Empty = ({ children }: { children: ReactNode }) => <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>;

/** A read that failed. Never `Empty`: "there is nothing" is a reading, and this is the lack of one. */
export const ReadFailed = () => <p role="alert" className="py-6 text-center text-sm text-tone-bad">{S.read.failed}</p>;

const reduced = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The run's pulse. RUNNING (or an agent at work on a waiting run) rings green; WAITING breathes
 * amber; PAUSED is a still amber and STOPPED a still red, so "alive" never reads as "stuck".
 */
export function StatusDot({ status, active, size = "size-2.5" }: { status: string; active?: boolean; size?: string }) {
  const live = status === "running" || (active && (status === "waiting" || status === "no-events"));
  if (live)
    return (
      <span className={`relative inline-flex shrink-0 ${size}`}>
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60" />
        <span className={`relative inline-flex ${size} rounded-full bg-success`} />
      </span>
    );
  const cls = status === "waiting" ? "bg-warning dot-breathe" : status === "paused" ? "bg-warning" : status === "stopped" ? "bg-destructive" : "bg-muted-foreground";
  return <span className={`inline-flex shrink-0 rounded-full ${size} ${cls}`} />;
}

/** A number that eases to its new value (350 ms) instead of jumping. */
export function Num({ value, fmt }: { value: number; fmt?: (n: number) => string }) {
  const [v, setV] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    if (reduced() || from.current === value) {
      from.current = value;
      setV(value);
      return;
    }
    const a = from.current;
    const t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 350);
      from.current = a + (value - a) * (1 - (1 - k) ** 3);
      setV(from.current);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{fmt ? fmt(v) : Math.round(v)}</>;
}

/** `42s`, `3m 05s`, `2h 10m` since `iso`; re-renders itself every second, nothing around it does. */
export function Elapsed({ since }: { since: string | null | undefined }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!since) return <>—</>;
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  if (s < 60) return <>{s}s</>;
  if (s < 3600) return <>{Math.floor(s / 60)}m {String(s % 60).padStart(2, "0")}s</>;
  return <>{Math.floor(s / 3600)}h {Math.floor((s % 3600) / 60)}m</>;
}

/** Keys that showed up after the first non-empty render: only those animate in, not the whole initial list. */
export function useFresh(keys: string[]): Set<string> {
  const seen = useRef<Set<string> | null>(null);
  const fresh = new Set<string>();
  if (seen.current === null) {
    if (keys.length) seen.current = new Set(keys);
  } else {
    for (const k of keys) if (!seen.current.has(k)) fresh.add(k);
  }
  useEffect(() => {
    if (seen.current) for (const k of keys) seen.current.add(k);
  });
  return fresh;
}

/** Placeholder blocks while the first read is in flight (never a blank screen). */
export function Skeleton({ className = "h-24" }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden />;
}

import type { ReactNode } from "react";
import type { RoundStep, PhaseStep } from "../lib/hub.ts";

/** A segmented bar: each segment has a label, count and colour; the legend says what the colours are. */
export function SplitBar({ segments, total }: { segments: Array<{ label: string; n: number; cls: string }>; total: number }) {
  return (
    <div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={segments.map((s) => `${s.n} ${s.label}`).join(", ")}>
        {segments.map((s) => (
          <div key={s.label} className={s.cls} style={{ width: `${total ? (s.n / total) * 100 : 0}%` }} title={`${s.n} ${s.label}`} />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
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

const stepCls: Record<string, string> = {
  current: "border-brand bg-brand/15 text-foreground font-semibold",
  done: "border-success/40 bg-success/10 text-success",
  skipped: "border-dashed border-border text-muted-foreground/60 line-through",
  upcoming: "border-border text-muted-foreground",
};

/** Horizontal stepper that scrolls on a phone and keeps the current step in view. */
export function Stepper({ steps }: { steps: Array<PhaseStep | RoundStep> }) {
  return (
    <ol className="flex gap-1.5 overflow-x-auto pb-1 md:flex-wrap" aria-label="steps">
      {steps.map((s, i) => (
        <li
          key={s.id}
          ref={(el) => {
            if (el && s.state === "current") el.scrollIntoView({ inline: "center", block: "nearest" });
          }}
          aria-current={s.state === "current" ? "step" : undefined}
          className={`flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] ${stepCls[s.state]}`}
        >
          <span className="font-mono text-[9px] opacity-60">{i + 1}</span>
          {s.label}
          {s.state === "done" && <span aria-hidden>✓</span>}
        </li>
      ))}
    </ol>
  );
}

export function Section({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-border bg-card">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {right && <div className="ml-auto text-xs text-muted-foreground">{right}</div>}
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

export const Empty = ({ children }: { children: ReactNode }) => <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>;

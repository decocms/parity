import { useEffect, useRef, useState } from "react";
import { CheckCircle, XCircle } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import {
  type TaskDetail,
  type TaskSnapshot,
  type TaskStatus,
  type TaskSummary,
  loadTask,
  loadTasks,
  type PrPlan,
  loadPrPlan,
  openPr,
  retryTask,
  stopTask,
} from "../lib/api.ts";
import { Panel } from "./panel.tsx";

const STATUS_TONE: Record<TaskStatus, string> = {
  capturing: "text-special border-special/40",
  running: "text-special border-special/40",
  stalled: "text-warning border-warning/40",
  done: "text-success border-success/40",
  failed: "text-destructive border-destructive/40",
};

const live = (s: TaskStatus) => s === "capturing" || s === "running";

function StatusBadge({ status }: { status: TaskStatus }) {
  return (
    <Badge variant="outline" className={`gap-1.5 text-[10px] ${STATUS_TONE[status]}`}>
      {live(status) && <span className="size-1.5 animate-pulse rounded-full bg-current" />}
      {status}
    </Badge>
  );
}

type StepState = "todo" | "active" | "done" | "failed";

function StepDot({ state }: { state: StepState }) {
  if (state === "done") return <CheckCircle className="size-4 text-success" />;
  if (state === "failed") return <XCircle className="size-4 text-destructive" />;
  if (state === "active") return <Spinner size="xs" />;
  return <span className="size-2 rounded-full bg-muted-foreground/40" />;
}

type StepKey = "capture" | "orchestrator" | "result" | string; // string = an agent's dispatch id

interface StepItem {
  key: StepKey;
  label: string;
  sub?: string;
  state: StepState;
}

/**
 * Capture → orchestrator → each agent it dispatched, in order → result. The
 * agents are not a fixed list: the stepper shows what the orchestrator actually
 * chose, so a run that skipped QA shows no QA step instead of a green one.
 */
/** How long an agent ran — "still running" counts from its start. */
function took(from?: string, to?: string): string | null {
  if (!from) return null;
  const ms = (to ? Date.parse(to) : Date.now()) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const m = Math.round(ms / 60_000);
  return m >= 1 ? `${m} min${to ? "" : "…"}` : `${Math.round(ms / 1000)}s${to ? "" : "…"}`;
}

function stepsOf(d: TaskDetail): StepItem[] {
  const ended = d.status === "done" || d.status === "failed";
  const steps: StepItem[] = [
    {
      key: "capture",
      label: "Capture",
      sub: d.task.captureError ? "partial" : undefined,
      state: d.status === "capturing" ? "active" : d.task.captureError ? "failed" : "done",
    },
    {
      key: "orchestrator",
      label: "Orchestrator",
      sub: d.model?.replace(/^claude-/, ""),
      state: d.status === "capturing" ? "todo" : ended ? (d.status === "done" ? "done" : "failed") : "active",
    },
    ...d.agents.map((a) => ({
      key: a.id,
      label: a.type,
      sub: [took(a.startedAt, a.endedAt), a.model?.replace(/^claude-/, ""), a.description].filter(Boolean).join(" · "),
      state: (a.status === "running" ? (ended ? "failed" : "active") : a.status) as StepState,
    })),
  ];
  const qaRan = d.agents.some((a) => a.type === "qa");
  if (ended) {
    steps.push({
      key: "result",
      label: qaRan ? "Result" : "Result · QA not run",
      state: d.status === "done" && qaRan ? "done" : "failed",
    });
  }
  return steps;
}

function Stepper({ d, sel, onSel }: { d: TaskDetail; sel: StepKey | null; onSel: (k: StepKey | null) => void }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-1 gap-y-1.5 px-2 py-2">
      {stepsOf(d).map((s, i) => (
        <li key={s.key} className="flex items-center gap-1">
          {i > 0 && <span className="h-px w-3 bg-border" />}
          <button
            type="button"
            onClick={() => onSel(sel === s.key ? null : s.key)}
            data-active={sel === s.key}
            title="Show what this step did"
            className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-muted data-[active=true]:bg-muted data-[active=true]:ring-1 data-[active=true]:ring-border"
          >
            <StepDot state={s.state} />
            <span className="flex min-w-0 flex-col leading-tight">
              <span className={`text-xs ${s.state === "todo" ? "text-muted-foreground" : "text-foreground"}`}>
                {s.label}
              </span>
              {s.sub && <span className="max-w-44 truncate text-[10px] text-muted-foreground">{s.sub}</span>}
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

const pretty = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** What one step did — and, when it failed, the words that say why. */
function StepDetail({ d, sel }: { d: TaskDetail; sel: StepKey }) {
  const box = "max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-[11px]";
  const row = (k: string, v: React.ReactNode) =>
    v ? (
      <div className="flex gap-2 text-[11px]">
        <span className="w-24 shrink-0 text-muted-foreground">{k}</span>
        <span className="min-w-0 break-words">{v}</span>
      </div>
    ) : null;
  let body: React.ReactNode;
  if (sel === "capture") {
    body = (
      <>
        {row("prod shot", d.task.shots.prod ? "captured" : "missing")}
        {row("cand shot", d.task.shots.cand ? "captured" : "missing")}
        {row("counterpart", d.task.counterpart ? `found by ${d.task.matchedBy}` : "not found")}
        {row("worktree", d.task.worktree)}
        {row("cut from", d.task.base && `${d.task.base.ref} ${d.task.base.sha.slice(0, 10)}`)}
        {d.task.captureError && <pre className={`${box} text-warning`}>{d.task.captureError}</pre>}
      </>
    );
  } else if (sel === "orchestrator" || sel === "result") {
    body = (
      <>
        {row("model", d.model)}
        {row("status", d.status)}
        {row("exit", d.exit !== null ? String(d.exit) : "still running")}
        {d.reason && <div className="text-[11px] text-destructive">why not done: {d.reason}</div>}
        {d.result?.text ? (
          <pre className={box}>{d.result.text}</pre>
        ) : (
          <div className="text-[11px] text-muted-foreground">No final message yet.</div>
        )}
        {d.stderr && <pre className={`${box} text-destructive`}>{d.stderr}</pre>}
      </>
    );
  } else {
    const a = d.agents.find((x) => x.id === sel);
    body = a ? (
      <>
        {row("agent", a.type)}
        {row("model", a.model)}
        {row("task", a.description)}
        {row("status", a.status)}
        {a.prompt && (
          <details open>
            <summary className="cursor-pointer text-[11px] text-muted-foreground">task given by the orchestrator</summary>
            <pre className={`${box} mt-1`}>{a.prompt}</pre>
          </details>
        )}
        {a.result ? (
          <pre className={box}>{pretty(a.result)}</pre>
        ) : (
          a.status !== "running" && (
            <div className="text-[11px] text-destructive">
              No PARITY_RESULT — the agent ended without a verdict (or was stopped).
            </div>
          )
        )}
        {a.summary && (
          <details open={a.status === "failed"}>
            <summary className="cursor-pointer text-[11px] text-muted-foreground">what it reported</summary>
            <pre className={`${box} mt-1`}>{a.summary}</pre>
          </details>
        )}
      </>
    ) : (
      <div className="text-[11px] text-muted-foreground">Step not found.</div>
    );
  }
  return <div className="flex flex-col gap-1.5 border-t border-border px-3 py-2">{body}</div>;
}

const ACTOR_TONE: Record<string, string> = {
  orchestrator: "text-chart-1",
  runner: "text-muted-foreground",
  qa: "text-success",
  fixer: "text-chart-2",
};

/** The live transcript. Follows the bottom unless you scrolled up to read. */
function Terminal({ d, only }: { d: TaskDetail; only: StepKey | null }) {
  // "orchestrator" = the orchestrator's own turns; an agent id = that dispatch.
  const isAgent = only && only !== "capture" && only !== "result" && only !== "orchestrator";
  const steps =
    only === "orchestrator" || only === "result"
      ? d.steps.filter((s) => !s.agent)
      : isAgent
        ? d.steps.filter((s) => s.agent === only)
        : d.steps;
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [steps.length]);
  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="min-h-0 flex-1 overflow-auto bg-neutral-950 px-3 py-2 font-mono text-[11px] leading-relaxed text-neutral-300"
    >
      {steps.length === 0 ? (
        <div className="text-neutral-500">
          {d.status === "capturing" ? "capturing both sides…" : "waiting for the first output from claude…"}
        </div>
      ) : (
        steps.map((s, i) => (
          <div key={i} className={`whitespace-pre-wrap ${s.isError ? "text-red-400" : ""}`}>
            <span className={`mr-2 ${ACTOR_TONE[s.actor] ?? "text-chart-3"}`}>[{s.actor}]</span>
            {s.kind === "tool" && <span className="text-neutral-500">$ </span>}
            {s.text}
          </div>
        ))
      )}
      {d.stderr && <div className="mt-2 whitespace-pre-wrap text-red-400">stderr: {d.stderr}</div>}
    </div>
  );
}

/** Everything measured at click time, side by side — what the agents were told. */
function ContextView({ d }: { d: TaskDetail }) {
  const c = d.context;
  if (!c || (!c.prod && !c.cand)) {
    return <div className="p-4 text-xs text-muted-foreground">No measurements were captured for this task.</div>;
  }
  const sides = [c.prod, c.cand] as const;
  const any = (c.prod ?? c.cand) as TaskSnapshot;
  const keys = Object.keys(any.styles);
  const cell = "px-2 py-1 font-mono text-[11px]";
  const box = (s?: TaskSnapshot) => (s ? `${s.rect.width} × ${s.rect.height}` : "—");
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3 text-xs">
      <div className="mb-3 flex flex-wrap gap-2">
        <Badge variant="outline">
          viewport {any.viewport.width}×{any.viewport.height} · dpr {any.viewport.dpr}
        </Badge>
        <Badge variant="outline">device {d.task.device}</Badge>
        <Badge variant="outline">cockpit scale {any.viewport.scale}</Badge>
        <Badge variant="outline" className={d.task.matchedBy === "position" ? "text-warning" : ""}>
          counterpart {d.task.matchedBy ?? "not found"}
        </Badge>
      </div>
      <table className="mb-4 w-full border-collapse">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className={cell}>measure</th>
            <th className={cell}>prod</th>
            <th className={cell}>cand</th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-border">
            <td className={cell}>box (w × h)</td>
            {sides.map((s, i) => (
              <td key={i} className={cell}>{box(s)}</td>
            ))}
          </tr>
          <tr className="border-t border-border">
            <td className={cell}>position (x, y)</td>
            {sides.map((s, i) => (
              <td key={i} className={cell}>{s ? `${s.rect.x}, ${s.rect.y}` : "—"}</td>
            ))}
          </tr>
          <tr className="border-t border-border">
            <td className={cell}>children</td>
            {sides.map((s, i) => (
              <td key={i} className={cell}>
                {s ? `${s.childCount}: ${s.children.slice(0, 8).map((k) => `${k.width}×${k.height}`).join(" · ")}` : "—"}
              </td>
            ))}
          </tr>
          {keys.map((k) => {
            const differs = c.prod && c.cand && c.prod.styles[k] !== c.cand.styles[k];
            return (
              <tr key={k} className={`border-t border-border ${differs ? "bg-warning/10" : ""}`}>
                <td className={`${cell} ${differs ? "text-warning" : "text-muted-foreground"}`}>{k}</td>
                {sides.map((s, i) => (
                  <td key={i} className={`${cell} break-all`}>{s?.styles[k] ?? "—"}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {sides.map((s, i) =>
        s ? (
          <details key={i} className="mb-2">
            <summary className="cursor-pointer text-muted-foreground">
              {i === 0 ? "prod" : "cand"} · {s.selector}
            </summary>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 font-mono text-[10px]">{s.html}</pre>
          </details>
        ) : null,
      )}
    </div>
  );
}

function Doc({ text, empty }: { text: string | null; empty: string }) {
  return text ? (
    <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-[11px] leading-relaxed">{text}</pre>
  ) : (
    <div className="p-4 text-xs text-muted-foreground">{empty}</div>
  );
}

function CopyCmd({ cmd }: { cmd: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      title="Copy"
      onClick={() => {
        navigator.clipboard?.writeText(cmd);
        setDone(true);
        window.setTimeout(() => setDone(false), 1200);
      }}
      className="flex w-full items-center gap-2 rounded bg-muted px-2 py-1 text-left font-mono text-[10px] hover:bg-muted/70"
    >
      <span className="min-w-0 flex-1 truncate">{cmd}</span>
      <span className="shrink-0 text-muted-foreground">{done ? "copied" : "copy"}</span>
    </button>
  );
}

/**
 * The one outward step, behind a confirmation that shows exactly what goes
 * out: repo, base, account, the commits, and whether they get rebased first.
 */
function OpenPr({ d, onDone }: { d: TaskDetail; onDone: () => void }) {
  const [plan, setPlan] = useState<PrPlan | null>(null);
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // PRs open by themselves; this only appears when that failed.
  if (d.status !== "done" || d.delivery?.prUrl || !d.prError) return null;
  if (!plan) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-destructive">The PR could not be opened automatically: {d.prError}</span>
        <Button
          variant="brand"
          size="xs"
          onClick={async () => {
            setErr(null);
            const p = await loadPrPlan(d.task.id);
            if (!p) setErr("could not prepare the PR — check the migration settings (Overview › Settings)");
            else {
              setPlan(p);
              setBase(p.base);
            }
          }}
        >
          Retry opening the PR…
        </Button>
        {err && <span className="text-destructive">{err}</span>}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-special/40 bg-special/5 p-2">
      <div className="font-medium">This will push and open a PR — nothing has gone out yet.</div>
      {plan.fromDetection && (
        <div className="text-warning">
          Base and account were read from the repo's history, not saved settings — check them (Overview › Settings saves them).
        </div>
      )}
      <div>
        repo <code className="font-mono">{plan.repo ?? "?"}</code> · as{" "}
        <code className="font-mono">{plan.account ?? "the active gh account"}</code>
      </div>
      <label className="flex items-center gap-2">
        into
        <input
          value={base}
          onChange={(e) => setBase(e.target.value)}
          className="h-6 w-40 rounded border border-input bg-background px-1.5 font-mono text-[11px]"
        />
        {plan.rebase && (
          <span className="text-muted-foreground">
            (cut from {plan.cutFrom} — its {plan.commits.length} commit{plan.commits.length === 1 ? "" : "s"} get rebased onto origin/{base} first)
          </span>
        )}
      </label>
      {plan.commits.map((c) => (
        <div key={c} className="font-mono text-[10px]">
          {c}
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Button
          variant="brand"
          size="xs"
          disabled={busy || !base.trim()}
          onClick={async () => {
            setBusy(true);
            setErr(null);
            const r = await openPr(d.task.id, base.trim());
            setBusy(false);
            if ("error" in r) setErr(r.error);
            else {
              setPlan(null);
              onDone();
            }
          }}
        >
          {busy ? "pushing…" : `Push & open PR into ${base || "?"}`}
        </Button>
        <Button variant="ghost" size="xs" onClick={() => setPlan(null)}>
          Cancel
        </Button>
        {err && <span className="text-destructive">{err}</span>}
      </div>
    </div>
  );
}

/** Where the work landed. A run never pushes, so "no PR" is the expected
 *  state, said out loud with the two commands a reviewer needs next. */
function Delivery({ d, onDone }: { d: TaskDetail; onDone: () => void }) {
  const v = d.delivery;
  if (!v) {
    return d.status === "done" || d.status === "failed" ? (
      <div className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
        No branch reported — nothing was committed.
      </div>
    ) : null;
  }
  const q = (s: string) => `'${s}'`;
  const range = v.base ? `${v.base}...${v.branch}` : `${v.branch}~1..${v.branch}`;
  // What "done" means, in words: finished, verified, where it lives, what's next.
  const state = v.prUrl
    ? "PR opened — review and merge it there."
    : d.status === "done"
      ? d.prError
        ? "Finished and QA passed — but the PR is not open yet (see below)."
        : "Finished and QA passed — opening the PR…"
      : "Committed locally; the run did not finish with a passing QA, so no PR.";
  return (
    <div className="flex flex-col gap-1.5 border-t border-border px-3 py-2 text-[11px]">
      <div className={v.prUrl || d.status === "done" ? "text-success" : "text-muted-foreground"}>{state}</div>
      <OpenPr d={d} onDone={onDone} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">branch</span>
        <code className="font-mono">{v.branch}</code>
        {v.base && (
          <span className="text-muted-foreground">
            cut from <code className="font-mono">{v.base}</code>
            {d.task.base && <code className="ml-1 font-mono">{d.task.base.sha.slice(0, 8)}</code>}
          </span>
        )}
        {v.diffStat && <span className="text-muted-foreground">· {v.diffStat}</span>}
        <Badge variant="outline" className="text-[10px] text-muted-foreground">
          {v.prUrl ? (
            <a href={v.prUrl} target="_blank" rel="noreferrer" className="text-success underline">
              {v.prUrl.replace(/^https:\/\/github\.com\//, "")}
            </a>
          ) : (
            "no PR yet — the run only commits; open one after review"
          )}
        </Badge>
      </div>
      {v.commits.map((c) => (
        <div key={c} className="font-mono text-[10px]">
          {c}
        </div>
      ))}
      {v.files.map((f) => (
        <div key={f} className="font-mono text-[10px] text-muted-foreground">
          {f}
        </div>
      ))}
      <CopyCmd cmd={`git -C ${q(v.repo)} diff ${range}`} />
      <CopyCmd
        cmd={`(cd ${q(v.repo)} && git push -u origin ${v.branch} && gh pr create --head ${v.branch}${v.base ? ` --base ${v.base}` : ""} --fill)`}
      />
    </div>
  );
}

/**
 * Continue from where it stopped: the same orchestrator session gets why the
 * last attempt ended and what changed, and redoes only what did not finish.
 */
function Retry({ d, onStarted }: { d: TaskDetail; onStarted: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (d.status !== "failed" && d.status !== "stalled") return null;
  return (
    <div className="flex flex-col gap-1.5 border-t border-border px-3 py-2 sm:flex-row sm:items-center">
      <input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Extra context for the orchestrator (optional) — e.g. “check it at 1280px”"
        className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-2 text-[11px] outline-none focus:ring-2 focus:ring-ring/20"
      />
      <Button
        variant="brand"
        size="xs"
        disabled={busy}
        title="Resume the same session: it gets why it stopped, what changed, and redoes only what did not finish"
        onClick={async () => {
          setBusy(true);
          setErr(null);
          const r = await retryTask(d.task.id, note.trim() || undefined);
          setBusy(false);
          if ("error" in r) setErr(r.error);
          else {
            setNote("");
            onStarted();
          }
        }}
      >
        {busy ? "starting…" : "Retry from where it stopped"}
      </Button>
      {err && <span className="text-[11px] text-destructive">{err}</span>}
    </div>
  );
}

/** A step's full story, beside the run instead of inside it: what it was
 *  asked, what it did (its own transcript), and what it answered. */
function StepDrawer({ d, step, onClose }: { d: TaskDetail; step: StepKey; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const item = stepsOf(d).find((s) => s.key === step);
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} aria-hidden />
      <aside className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-border bg-card shadow-xl sm:w-[640px]">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          {item && <StepDot state={item.state} />}
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{item?.label ?? "step"}</h3>
          <button type="button" onClick={onClose} className="rounded px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted">
            close · esc
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <StepDetail d={d} sel={step} />
          {step !== "capture" && (
            <div className="flex min-h-[320px] flex-col border-t border-border">
              <div className="px-3 py-1.5 text-[11px] text-muted-foreground">what it did</div>
              <Terminal d={d} only={step} />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

/** What the task holds on this machine, and the button that releases it. */
function Processes({ d, onDone }: { d: TaskDetail; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const procs = d.processes ?? [];
  const running = d.status === "running" || d.status === "stalled";
  if (!procs.length && !running) return null;
  const mb = procs.reduce((s, p) => s + p.rssMb, 0);
  return (
    <div className="flex flex-col gap-1 border-t border-border px-3 py-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="text-muted-foreground hover:underline" onClick={() => setOpen((o) => !o)}>
          {procs.length ? `${procs.length} process${procs.length === 1 ? "" : "es"} in its worktree · ${mb} MB` : "no process left in its worktree"}
        </button>
        <Button
          variant="outline"
          size="xs"
          disabled={busy}
          title={running ? "Stop the run, then everything it left running" : "Stop what its agents left running"}
          onClick={async () => {
            setBusy(true);
            await stopTask(d.task.id);
            setBusy(false);
            onDone();
          }}
        >
          {busy ? "stopping…" : running ? "Stop run" : "Clean up"}
        </Button>
      </div>
      {open &&
        procs.map((p) => (
          <div key={p.pid} className="truncate font-mono text-[10px] text-muted-foreground" title={p.command}>
            {p.pid} · {p.rssMb} MB · {p.command}
          </div>
        ))}
    </div>
  );
}

function Shot({ id, side, has, bust }: { id: string; side: "prod" | "cand"; has: boolean; bust: string }) {
  return (
    <figure className="flex min-w-0 flex-1 flex-col gap-1">
      <figcaption className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {side} · at report time
      </figcaption>
      {has ? (
        <img
          src={`/api/tasks/${id}/${side}.png?${bust}`}
          alt={`${side} element`}
          className="max-h-40 w-full rounded-md border border-border bg-white object-contain"
        />
      ) : (
        <div className="flex h-24 items-center justify-center rounded-md border border-dashed border-border text-[11px] text-muted-foreground">
          no screenshot
        </div>
      )}
    </figure>
  );
}

function Detail({ id }: { id: string }) {
  const [d, setD] = useState<TaskDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState(true);
  const [step, setStep] = useState<StepKey | null>(null);
  // Bumped after a retry starts, so the poll restarts at the fast cadence.
  const [bump, setBump] = useState(0);
  useEffect(() => {
    let ok = true;
    let timer = 0;
    const tick = async () => {
      const next = await loadTask(id);
      if (!ok) return;
      setMissing(!next);
      setD(next);
      timer = window.setTimeout(tick, next && !live(next.status) ? 10_000 : 1_500);
    };
    tick();
    return () => {
      ok = false;
      window.clearTimeout(timer);
    };
  }, [id, bump]);

  if (missing) return <div className="p-6 text-sm text-muted-foreground">Task not found on the cockpit server.</div>;
  if (!d) return <div className="p-6"><Spinner size="sm" /></div>;
  const { task } = d;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <Panel
        title={task.text}
        badge={
          <>
            <StatusBadge status={d.status} />
            {(d.attempt ?? 1) > 1 && (
              <Badge variant="outline" className="text-[10px] text-muted-foreground">
                attempt {d.attempt}
              </Badge>
            )}
          </>
        }
        actions={
          <>
            <span className="text-[11px] text-muted-foreground">
              {task.page} · {task.device}
              {d.result?.costUsd != null && ` · $${d.result.costUsd.toFixed(2)}`}
              {d.result?.durationMs != null && ` · ${Math.round(d.result.durationMs / 1000)}s`}
            </span>
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
              aria-expanded={open}
            >
              {open ? "hide details ▴" : "details ▾"}
            </button>
          </>
        }
      >
        <Stepper d={d} sel={step} onSel={setStep} />
        <Retry d={d} onStarted={() => setBump((b) => b + 1)} />
        <Processes d={d} onDone={() => setBump((b) => b + 1)} />
        {d.reason && (
          <div className="border-t border-border px-3 py-2 text-[11px] text-destructive">why not done: {d.reason}</div>
        )}
        {open && (
          <>
            <div className="flex flex-col gap-3 border-t border-border px-3 py-3 sm:flex-row">
              <Shot id={task.id} side="prod" has={!!task.shots.prod} bust={d.status} />
              <Shot id={task.id} side="cand" has={!!task.shots.cand} bust={d.status} />
            </div>
            <div className="border-t border-border px-3 py-2 font-mono text-[10px] break-all text-muted-foreground">
              <div>
                {task.side}: {task.selector}
              </div>
              <div>
                {task.side === "prod" ? "cand" : "prod"}:{" "}
                {task.counterpart ? `${task.counterpart} (by ${task.matchedBy})` : "not found"}
              </div>
            </div>
            <Delivery d={d} onDone={() => setBump((b) => b + 1)} />
          </>
        )}
      </Panel>
      {step && <StepDrawer d={d} step={step} onClose={() => setStep(null)} />}
      <Panel title="Run" className="flex h-[70vh] min-h-[420px] flex-col">
        <Tabs defaultValue="transcript" className="flex min-h-0 flex-1 flex-col">
          <TabsList variant="underline" className="px-3">
            <TabsTrigger value="transcript">Transcript</TabsTrigger>
            <TabsTrigger value="sizes">Sizes</TabsTrigger>
            <TabsTrigger value="context">Context</TabsTrigger>
            <TabsTrigger value="brief">Brief{d.brief ? "" : " ·"}</TabsTrigger>
            <TabsTrigger value="prompt">Prompt</TabsTrigger>
          </TabsList>
          <TabsContent value="transcript" className="flex min-h-0 flex-1 flex-col">
            <Terminal d={d} only={null} />
          </TabsContent>
          <TabsContent value="sizes" className="flex min-h-0 flex-1 flex-col">
            <Doc text={d.sizes} empty="No sizes.md — nothing was measured at click time for this task." />
          </TabsContent>
          <TabsContent value="context" className="flex min-h-0 flex-1 flex-col">
            <ContextView d={d} />
          </TabsContent>
          <TabsContent value="brief" className="flex min-h-0 flex-1 flex-col">
            <Doc text={d.brief} empty="No brief yet — the briefer writes brief.md before the fixer starts." />
          </TabsContent>
          <TabsContent value="prompt" className="flex min-h-0 flex-1 flex-col">
            <Doc text={d.prompt} empty="The prompt is written once capture finishes." />
          </TabsContent>
        </Tabs>
      </Panel>
    </div>
  );
}

export function TasksView() {
  const [tasks, setTasks] = useState<TaskSummary[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => {
    let ok = true;
    let timer = 0;
    const tick = async () => {
      const next = await loadTasks();
      if (!ok) return;
      setTasks(next);
      if (next?.length) setSel((s) => s ?? next[0]!.id);
      timer = window.setTimeout(tick, 3_000);
    };
    tick();
    return () => {
      ok = false;
      window.clearTimeout(timer);
    };
  }, []);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 items-start gap-4 overflow-auto p-3 sm:p-4 lg:grid-cols-[300px_minmax(0,1fr)]">
      <Panel
        title="Tasks"
        className="lg:sticky lg:top-0"
        badge={tasks && <span className="text-[11px] text-muted-foreground">{tasks.length}</span>}
      >
        {tasks === null ? (
          // Not "no tasks": the list could not be read at all.
          <div className="p-4 text-xs text-muted-foreground">Cockpit server unreachable — is `parity cockpit` running?</div>
        ) : tasks.length === 0 ? (
          <div className="p-4 text-xs text-muted-foreground">
            No tasks yet. On a page, turn on Annotate, click an element and choose “Fix with agents”.
          </div>
        ) : (
          <ul className="max-h-56 overflow-auto lg:max-h-full">
            {tasks.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => setSel(t.id)}
                  data-active={sel === t.id}
                  className="flex w-full flex-col gap-1 border-b border-border px-3 py-2 text-left hover:bg-muted/50 data-[active=true]:bg-muted"
                >
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm">{t.text}</span>
                    {t.prUrl && (
                      <Badge variant="outline" className="border-success/40 text-[10px] text-success">
                        PR
                      </Badge>
                    )}
                    <StatusBadge status={t.status} />
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {t.page} · {t.side} · {t.agents} agent{t.agents === 1 ? "" : "s"} · {new Date(t.createdAt).toLocaleTimeString()}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      {sel ? <Detail key={sel} id={sel} /> : <div />}
    </div>
  );
}

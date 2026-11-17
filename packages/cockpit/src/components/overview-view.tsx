import { useCallback, useEffect, useState } from "react";
import { CheckCircle, LinkExternal01, RefreshCw01 } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import {
  type BoardData,
  type ComponentStatus,
  type MigrationOverview,
  type PageStatus,
  type SettingsView,
  loadOverview,
  loadSettings,
  saveSettings,
  setComponentStatus,
  setPageStatus,
  startReindex,
} from "../lib/api.ts";
import { Panel } from "./panel.tsx";

const KIND_LABEL: Record<string, string> = {
  "vtex-io": "VTEX IO",
  "deco-fresh": "deco (Fresh)",
  "faststore-v4": "FastStore v4",
  "faststore-next": "FastStore (Next)",
  "tanstack-deco": "deco (TanStack)",
};
const label = (k: string | null) => (k ? (KIND_LABEL[k] ?? k) : "unknown");

/** What each status means — the reason `as-is` and `upgrade` are a person's call. */
const COMPONENT_STATUS: Array<{ value: ComponentStatus; label: string; hint: string }> = [
  { value: "pending", label: "pending", hint: "not ported yet" },
  { value: "partial", label: "partial", hint: "ported, not finished" },
  { value: "done", label: "done", hint: "ported — still needs verifying" },
  { value: "as-is", label: "as-is", hint: "keep what the target has today; not a gap" },
  { value: "upgrade", label: "upgrade", hint: "the target's version is better; keep it" },
  { value: "skipped", label: "skipped", hint: "not migrating this" },
  { value: "vanished", label: "vanished", hint: "was live at capture, gone from prod now — built and shipped disabled" },
];
const PAGE_STATUS: Array<{ value: PageStatus; label: string }> = [
  { value: "pending", label: "not migrated" },
  { value: "code", label: "code done" },
  { value: "done", label: "migrated" },
  { value: "skipped", label: "skipped" },
];
const STATUS_TONE: Record<string, string> = {
  pending: "text-muted-foreground",
  partial: "text-warning",
  done: "text-success",
  code: "text-chart-2",
  "as-is": "text-chart-4",
  upgrade: "text-chart-3",
  skipped: "text-muted-foreground/60",
  vanished: "text-muted-foreground/60",
};
const VERIFIED: Record<string, { text: string; tone: string }> = {
  pass: { text: "verified", tone: "text-success border-success/40" },
  fail: { text: "failed QA", tone: "text-destructive border-destructive/40" },
  inconclusive: { text: "inconclusive", tone: "text-warning border-warning/40" },
};

function Link({ href, children }: { href: string | null; children: React.ReactNode }) {
  if (!href) return <span className="text-muted-foreground">{children}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
      {children}
      <LinkExternal01 className="size-3 opacity-60" />
    </a>
  );
}

function StatusSelect<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string; hint?: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      title={options.find((o) => o.value === value)?.hint}
      className={`h-6 rounded border border-input bg-background px-1 font-mono text-[11px] ${STATUS_TONE[value] ?? ""}`}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value} title={o.hint}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

function Header({ o, onReindex, busy }: { o: MigrationOverview; onReindex: () => void; busy: boolean }) {
  const job = o.reindex;
  const [showLog, setShowLog] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  return (
    <Panel
      title={`${label(o.source.kind)} → ${label(o.target.name)}`}
      badge={
        <>
          {o.phase && <Badge variant="outline" className="text-[10px]">phase: {o.phase}</Badge>}
          {o.stage && <Badge variant="outline" className="text-[10px]">stage: {o.stage}</Badge>}
        </>
      }
      actions={
        <>
        <Button variant="ghost" size="xs" onClick={() => setShowSettings((v) => !v)}>
          Settings
        </Button>
        <Button variant="outline" size="xs" disabled={busy || job?.status === "running"} onClick={onReindex}>
          {job?.status === "running" ? <Spinner size="xs" /> : <RefreshCw01 className="size-3.5" />}
          {job?.status === "running" ? "re-indexing…" : "Re-index pages"}
        </Button>
        </>
      }
    >
      <div className="grid gap-x-6 gap-y-2 px-3 py-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-muted-foreground">prod</span>
          <Link href={o.source.prodUrl}>{o.source.prodUrl ?? "—"}</Link>
        </div>
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-muted-foreground">source repo</span>
          <Link href={o.source.repoUrl}>{o.source.repo ?? "none — migrating from the live site"}</Link>
        </div>
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-muted-foreground">target repo</span>
          <Link href={o.target.repoUrl}>{o.target.repo ?? "—"}</Link>
          {o.target.declaredRepo && (
            <span className="text-warning" title="The checkout's git remote wins; fix target.repo in migration.json">
              (migration.json says {o.target.declaredRepo})
            </span>
          )}
        </div>
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-muted-foreground">round</span>
          <span>
            {o.round ?? "—"}
            {o.budget?.fixRounds != null && ` · fix budget ${o.budget.used ?? 0}/${o.budget.fixRounds}`}
          </span>
        </div>
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-muted-foreground">parity</span>
          <span>
            {o.parity?.lastScore != null ? `score ${o.parity.lastScore}` : "no run yet"}
            {o.parity?.target != null && ` · target ${o.parity.target}`}
          </span>
        </div>
        <div className="flex gap-2">
          <span className="w-20 shrink-0 text-muted-foreground">indexed</span>
          <span>
            {o.capturedAt ? new Date(o.capturedAt).toLocaleString() : "never"}
            {job && (
              <button type="button" className="ml-2 underline" onClick={() => setShowLog((v) => !v)}>
                last re-index: {job.status}
              </button>
            )}
          </span>
        </div>
        {o.gates.length > 0 && (
          <div className="flex gap-2 sm:col-span-2 lg:col-span-3">
            <span className="w-20 shrink-0 text-muted-foreground">gates</span>
            <span className="flex flex-wrap gap-1">
              {o.gates.map((g) => (
                <code key={g} className="rounded bg-muted px-1 font-mono text-[10px]">
                  {g}
                </code>
              ))}
              <span className="text-muted-foreground">· {o.rules} convention rules</span>
            </span>
          </div>
        )}
      </div>
      {o.stack.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-3 py-2 text-[11px]">
          <span className="text-muted-foreground">PR stack</span>
          {o.stack.map((s, i) => (
            <span key={`${s.pr}-${i}`} className="flex items-center gap-1">
              {i > 0 && <span className="text-muted-foreground">→</span>}
              <Link href={s.prUrl}>#{s.pr ?? "?"}</Link>
              <span className="max-w-40 truncate font-mono text-[10px] text-muted-foreground" title={s.branch}>
                {s.branch}
              </span>
            </span>
          ))}
        </div>
      )}
      {showSettings && <Settings onClose={() => setShowSettings(false)} />}
      {showLog && job && (
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap border-t border-border bg-neutral-950 px-3 py-2 font-mono text-[10px] text-neutral-300">
          {job.log || "(no output yet)"}
        </pre>
      )}
    </Panel>
  );
}

/**
 * Where this migration's work goes and who pushes it. Read from the repo
 * (the account that can see it, the branch its merged work targets) and
 * offered as the default — the person confirms, the cockpit does not assume.
 */
function Settings({ onClose }: { onClose: () => void }) {
  const [v, setV] = useState<SettingsView | null>(null);
  const [form, setForm] = useState({ githubUser: "", prBase: "", cutFrom: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    loadSettings().then((x) => {
      setV(x);
      if (x) {
        setForm({
          githubUser: x.current.githubUser ?? x.detected.suggested.githubUser ?? "",
          prBase: x.current.prBase ?? x.detected.suggested.prBase ?? "",
          cutFrom: x.current.cutFrom ?? x.detected.suggested.cutFrom ?? "",
        });
      }
    });
  }, []);
  if (!v) return <div className="border-t border-border p-3"><Spinner size="xs" /></div>;
  const main = ["develop", "main", "master", "staging"].filter((b) => v.detected.branches.includes(b));
  const saved = Boolean(v.current.prBase || v.current.githubUser);
  return (
    <div className="flex flex-col gap-2 border-t border-border p-3 text-xs">
      <div className="text-muted-foreground">
        Settings for this migration — stored in <code className="font-mono">~/.parity/config.json</code> (mode 600), never in the repo.
        {!saved && " Nothing saved yet: these are the values read from the repo."}
      </div>
      <label className="flex flex-wrap items-center gap-2">
        <span className="w-28 text-muted-foreground">GitHub account</span>
        <select
          value={form.githubUser}
          onChange={(e) => setForm({ ...form, githubUser: e.target.value })}
          className="h-7 rounded border border-input bg-background px-1 font-mono text-[11px]"
        >
          <option value="">(the active gh account)</option>
          {v.detected.accounts.map((a) => (
            <option key={a.user} value={a.user}>
              {a.user} {a.canSee ? "✓ can see the repo" : "✗ no access"}
            </option>
          ))}
        </select>
        <span className="text-muted-foreground">repo: {v.detected.repo ?? "unknown"}</span>
      </label>
      <label className="flex flex-wrap items-center gap-2">
        <span className="w-28 text-muted-foreground">PRs go into</span>
        <input
          list="parity-branches"
          value={form.prBase}
          onChange={(e) => setForm({ ...form, prBase: e.target.value, cutFrom: `origin/${e.target.value}` })}
          className="h-7 w-44 rounded border border-input bg-background px-1.5 font-mono text-[11px]"
        />
        <datalist id="parity-branches">
          {main.map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
        {v.detected.suggested.prBase && (
          <span className="text-muted-foreground">most merged work here targets {v.detected.suggested.prBase}</span>
        )}
      </label>
      <label className="flex flex-wrap items-center gap-2">
        <span className="w-28 text-muted-foreground">Cut tasks from</span>
        <input
          value={form.cutFrom}
          onChange={(e) => setForm({ ...form, cutFrom: e.target.value })}
          className="h-7 w-44 rounded border border-input bg-background px-1.5 font-mono text-[11px]"
        />
        <span className="text-muted-foreground">the code each task's worktree starts from</span>
      </label>
      <div className="flex items-center gap-2">
        <Button
          variant="brand"
          size="xs"
          onClick={async () => {
            const r = await saveSettings(form);
            setMsg("error" in r ? { ok: false, text: r.error } : { ok: true, text: "Saved." });
          }}
        >
          Save settings
        </Button>
        <Button variant="ghost" size="xs" onClick={onClose}>
          Close
        </Button>
        {msg && <span className={msg.ok ? "text-success" : "text-destructive"}>{msg.text}</span>}
      </div>
    </div>
  );
}

function Stat({ title, parts, total }: { title: string; parts: Array<[string, number, string]>; total: number }) {
  return (
    <div className="flex-1 rounded-xl border border-border bg-card/50 p-3">
      <div className="mb-2 flex items-baseline justify-between text-sm">
        <span className="font-medium text-muted-foreground">{title}</span>
        <span className="font-mono text-xs text-muted-foreground">{total}</span>
      </div>
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
        {total > 0 &&
          parts.map(([k, n, color]) =>
            n ? <div key={k} className={color} style={{ width: `${(n / total) * 100}%` }} title={`${k}: ${n}`} /> : null,
          )}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
        {parts.map(([k, n]) => (
          <span key={k} className={STATUS_TONE[k] ?? "text-muted-foreground"}>
            {k} {n}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * The migration at a glance: what it is (X → Y, the repos, the PR stack), and
 * where every page and component stands — with the status a person sets right
 * on the row. `board` is unused now; kept so the caller's props do not change.
 */
export function OverviewView({
  onOpenPage,
  onOpenComponent,
}: {
  board?: BoardData | null;
  onOpenPage: (path: string) => void;
  onOpenComponent: (name: string) => void;
}) {
  const [o, setO] = useState<MigrationOverview | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(() => loadOverview().then(setO), []);
  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 5000);
    return () => clearInterval(id);
  }, [refresh]);

  const act = async (p: Promise<{ ok: true } | { error: string }>) => {
    setBusy(true);
    const r = await p;
    setBusy(false);
    setErr("error" in r ? r.error : null);
    refresh();
  };

  if (o === undefined) return <div className="p-6"><Spinner size="sm" /></div>;
  if (o === null) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        No migration here — the cockpit found neither migration.json nor a plan in its --dir.
      </div>
    );
  }

  const count = <T extends string>(xs: Array<{ status: T }>, s: T) => xs.filter((x) => x.status === s).length;
  const verified = o.components.filter((c) => c.verified === "pass").length;
  const library = [...o.components].sort(
    (a, b) => (a.scope === b.scope ? 0 : a.scope === "global" ? -1 : 1) || a.name.localeCompare(b.name),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3 sm:p-4">
      <Header o={o} busy={busy} onReindex={() => act(startReindex())} />
      {err && <div className="text-xs text-destructive">{err}</div>}

      <div className="flex flex-col gap-3 md:flex-row">
        <Stat
          title="Pages"
          total={o.pages.length}
          parts={[
            ["done", count(o.pages, "done"), "bg-success"],
            ["code", count(o.pages, "code"), "bg-chart-2"],
            ["pending", count(o.pages, "pending"), "bg-muted-foreground/40"],
            ["skipped", count(o.pages, "skipped"), "bg-muted-foreground/20"],
          ]}
        />
        <Stat
          title={`Components · ${verified} verified`}
          total={o.components.length}
          parts={[
            ["done", count(o.components, "done"), "bg-success"],
            ["as-is", count(o.components, "as-is"), "bg-chart-4"],
            ["upgrade", count(o.components, "upgrade"), "bg-chart-3"],
            ["partial", count(o.components, "partial"), "bg-warning"],
            ["pending", count(o.components, "pending"), "bg-muted-foreground/40"],
            ["skipped", count(o.components, "skipped"), "bg-muted-foreground/20"],
            ["vanished", count(o.components, "vanished"), "bg-muted-foreground/10"],
          ]}
        />
      </div>

      <div className="grid min-h-0 gap-3 lg:grid-cols-2">
        <Panel title={`Sitemap · ${o.pages.length} pages`}>
          {o.pages.length === 0 ? (
            <div className="p-4 text-xs text-muted-foreground">No pages indexed — use Re-index pages.</div>
          ) : (
            <ul>
              {o.pages.map((p) => (
                <li key={p.path} className="flex items-center gap-2 border-b border-border px-3 py-1.5 last:border-0">
                  <button
                    type="button"
                    onClick={() => onOpenPage(p.path)}
                    className="min-w-0 flex-1 truncate text-left font-mono text-xs hover:underline"
                    title={`Open ${p.path}`}
                  >
                    {p.path}
                  </button>
                  <Badge variant="outline" className="shrink-0 text-[10px] text-muted-foreground">
                    {p.kind}
                  </Badge>
                  <StatusSelect value={p.status} options={PAGE_STATUS} onChange={(s) => act(setPageStatus(p.path, s))} />
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title={`Component library · ${o.components.length}`}>
          <ul>
            {library.map((c) => (
              <li key={c.name} className="flex items-center gap-2 border-b border-border px-3 py-1.5 last:border-0">
                {c.verified === "pass" ? (
                  <CheckCircle className="size-4 shrink-0 text-success" />
                ) : (
                  <span className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
                )}
                <button
                  type="button"
                  onClick={() => onOpenComponent(c.name)}
                  title="Compare prod × cand and decide"
                  className="min-w-0 flex-1 truncate text-left text-sm hover:underline"
                >
                  {c.name}
                </button>
                {c.scope === "global" && (
                  <Badge variant="outline" className="shrink-0 border-special/40 text-[10px] text-special">
                    global
                  </Badge>
                )}
                {c.verified && (
                  <Badge variant="outline" className={`shrink-0 text-[10px] ${VERIFIED[c.verified]?.tone ?? ""}`}>
                    {VERIFIED[c.verified]?.text}
                  </Badge>
                )}
                <StatusSelect
                  value={c.status}
                  options={COMPONENT_STATUS}
                  onChange={(s) => act(setComponentStatus(c.name, s))}
                />
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, CheckCircle, Cursor04 } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import {
  type ComponentDetail,
  type ComponentStatus,
  loadComponentDetail,
  pinComponentSelector,
  setComponentStatus,
} from "../lib/api.ts";
import { ComparePanes, type PairResult } from "./compare-panes.tsx";
import { Panel } from "./panel.tsx";

const CHOICES: Array<{ value: ComponentStatus; label: string; hint: string }> = [
  { value: "done", label: "done", hint: "cand matches prod — it is migrated" },
  { value: "partial", label: "partial", hint: "ported, not finished" },
  { value: "as-is", label: "as-is", hint: "keep what the target has today — not a gap" },
  { value: "upgrade", label: "upgrade", hint: "the target should be better than prod — say how" },
  { value: "pending", label: "pending", hint: "not ported yet" },
  { value: "skipped", label: "skipped", hint: "not migrating this" },
  { value: "vanished", label: "vanished", hint: "was live at capture, gone from prod now — built and shipped disabled" },
];

const NOTE_LABEL = {
  "as-is": "why it stays as it is",
  upgrade: "what should improve",
  vanished: "when it was captured and why it is gone from prod",
} as const;
const NOTE_PLACEHOLDER = {
  "as-is": "e.g. the FastStore footer is the brand's new one",
  upgrade: "e.g. sticky on scroll, 4 columns on desktop",
  vanished: "e.g. 2026-10-01: campaign banner ended; shipped disabled in the CMS",
} as const;

// Stable across renders: an inline `() => {}` breaks ComparePanes' memo.
const NO_NOTE = () => undefined;

const px = (v: string | null | undefined) => (v ? Number.parseFloat(v) : Number.NaN);

/** The capture's element is a guess; say when the guess looks wrong. */
function suspicious(d: ComponentDetail): string | null {
  if (d.selectorFrom === "picked") return null;
  if (!d.prodSelector) return "The plan and the capture have no selector for this component.";
  const w = px(d.captured?.width);
  const h = px(d.captured?.height);
  if (h > 3000) return `The capture measured ${w}×${Math.round(h)}px — that is a whole page, not one component.`;
  if (w < 40 || h < 20) return `The capture measured ${w}×${h}px — too small to be this component.`;
  return null;
}

/**
 * One component, prod and cand side by side, and the call a person makes on
 * it. `as-is` and `upgrade` are decisions no agent may take (AGENTS.md); this
 * is where they are taken, with the reason recorded next to them.
 */
export function ComponentView({
  name,
  prodUrl,
  candUrl,
  targetName,
  onBack,
}: {
  name: string;
  prodUrl: string;
  candUrl: string;
  targetName?: string;
  onBack: () => void;
}) {
  const [d, setD] = useState<ComponentDetail | null | undefined>(undefined);
  const [paired, setPaired] = useState<PairResult | null>(null);
  const [picking, setPicking] = useState(false);
  const [choice, setChoice] = useState<ComponentStatus | null>(null);
  const [note, setNote] = useState("");
  const [design, setDesign] = useState("");
  const [refUrl, setRefUrl] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(
    () =>
      loadComponentDetail(name).then((x) => {
        setD(x);
        if (x) {
          setChoice(x.status);
          setNote(x.reference?.note ?? "");
          setDesign(x.reference?.design ?? "");
          setRefUrl(x.reference?.url ?? "");
        }
      }),
    [name],
  );
  useEffect(() => {
    load();
  }, [load]);

  const onPaired = useCallback((r: PairResult) => setPaired(r), []);
  const onPickElement = useCallback(
    async (_side: string, r: PairResult) => {
      setPicking(false);
      if (!r.prod) return;
      const res = await pinComponentSelector(name, r.prod);
      setMsg("error" in res ? { ok: false, text: res.error } : { ok: true, text: "Element pinned for this component — agents and QA use it now." });
      setPaired(null);
      load();
    },
    [name, load],
  );
  const pairFrom = useMemo(
    () =>
      d
        ? { side: "prod" as const, selector: d.prodSelector, name: d.name, trust: d.selectorFrom === "picked" }
        : null,
    [d?.prodSelector, d?.name, d?.selectorFrom],
  );
  const withPath = (base: string, p: string) => {
    try {
      return new URL(p, base).toString();
    } catch {
      return base;
    }
  };

  if (d === undefined) return <div className="p-6"><Spinner size="sm" /></div>;
  if (d === null) return <div className="p-6 text-sm text-muted-foreground">No component “{name}” in the plan.</div>;

  const warn = suspicious(d);
  const save = async () => {
    if (!choice) return;
    if ((choice === "as-is" || choice === "upgrade" || choice === "vanished") && !note.trim()) {
      setMsg({ ok: false, text: `Say ${NOTE_LABEL[choice]} — a decision with no reason looks like a forgotten gap.` });
      return;
    }
    const r = await setComponentStatus(d.name, choice, {
      note,
      ...(choice === "upgrade" ? { design, url: refUrl } : {}),
    });
    setMsg("error" in r ? { ok: false, text: r.error } : { ok: true, text: `Saved: ${d.name} → ${choice}` });
    load();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="xs" onClick={onBack}>
          <ArrowLeft className="size-3.5" /> Overview
        </Button>
        <h2 className="text-base font-semibold">{d.name}</h2>
        {d.scope === "global" && (
          <Badge variant="outline" className="border-special/40 text-[10px] text-special">global</Badge>
        )}
        <Badge variant="outline" className="text-[10px]">{d.status}</Badge>
        {d.verified ? (
          <Badge variant="outline" className="text-[10px]">
            {d.verified.verdict} vs {d.verified.against}
          </Badge>
        ) : (
          <Badge variant="outline" className="text-[10px] text-muted-foreground">never verified</Badge>
        )}
      </div>

      <div className="grid min-h-0 gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex h-[75vh] min-h-[420px] flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {paired ? (
              paired.error ? (
                <span className="text-warning">{paired.error}</span>
              ) : (
                <span className={paired.by === "position" ? "text-warning" : "text-success"}>
                  found by {paired.via === "name" ? `its name (the captured selector did not hold)` : "its selector"}, paired by{" "}
                  {paired.by} — both highlighted
                </span>
              )
            ) : (
              <span className="text-muted-foreground">finding it on both sides…</span>
            )}
            <span className="font-mono text-muted-foreground" title={d.prodSelector ?? ""}>
              prod: {d.prodSelector ?? "—"} ({d.selectorFrom ?? "none"})
            </span>
            <Button variant={picking ? "special" : "outline"} size="xs" onClick={() => setPicking((p) => !p)}>
              <Cursor04 className="size-3.5" /> {picking ? "click it on prod…" : "Point at it on prod"}
            </Button>
          </div>
          {warn && !picking && (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-[11px] text-warning">
              {warn} Use “Point at it on prod” to pin the right element.
            </div>
          )}
          <div className="min-h-0 flex-1">
            <ComparePanes
              prodUrl={withPath(prodUrl, d.page)}
              candUrl={withPath(candUrl, d.page)}
              candLabel={targetName}
              onNote={NO_NOTE}
              pairFrom={pairFrom}
              onPaired={onPaired}
              pickSide={picking ? "prod" : null}
              onPickElement={onPickElement}
            />
          </div>
        </div>

        <Panel title="Decision">
          <div className="flex flex-col gap-3 p-3 text-xs">
            {d.hasShot && (
              <figure className="flex flex-col gap-1">
                <figcaption className="text-[10px] uppercase tracking-wide text-muted-foreground">captured on prod</figcaption>
                <img
                  src={`/api/plan/component/shot?name=${encodeURIComponent(d.name)}`}
                  alt={`${d.name} on prod`}
                  className="max-h-40 w-full rounded border border-border bg-white object-contain"
                />
              </figure>
            )}
            <div className="grid grid-cols-2 gap-1.5">
              {CHOICES.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  title={c.hint}
                  onClick={() => setChoice(c.value)}
                  data-active={choice === c.value}
                  className="flex flex-col rounded-md border border-border px-2 py-1.5 text-left hover:bg-muted data-[active=true]:border-special data-[active=true]:bg-special/10"
                >
                  <span className="flex items-center gap-1 font-medium">
                    {d.status === c.value && <CheckCircle className="size-3 text-success" />}
                    {c.label}
                  </span>
                  <span className="text-[10px] text-muted-foreground">{c.hint}</span>
                </button>
              ))}
            </div>
            {(choice === "as-is" || choice === "upgrade" || choice === "vanished") && (
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">{NOTE_LABEL[choice]}</span>
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  rows={4}
                  placeholder={NOTE_PLACEHOLDER[choice]}
                  className="rounded border border-input bg-background p-2 outline-none focus:ring-2 focus:ring-ring/20"
                />
              </label>
            )}
            {choice === "upgrade" && (
              <>
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">Design (Figma link)</span>
                  <input
                    value={design}
                    onChange={(e) => setDesign(e.target.value)}
                    placeholder="https://www.figma.com/design/…"
                    className="h-7 rounded border border-input bg-background px-2 outline-none focus:ring-2 focus:ring-ring/20"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">Reference site to validate against (optional)</span>
                  <input
                    value={refUrl}
                    onChange={(e) => setRefUrl(e.target.value)}
                    placeholder="https://staging.example.com — without it, QA cannot pixel-check an upgrade"
                    className="h-7 rounded border border-input bg-background px-2 outline-none focus:ring-2 focus:ring-ring/20"
                  />
                </label>
              </>
            )}
            <Button variant="brand" size="xs" disabled={!choice} onClick={save}>
              Save decision
            </Button>
            {msg && <div className={msg.ok ? "text-success" : "text-destructive"}>{msg.text}</div>}
          </div>
        </Panel>
      </div>
    </div>
  );
}

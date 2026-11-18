import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import {
  type Capabilities,
  type Detection,
  type Gaps,
  type SiteEntry,
  type TargetInfo,
  intakeCapabilities,
  intakeDetect,
  intakeDraft,
  intakeGaps,
  intakeLaunch,
  intakeSites,
  intakeTargets,
  intakeValidate,
} from "../lib/hub.ts";
import { type Form, KIND_LABEL, RECOMMENDED, buildIntake, contractWords, emptyForm, stepProblem } from "../lib/wizard.ts";
import { Section, hscroll } from "./hub-parts.tsx";

const STEPS = ["Site", "Kind and code", "Target", "Scope", "Budget and autonomy", "Review"] as const;
const INPUT = "h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring/20";
const slugOf = (f: Form) => (f.brand || (() => { try { return new URL(f.prodUrl).hostname.replace(/^www\./, ""); } catch { return "site"; } })()).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "site";

function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );
}
const Rec = () => <Badge variant="outline" className="ml-1.5 text-[9px] text-success">recommended</Badge>;

/** Step 1: brand or URL, autocomplete, and the detection with its evidence — every signal editable below. */
function SiteStep({ f, set, caps }: { f: Form; set: (p: Partial<Form>) => void; caps: Capabilities | null }) {
  const [q, setQ] = useState(f.prodUrl || f.brand);
  const [entries, setEntries] = useState<SiteEntry[]>([]);
  const [det, setDet] = useState<Detection | null | "busy" | { error: string }>(null);
  useEffect(() => {
    if (q.trim().length < 2) return setEntries([]);
    const t = setTimeout(() => void intakeSites(q).then((r) => setEntries("entries" in r ? r.entries : [])), 300);
    return () => clearTimeout(t);
  }, [q]);
  async function detect() {
    setDet("busy");
    const r = await intakeDetect(f.prodUrl);
    setDet(r);
    if ("prodUrl" in r) {
      set({
        kind: f.kind || (r.suggestedKind === "unknown" ? "" : (r.suggestedKind as Form["kind"])),
        stack: f.stack || r.platform,
        targetId: f.targetId || (r.suggestedTarget ?? ""),
      });
    }
  }
  return (
    <div className="space-y-3">
      <Field label="Brand, site or URL" hint="Type a name to search, or paste the production URL.">
        <input value={q} onChange={(e) => { setQ(e.target.value); if (/^https?:\/\//i.test(e.target.value)) set({ prodUrl: e.target.value.trim() }); }} placeholder="acme, www.acme.com.br or https://…" className={INPUT} aria-label="Brand, site or URL" />
      </Field>
      {entries.length > 0 && (
        <ul className="space-y-1.5" aria-label="Matches">
          {entries.map((e, i) => (
            <li key={`${e.host}-${i}`}>
              <button type="button" onClick={() => { set({ prodUrl: `https://${e.host}`, brand: e.brand ?? e.site ?? f.brand }); setQ(`https://${e.host}`); setEntries([]); }} className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left text-sm hover:bg-accent/40">
                <span className="min-w-0 flex-1"><span className="font-mono text-xs">{e.host}</span>{e.title && <span className="block truncate text-[11px] text-muted-foreground">{e.title}</span>}</span>
                <Badge variant="outline" className="text-[10px]">{e.provider === "fleet" ? `deco fleet${e.site ? ` · ${e.site}` : ""}` : e.guess ? "guess from the name" : "typed"}</Badge>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11px] text-muted-foreground">
        {caps?.fleet.enabled ? "deco fleet search is on. " : <>Fleet search is off: {caps?.fleet.note ?? "…"} </>}
        Web matches are a guess from the brand name; check the page title.
      </p>
      <Field label="Production URL (the site being replaced)"><input value={f.prodUrl} onChange={(e) => set({ prodUrl: e.target.value })} placeholder="https://www.example.com" className={`${INPUT} font-mono`} aria-label="Production URL" /></Field>
      <Field label="Brand (optional)"><input value={f.brand} onChange={(e) => set({ brand: e.target.value })} className={INPUT} aria-label="Brand" /></Field>
      <Button size="sm" variant="outline" disabled={!/^https?:\/\//i.test(f.prodUrl) || det === "busy"} onClick={detect}>{det === "busy" ? "Reading the site…" : "Detect what it is built with"}</Button>
      {det && det !== "busy" && "error" in det && <p className="text-xs text-warning">Could not read the site: {det.error}</p>}
      {det && det !== "busy" && "prodUrl" in det && (
        <div className="rounded-xl border border-border bg-card p-3 text-sm">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">What the site says (editable below and on the next steps)</h3>
          <dl className="space-y-2">
            {([
              ["Platform", det.platform],
              ["Commerce", det.commerce],
              ["VTEX account", det.vtexAccount],
              ["deco site", det.decoSite],
              ["Login", det.login],
              ["Checkout owner", det.checkout],
              ["Sitemap", det.sitemap.present ? `${det.sitemap.sampled ?? "?"} URLs sampled${det.sitemap.childSitemaps ? ` · ${det.sitemap.childSitemaps} child sitemaps` : ""}` : "none found"],
              ["Suggested kind", det.suggestedKind],
              ["Suggested target", det.suggestedTarget],
            ] as Array<[string, string | undefined]>).filter(([, v]) => v).map(([k, v]) => {
              const ev = det.evidence[k.toLowerCase().replace(/ .*/, "")] ?? det.evidence[k.toLowerCase().replace(/ /g, "")] ?? [];
              return (
                <div key={k}>
                  <div className="flex gap-2"><dt className="w-32 shrink-0 text-xs text-muted-foreground">{k}</dt><dd className="font-mono text-xs">{v}</dd></div>
                  {ev.length > 0 && <ul className="ml-32 list-disc pl-4 text-[11px] text-muted-foreground">{ev.slice(0, 4).map((x, i) => <li key={i}>{x}</li>)}</ul>}
                </div>
              );
            })}
          </dl>
          {det.note && <p className="mt-2 text-[11px] text-muted-foreground">{det.note}</p>}
        </div>
      )}
      <Field label="Source stack (detected, editable)">
        <select value={f.stack} onChange={(e) => set({ stack: e.target.value })} className={INPUT} aria-label="Source stack">
          <option value="">not stated</option>
          {["deco-fresh", "vtex-io", "faststore", "wake", "salesforce-commerce", "shopify", "other"].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </Field>
    </div>
  );
}

function KindStep({ f, set }: { f: Form; set: (p: Partial<Form>) => void }) {
  return (
    <div className="space-y-3">
      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Kind of migration</legend>
        {(Object.keys(KIND_LABEL) as Array<keyof typeof KIND_LABEL>).map((k) => (
          <label key={k} className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
            <input type="radio" name="kind" checked={f.kind === k} onChange={() => set({ kind: k })} className="mt-1" />
            {KIND_LABEL[k]}
          </label>
        ))}
      </fieldset>
      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Source code access</legend>
        {([["repo", "We have the source code"], ["none", "No code access — the live site is the source"]] as const).map(([v, l]) => (
          <label key={v} className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
            <input type="radio" name="code" checked={f.codeAccess === v} onChange={() => set({ codeAccess: v })} />{l}
          </label>
        ))}
      </fieldset>
      {f.codeAccess === "repo" && <Field label="Source repo" hint="owner/name, a git URL or a local path. Cloned read-only."><input value={f.sourceRepo} onChange={(e) => set({ sourceRepo: e.target.value })} className={`${INPUT} font-mono`} aria-label="Source repo" /></Field>}
    </div>
  );
}

function TargetStep({ f, set, targets }: { f: Form; set: (p: Partial<Form>) => void; targets: TargetInfo[] }) {
  return (
    <div className="space-y-3">
      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Target</legend>
        {targets.map((t) => (
          <label key={t.id} className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
            <input type="radio" name="target" checked={f.targetId === t.id} onChange={() => set({ targetId: t.id })} />
            <span className="min-w-0 flex-1">{t.label}<span className="ml-2 font-mono text-[11px] text-muted-foreground">{t.id}</span></span>
            {t.platformLogin && <Badge variant="outline" className="text-[10px]">login + checkout on the platform</Badge>}
          </label>
        ))}
      </fieldset>
      <Field label="Commerce backend of the new store"><select value={f.commerce} onChange={(e) => set({ commerce: e.target.value as Form["commerce"] })} className={INPUT} aria-label="Commerce backend"><option value="">same as today / not stated</option><option value="vtex">vtex</option><option value="nuvemshop">nuvemshop</option></select></Field>
      <Field label="Target repo (optional)" hint="Empty: the run creates it (you pre-authorise that on the autonomy step)."><input value={f.targetRepo} onChange={(e) => set({ targetRepo: e.target.value })} className={`${INPUT} font-mono`} aria-label="Target repo" /></Field>
    </div>
  );
}

function ScopeStep({ f, set }: { f: Form; set: (p: Partial<Form>) => void }) {
  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.cmsContent} onChange={(e) => set({ cmsContent: e.target.checked })} /> Migrate the CMS content too</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.catalog} onChange={(e) => set({ catalog: e.target.checked })} /> Move the product catalog (only on a backend change)</label>
      <Field label={<>Stage<Rec /></>}><select value={f.stage} onChange={(e) => set({ stage: e.target.value as Form["stage"] })} className={INPUT} aria-label="Stage"><option value="">not stated</option><option value="pages">pages</option><option value="components">components</option><option value="polish">polish</option></select></Field>
      <Field label={<>Fixes<Rec /></>}><select value={f.prMode} onChange={(e) => set({ prMode: e.target.value as Form["prMode"] })} className={INPUT} aria-label="PR mode"><option value="">not stated</option><option value="merge">merge reviewed fixes as they pass</option><option value="stack">stack into one combined preview</option></select></Field>
      <Field label="Priority pages" hint="One per line or comma-separated, in order. Empty: discovery finds them."><textarea value={f.pages} onChange={(e) => set({ pages: e.target.value })} rows={3} placeholder="/, /cart" className={`${INPUT} h-auto py-2 font-mono`} aria-label="Priority pages" /></Field>
    </div>
  );
}

function BudgetStep({ f, set }: { f: Form; set: (p: Partial<Form>) => void }) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Field label={<>Fix rounds<Rec /></>}><input inputMode="numeric" value={f.fixRounds} onChange={(e) => set({ fixRounds: e.target.value })} className={INPUT} aria-label="Fix rounds" /></Field>
        <Field label={<>Agents in parallel<Rec /></>}><input inputMode="numeric" value={f.maxParallel} onChange={(e) => set({ maxParallel: e.target.value })} className={INPUT} aria-label="Agents in parallel" /></Field>
      </div>
      <Field label={<>Bug-hunt minutes per round<Rec /></>} hint="0 turns the hunter off."><input inputMode="numeric" value={f.huntMinutes} onChange={(e) => set({ huntMinutes: e.target.value })} className={INPUT} aria-label="Hunt minutes" /></Field>
      <Field label={<>Autonomy<Rec /></>}><select value={f.mode} onChange={(e) => set({ mode: e.target.value as Form["mode"] })} className={INPUT} aria-label="Autonomy"><option value="">not stated (discovery asks)</option><option value="autonomous">autonomous — runs without asking</option><option value="supervised">supervised — asks at each decision</option></select></Field>
      {f.mode === "autonomous" && (
        <>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={f.delegate} onChange={(e) => set({ delegate: e.target.checked })} /><span>Let it settle as-is / upgrade decisions itself<span className="block text-[11px] text-muted-foreground">Each one is recorded with its reason and can be reversed. Off (recommended): you decide.</span></span></label>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={f.allowCreateRepo} onChange={(e) => set({ allowCreateRepo: e.target.checked })} /><span>Pre-authorise creating the target repository<span className="block text-[11px] text-muted-foreground">The hard stop <code>create-repo:{slugOf(f)}</code>, named, so the run does not park on it.</span></span></label>
        </>
      )}
      <Field label="Notes for the run (optional)"><textarea value={f.notes} onChange={(e) => set({ notes: e.target.value })} rows={2} className={`${INPUT} h-auto py-2`} aria-label="Notes" /></Field>
    </div>
  );
}

function ReviewStep({ f, targets, caps }: { f: Form; targets: TargetInfo[]; caps: Capabilities | null }) {
  const intake = useMemo(() => buildIntake(f, slugOf(f)), [f]);
  const [gaps, setGaps] = useState<Gaps | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [who, setWho] = useState("");
  const [admin, setAdmin] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string; id?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void intakeValidate(intake).then((r) => setErrors("errors" in r && Array.isArray(r.errors) ? r.errors : []));
    void intakeGaps(intake).then((r) => setGaps("gaps" in r ? r.gaps : null));
  }, [intake]);
  const target = targets.find((t) => t.id === f.targetId);
  async function draft() {
    setBusy(true);
    const r = await intakeDraft(intake, slugOf(f));
    setBusy(false);
    setMsg("path" in r ? { ok: true, text: `Draft saved on the hub host: ${r.path}` } : { ok: false, text: r.error });
  }
  async function launch() {
    setBusy(true);
    const r = await intakeLaunch(intake, admin, who.trim(), slugOf(f));
    setBusy(false);
    setMsg("id" in r ? { ok: true, text: `Launched. tmux session ${r.session}; /parity:migrate ${r.migrate}.`, id: r.id } : { ok: false, text: r.error });
  }
  return (
    <div className="space-y-3">
      <Section title="The contract, in plain words">
        <ul className="list-disc space-y-1.5 pl-4 text-sm">{contractWords(f, target).map((w, i) => <li key={i}>{w}</li>)}</ul>
      </Section>
      <Section title="What discovery will still ask" right={gaps ? `${gaps.ask.length} item(s)` : undefined}>
        {gaps ? (
          gaps.ask.length ? <ul className="list-disc space-y-0.5 pl-4 text-sm">{gaps.ask.map((a) => <li key={a}>{a}</li>)}</ul> : <p className="text-sm text-muted-foreground">Nothing: the run goes straight to work.</p>
        ) : <p className="text-sm text-muted-foreground">Checking…</p>}
        {gaps && !gaps.sendContract && <p className="mt-1 text-xs text-muted-foreground">No contract message will be sent: it was confirmed here.</p>}
      </Section>
      {errors.length > 0 && <div role="alert" className="rounded-xl border border-destructive/50 bg-destructive/10 p-3 text-sm"><b>Not valid yet</b><ul className="list-disc pl-4">{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      <Section title="Launch or save">
        <div className="space-y-3">
          <Field label="Your name (confirms the contract above)"><input value={who} onChange={(e) => setWho(e.target.value)} className={INPUT} aria-label="Your name" /></Field>
          {caps?.launch ? (
            <Field label="Admin token" hint="Launching starts a Claude Code session on the hub host; the hub token alone cannot."><input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} className={INPUT} aria-label="Admin token" autoComplete="off" /></Field>
          ) : <p className="text-xs text-muted-foreground">Launching is off on this hub (no admin token configured). You can still save a draft.</p>}
          <div className="flex flex-wrap gap-2">
            <Button variant="brand" size="sm" disabled={busy || !caps?.launch || !admin || !who.trim() || errors.length > 0} onClick={launch}>Launch</Button>
            <Button variant="outline" size="sm" disabled={busy || errors.length > 0} onClick={draft}>Save draft</Button>
          </div>
          {msg && <p role="status" className={`text-sm ${msg.ok ? "text-success" : "text-destructive"}`}>{msg.text}{msg.id && <> <a className="underline" href="/">Open the home</a></>}</p>}
        </div>
      </Section>
    </div>
  );
}

export function Wizard() {
  const [step, setStep] = useState(0);
  const [f, setF] = useState<Form>(emptyForm);
  const [targets, setTargets] = useState<TargetInfo[]>([]);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const set = (p: Partial<Form>) => setF((x) => ({ ...x, ...p }));
  useEffect(() => {
    void intakeTargets().then((r) => Array.isArray(r) && setTargets(r));
    void intakeCapabilities().then((r) => "launch" in r && setCaps(r));
  }, []);
  const problem = stepProblem(step, f);
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex h-12 items-center gap-2 border-b border-border px-3 sm:px-4">
        <a href="/" className="rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">← all</a>
        <div className="size-5 rounded-md bg-brand" />
        <span className="font-semibold tracking-tight">New migration</span>
      </header>
      <div className="mx-auto w-full max-w-2xl space-y-3 p-3 sm:p-4">
        <ol ref={hscroll} className="hscroll flex gap-1.5" aria-label="steps">
          {STEPS.map((s, i) => (
            <li key={s} aria-current={i === step ? "step" : undefined} className={`flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] ${i === step ? "border-brand bg-brand/15 font-semibold" : i < step ? "border-success/40 text-success" : "border-border text-muted-foreground"}`}>
              <span className="font-mono text-[9px] opacity-60">{i + 1}</span>{s}
            </li>
          ))}
        </ol>
        <h2 className="text-sm font-semibold">{STEPS[step]}</h2>
        {step === 0 && <SiteStep f={f} set={set} caps={caps} />}
        {step === 1 && <KindStep f={f} set={set} />}
        {step === 2 && <TargetStep f={f} set={set} targets={targets} />}
        {step === 3 && <ScopeStep f={f} set={set} />}
        {step === 4 && <BudgetStep f={f} set={set} />}
        {step === 5 && <ReviewStep f={f} targets={targets} caps={caps} />}
        {problem && step < 5 && <p className="text-xs text-warning">{problem}</p>}
        <div className="flex justify-between pt-2">
          <Button variant="ghost" size="sm" disabled={step === 0} onClick={() => setStep(step - 1)}>Back</Button>
          {step < 5 && <Button variant="brand" size="sm" disabled={!!problem} onClick={() => setStep(step + 1)}>Next</Button>}
        </div>
        {step === 4 && <p className="text-[11px] text-muted-foreground">Recommended values are prefilled ({Object.entries(RECOMMENDED).filter(([k]) => ["fixRounds", "maxParallel", "huntMinutes"].includes(k)).map(([k, v]) => `${k} ${v}`).join(", ")}); clear a field to leave it for discovery to ask.</p>}
      </div>
    </div>
  );
}

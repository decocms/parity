/**
 * Nova migração (#1065): uma tela, de cima para baixo — a loja, o destino, como, onde fica o código, todas as
 * opções (fechadas) e o botão. O que a tela mantém:
 * - a detecção roda ao escolher uma sugestão, colar um endereço ou apertar Enter, sem botão; uma resposta que
 *   chega depois de a pessoa trocar a loja é descartada (`latest`), nunca escreve por cima da nova;
 * - um preset só preenche opções que já existem (`PRESETS`); mudar uma delas mostra "personalizado (n)";
 * - o botão nunca fica cinza sem motivo: diz o que falta e leva até lá (`missing`);
 * - um clique lança, confirma o contrato e inicia a execução (`start: true`); se um passo depois do lançamento
 *   falha, a migração existe e a página vai para ela dizendo o que falta;
 * - o token de admin (hub sem login) fica só na memória desta página: no mesmo endereço do hub estão as abas dos
 *   sites comparados, que leem o `sessionStorage` dele. O navegador que abriu o endereço que `parity hub` imprime
 *   não tem token a digitar (`asksAdminToken`);
 * - o destino recomendado vem marcado (`detected`), e a escolha da pessoa nunca é trocada por uma leitura.
 */
import { Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import {
  type Capabilities,
  type Detection,
  type DesignUploaded,
  type SiteEntry,
  type StoreRow,
  type StoreRows,
  type TargetInfo,
  intakeCapabilities,
  intakeDetect,
  intakeDraft,
  intakeLaunch,
  intakeSites,
  intakeTargets,
  loadCapacity,
  loadStoreRows,
  uploadDesign,
} from "../lib/hub.ts";
import { fitChip } from "../lib/machine.ts";
import { DEFAULT_MILESTONE } from "../../../parity/src/migrate/milestones.ts";
import {
  type Field,
  type Form,
  KIND_WORD,
  type Kind,
  PLATFORM_OF_TARGET,
  PLATFORM_WORD,
  type Platform,
  type PresetId,
  applyPreset,
  brandOf,
  buildIntake,
  changedOptions,
  contractWords,
  deriveKind,
  detected,
  dollars,
  emptyForm,
  foundLine,
  latest,
  launchNoteQuery,
  matchStoreRows,
  missing,
  needsCode,
  newRepoName,
  optimizeBlocked,
  otherStore,
  recommendedTarget,
  slugOf,
  summary,
  toUrl,
} from "../lib/wizard.ts";
import { adminSeed, asksAdminToken, mayOperate } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { AccountChip } from "./auth-gate.tsx";
import { StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

const T = S.form;
const INPUT = "h-11 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/40";
const SELECT = `${INPUT} pr-8`;
// The chat and the settings keep the admin token for the tab here. This page only reads it: see the header.
const KEY = "parity-admin";
const PLATFORMS: Array<Exclude<Platform, "">> = ["vtex-io", "deco-fresh", "deco-tanstack", "faststore", "wake", "shopify", "unknown"];

type Det = { s: "idle" } | { s: "busy" } | { s: "done"; d: Detection } | { s: "failed"; error: string };

function Block({ n, title, children, id }: { n: number; title: string; children: ReactNode; id?: string }) {
  return (
    <section aria-labelledby={`${id ?? `b${n}`}-h`} className="space-y-3">
      <h2 id={`${id ?? `b${n}`}-h`} className="flex items-baseline gap-2 text-base font-semibold tracking-tight">
        <span className="text-xs font-medium tabular-nums text-muted-foreground">{n}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Labeled({ label, hint, children, htmlFor }: { label: ReactNode; hint?: ReactNode; children: ReactNode; htmlFor: string }) {
  return (
    <div className="space-y-1">
      <label htmlFor={htmlFor} className="block text-sm font-medium">{label}</label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A real radio inside a card: arrows move between them, the ring shows where the keyboard is. */
function RadioCard({ name, checked, onChange, title, line, badge, id, children, disabled }: { name: string; checked: boolean; onChange: () => void; title: string; line?: string; badge?: ReactNode; id?: string; children?: ReactNode; disabled?: boolean }) {
  return (
    <label className={`flex min-h-11 flex-col gap-1 rounded-xl border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50 ${disabled ? "cursor-not-allowed border-dashed border-border opacity-70" : checked ? "cursor-pointer border-brand bg-brand/10" : "cursor-pointer border-border bg-card hover:bg-accent/40"}`}>
      <span className="flex items-start gap-2">
        <input id={id} type="radio" name={name} checked={checked} onChange={onChange} disabled={disabled} className="mt-1 size-4 shrink-0 accent-brand" />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">{title}</span>
          {line && <span className="mt-0.5 block text-xs text-muted-foreground">{line}</span>}
        </span>
      </span>
      {badge && <span className="ml-6 flex flex-wrap gap-1.5">{badge}</span>}
      {children}
    </label>
  );
}

/** A suggestion of either kind: a store from the organization's own list, or a site directory's entry. */
type Suggestion = { from: "list"; row: StoreRow } | { from: "directory"; entry: SiteEntry };

/**
 * The store: one field, suggestions under it, and the detection's one line. The organization's own list of stores,
 * when an admin configured one, is read once and shown above the others, before anything is typed; a list that
 * failed costs the form nothing but one quiet line.
 */
function StoreBlock({ f, set, det, onPick, onType, onDetect }: { f: Form; set: (p: Partial<Form>) => void; det: Det; onPick: (url: string, brand?: string) => void; onType: (q: string) => void; onDetect: () => void }) {
  const [q, setQ] = useState("");
  const [entries, setEntries] = useState<SiteEntry[]>([]);
  const [own, setOwn] = useState<StoreRows>({ configured: false });
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState(false);
  const list = useId();
  const search = useRef(latest());
  useEffect(() => void loadStoreRows().then(setOwn), []);
  useEffect(() => {
    const t = search.current.next();
    if (q.trim().length < 2 || toUrl(q)) return setEntries([]);
    const h = setTimeout(() => void intakeSites(q).then((r) => search.current.isCurrent(t) && setEntries("entries" in r ? r.entries.filter((e) => e.host) : [])), 250);
    return () => clearTimeout(h);
  }, [q]);
  const fromList = own.configured ? matchStoreRows(own.rows, q) : [];
  const listed = new Set(fromList.map((r) => r.host));
  const shown: Suggestion[] = open
    ? [...fromList.map((row) => ({ from: "list" as const, row })), ...entries.filter((e) => !listed.has(e.host ?? "")).map((entry) => ({ from: "directory" as const, entry }))]
    : [];
  const pick = (s: Suggestion) => {
    const [url, host, brand] = s.from === "list" ? [s.row.url, s.row.host, s.row.name] : [`https://${s.entry.host}`, s.entry.host ?? "", s.entry.brand ?? s.entry.site];
    setQ(host);
    setOpen(false);
    onPick(url, brand);
  };
  function key(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" && shown.length) {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, shown.length - 1));
    } else if (e.key === "ArrowUp" && shown.length) {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Escape") setOpen(false);
    else if (e.key === "Enter") {
      e.preventDefault();
      // An empty field opens the list but Enter there picks nothing: the person has not chosen yet.
      const chosen = shown[active] ?? (q.trim() && !toUrl(q) ? shown[0] : undefined);
      if (chosen) return pick(chosen);
      const url = toUrl(q);
      if (url) {
        setOpen(false);
        onPick(url);
      }
    }
  }
  const d = det.s === "done" ? det.d : null;
  return (
    <div className="space-y-2">
      <div className="relative">
        <label htmlFor="f-store" className="sr-only">{T.storeHint}</label>
        <input
          id="f-store"
          // biome-ignore lint/a11y/noAutofocus: the one field the page is for; nothing above it to read first
          autoFocus
          role="combobox"
          aria-expanded={shown.length > 0}
          aria-controls={list}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 && shown[active] ? `${list}-${active}` : undefined}
          aria-describedby="f-store-status"
          value={q}
          placeholder={T.storePlaceholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(-1);
            setOpen(true);
            onType(e.target.value);
          }}
          onPaste={(e) => {
            const url = toUrl(e.clipboardData.getData("text"));
            if (!url) return;
            e.preventDefault();
            setQ(e.clipboardData.getData("text").trim());
            setOpen(false);
            onPick(url);
          }}
          onKeyDown={key}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          className="h-12 w-full rounded-xl border border-input bg-background px-4 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        />
        {shown.length > 0 && (
          <ul id={list} role="listbox" aria-label={T.suggestions} className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
            {shown.map((s, i) => (
              <Fragment key={s.from === "list" ? s.row.url : `${s.entry.host}-${i}`}>
                {/* The two groups are labelled only when the list has something to show: otherwise it is today's list. */}
                {fromList.length > 0 && (i === 0 || (s.from === "directory" && shown[i - 1]?.from === "list")) && (
                  <li role="presentation" className="px-4 pt-2 pb-1 text-xs font-medium text-muted-foreground">{s.from === "list" ? T.fromList : T.fromOthers}</li>
                )}
                <li
                  id={`${list}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseDown={(ev) => {
                    ev.preventDefault();
                    pick(s);
                  }}
                  className={`flex min-h-11 cursor-pointer items-center gap-2 px-4 py-2 text-sm ${i === active ? "bg-accent" : "hover:bg-accent/60"}`}
                >
                  {s.from === "list" ? (
                    <>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{s.row.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">{s.row.host}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">{[s.row.platform, s.row.status].filter(Boolean).join(" · ")}</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{s.entry.host}</span>
                        {s.entry.title && <span className="block truncate text-xs text-muted-foreground">{s.entry.title}</span>}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">{s.entry.provider === "fleet" ? T.fromFleet(s.entry.site) : T.fromGuess}</span>
                    </>
                  )}
                </li>
              </Fragment>
            ))}
          </ul>
        )}
      </div>
      {own.configured && own.error && <p className="text-xs text-muted-foreground" data-testid="list-failed">{T.listFailed}</p>}
      <div id="f-store-status" aria-live="polite" className="min-h-5 text-sm">
        {det.s === "busy" && <p className="flex items-center gap-2 text-muted-foreground"><span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />{T.reading}</p>}
        {d && (
          <details className="group">
            <summary className="min-h-11 cursor-pointer list-none py-2.5">
              <span data-testid="found">{foundLine(d)}</span> <span className="whitespace-nowrap text-xs text-muted-foreground underline underline-offset-2">{T.details}</span>
            </summary>
            <dl className="mt-2 space-y-1.5 rounded-lg bg-muted/60 p-3 text-xs">
              {Object.entries(d.evidence).filter(([, v]) => v.length).map(([k, v]) => (
                <div key={k} className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
                  <dt className="w-28 shrink-0 text-muted-foreground">{k}</dt>
                  <dd className="min-w-0 break-words font-mono">{v.slice(0, 4).join(" · ")}</dd>
                </div>
              ))}
              {d.note && <p className="pt-1 text-muted-foreground">{d.note}</p>}
            </dl>
          </details>
        )}
        {det.s === "failed" && <p role="alert" className="text-tone-warn">{T.readFailed(det.error)}</p>}
        {det.s === "idle" && f.prodUrl && !f.platform && (
          <button type="button" onClick={onDetect} className="inline-flex min-h-11 items-center text-sm underline underline-offset-2">{T.read}</button>
        )}
      </div>
      {(det.s === "failed" || (d && d.platform === "unknown")) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor="f-platform">{T.sayPlatform}</label>
          <select id="f-platform" value={f.platform === "unknown" && det.s === "failed" ? "" : f.platform} onChange={(e) => set({ platform: e.target.value as Platform })} className={`${SELECT} w-auto`}>
            <option value="">—</option>
            {PLATFORMS.map((p) => <option key={p} value={p}>{p === "unknown" ? T.platformOther : PLATFORM_WORD[p]}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

/** A Figma .fig: staged on the hub host (streamed, with progress), then its frames to pick from. */
function DesignUpload({ f, set, caps, token }: { f: Form; set: (p: Partial<Form>) => void; caps: Capabilities | null; token: string }) {
  const [progress, setProgress] = useState<number | null>(null);
  const [up, setUp] = useState<DesignUploaded | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const can = caps?.design?.upload ?? false;
  async function pick(file: File | undefined) {
    if (!file) return;
    setErr(null);
    setUp(null);
    setProgress(0);
    const name = file.name.replace(/\.fig$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "design";
    const r = await uploadDesign(file, name, token, f.designPublish, setProgress);
    setProgress(null);
    if ("error" in r) return setErr(r.error);
    setUp(r);
    set({ designFile: r.path, designName: file.name, designFrames: [], designPages: r.pages, designRemoteId: r.published?.fileId ?? "" });
  }
  const toggle = (id: string) => set({ designFrames: f.designFrames.includes(id) ? f.designFrames.filter((x) => x !== id) : [...f.designFrames, id] });
  return (
    <div className="space-y-3 rounded-xl bg-muted/50 p-3">
      {!can && <p className="text-xs text-muted-foreground">{T.designUploadOff}</p>}
      {can && !token && <p className="text-xs text-tone-warn">{T.designTokenFirst}</p>}
      <label className="flex min-h-11 items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1 size-4" checked={f.designPublish} disabled={!caps?.design?.publish} onChange={(e) => set({ designPublish: e.target.checked })} />
        <span>{T.designPublish}<span className="block text-xs text-muted-foreground">{caps?.design?.publish ? T.designPublishOn : T.designPublishOff}</span></span>
      </label>
      <div className="space-y-1">
        <p className="text-sm font-medium">{T.designFile}</p>
        {/* The browser's own file button speaks the browser's language: this one speaks the page's. */}
        <label className={`inline-flex min-h-11 items-center gap-2 rounded-lg border border-input bg-background px-4 text-sm font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50 ${!can || !token || progress !== null ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-accent"}`}>
          <input id="f-design" type="file" accept=".fig" disabled={!can || !token || progress !== null} onChange={(e) => void pick(e.target.files?.[0])} className="sr-only" />
          {f.designName ? T.designChange : T.designChoose}
        </label>
        <p className="text-xs text-muted-foreground">{T.designFileHint}</p>
      </div>
      {progress !== null && (
        <div role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100} className="h-2 overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-brand transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
      {err && <p role="alert" className="text-xs text-tone-bad">{err}</p>}
      {f.designFile && (
        <div className="space-y-2 text-sm">
          <p role="status">
            {T.designFound(f.designName, f.designPages.length, f.designPages.reduce((n, p) => n + p.frames.length, 0))}{" "}
            <button type="button" className="text-xs underline" onClick={() => { setUp(null); set({ designFile: "", designName: "", designFrames: [], designPages: [], designRemoteId: "" }); }}>{T.designRemove}</button>
          </p>
          {up?.publishError && <p className="text-xs text-tone-warn">{T.designNotPublished(up.publishError)}</p>}
          {f.designPages.length > 0 && (
            <div className="max-h-60 space-y-2 overflow-auto rounded-lg bg-background p-2">
              <p className="text-xs text-muted-foreground">{T.designFrames}</p>
              {f.designPages.map((p) => (
                <fieldset key={p.id}>
                  <legend className="text-xs font-semibold">{p.name ?? p.id}</legend>
                  {p.frames.map((fr) => (
                    <label key={fr.id} className="flex min-h-9 items-center gap-2 text-xs">
                      <input type="checkbox" checked={f.designFrames.includes(fr.id)} onChange={() => toggle(fr.id)} />
                      <span className="min-w-0 flex-1 truncate">{fr.name ?? fr.id}</span>
                      {fr.width ? <span className="font-mono text-muted-foreground">{fr.width}×{fr.height}</span> : null}
                    </label>
                  ))}
                </fieldset>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Select<V extends string>({ id, label, value, onChange, options, hint }: { id: string; label: string; value: V; onChange: (v: V) => void; options: Array<[V, string]>; hint?: string }) {
  return (
    <Labeled label={label} hint={hint} htmlFor={id}>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as V)} className={SELECT}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </Labeled>
  );
}
function Check({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex min-h-11 items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1 size-4 shrink-0" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}{hint && <span className="block text-xs text-muted-foreground">{hint}</span>}</span>
    </label>
  );
}
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</legend>
      {children}
    </fieldset>
  );
}

/** Everything the old steps asked, closed by default, grouped. */
function AllOptions({ f, set, open, setOpen }: { f: Form; set: (p: Partial<Form>) => void; open: boolean; setOpen: (v: boolean) => void }) {
  const n = changedOptions(f).length;
  const derived = deriveKind(f);
  /** Only make it faster: no kind to pick, no new store's backend, content or catalog, no repository to create. */
  const opt = f.preset === "optimize";
  const [draft, setDraft] = useState<string | null>(null);
  const num = (k: "fixRounds" | "maxParallel" | "huntMinutes", label: string, hint?: string) => (
    <Labeled label={label} hint={hint} htmlFor={`f-${k}`}>
      <input id={`f-${k}`} inputMode="numeric" value={f[k]} onChange={(e) => set({ [k]: e.target.value })} className={INPUT} />
    </Labeled>
  );
  return (
    <details open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} className="rounded-xl border border-border bg-card">
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-4 py-2 text-sm font-semibold">
        {T.all}
        <span className={`text-xs font-normal ${n ? "text-tone-info" : "text-muted-foreground"}`}>{T.changed(n)}</span>
      </summary>
      <div className="grid gap-6 border-t border-border p-4 sm:grid-cols-2">
        <Group title={T.groups.scope}>
          {!opt && <Select id="f-kind" label={T.kind} value={f.kind} onChange={(v) => set({ kind: v })} options={[["", derived ? T.kindAuto(KIND_WORD[derived]) : T.kindUnknown], ...(Object.keys(KIND_WORD) as Kind[]).map((k): [Kind, string] => [k, KIND_WORD[k]])]} />}
          <Labeled label={T.brand} htmlFor="f-brand"><input id="f-brand" value={f.brand} onChange={(e) => set({ brand: e.target.value })} className={INPUT} /></Labeled>
          {!opt && <Select id="f-commerce" label={T.commerce} value={f.commerce} onChange={(v) => set({ commerce: v })} options={[["", T.commerceSame], ["vtex", "VTEX"], ["nuvemshop", "Nuvemshop"]]} />}
          <Select id="f-navigation" label={T.navigation} value={f.navigation} onChange={(v) => set({ navigation: v })} options={[["as-source", T.navAsSource], ["decide", T.navDecide]]} />
          <Select id="f-rendering" label={T.rendering} value={f.rendering} onChange={(v) => set({ rendering: v })} options={[["as-source", T.renderAsSource], ["free", T.renderFree]]} />
          <Select id="f-markup" label={T.markup} value={f.markup} onChange={(v) => set({ markup: v })} options={[["as-source", T.markupAsSource], ["free", T.markupFree], ["", T.markupNone]]} />
          <Select id="f-stage" label={T.stage} value={f.stage} onChange={(v) => set({ stage: v })} options={(["pages", "components", "polish"] as const).map((k): [Form["stage"], string] => [k, T.stages[k] ?? k])} />
          {!opt && <Check checked={f.cmsContent} onChange={(v) => set({ cmsContent: v })} label={T.cms} />}
          {!opt && <Check checked={f.catalog} onChange={(v) => set({ catalog: v })} label={T.catalog} />}
          <Labeled label={T.milestone(DEFAULT_MILESTONE.name)} hint={T.milestoneHint} htmlFor="f-mpages"><input id="f-mpages" value={f.milestonePages} onChange={(e) => set({ milestonePages: e.target.value })} className={INPUT} /></Labeled>
          <Labeled label={T.flows} htmlFor="f-mflows"><input id="f-mflows" value={f.milestoneFlows} onChange={(e) => set({ milestoneFlows: e.target.value })} className={INPUT} /></Labeled>
          <Labeled label={T.pages} hint={T.pagesHint} htmlFor="f-pages"><input id="f-pages" value={f.pages} placeholder="/, /cart" onChange={(e) => set({ pages: e.target.value })} className={INPUT} /></Labeled>
        </Group>
        <div className="space-y-6">
          <Group title={T.groups.pace}>
            <div className="grid grid-cols-2 gap-3">{num("fixRounds", T.rounds)}{num("maxParallel", T.agents, "Vazio: o que cada computador aguenta")}</div>
            {num("huntMinutes", T.hunt, T.huntHint)}
            <Labeled label={T.maxUsd} hint={f.maxUsd.trim() && !dollars(f.maxUsd) ? T.maxUsdBad : T.maxUsdHint} htmlFor="f-maxUsd">
              <input id="f-maxUsd" inputMode="decimal" value={f.maxUsd} placeholder={T.maxUsdNone} onChange={(e) => set({ maxUsd: e.target.value })} className={INPUT} />
            </Labeled>
            <Select id="f-prmode" label={T.prMode} value={f.prMode} onChange={(v) => set({ prMode: v })} options={[["merge", T.prMerge], ["stack", T.prStack]]} />
            <Check checked={f.hubMerges} onChange={(v) => set({ hubMerges: v })} label={T.hubMerges} hint={T.hubMergesHint} />
          </Group>
          <Group title={T.groups.autonomy}>
            <Select id="f-mode" label={T.mode} value={f.mode} onChange={(v) => set({ mode: v })} options={[["autonomous", T.modeAuto], ["supervised", T.modeSupervised]]} />
            {f.mode === "autonomous" && <Check checked={f.delegate} onChange={(v) => set({ delegate: v })} label={T.delegate} hint={T.delegateHint} />}
            {f.repoMode === "new" && !opt && <Check checked={f.allowCreateRepo} onChange={(v) => set({ allowCreateRepo: v })} label={T.createRepo} hint={T.createRepoHint} />}
            <Labeled label={T.notes} htmlFor="f-notes"><textarea id="f-notes" rows={2} value={f.notes} onChange={(e) => set({ notes: e.target.value })} className={`${INPUT} h-auto py-2`} /></Labeled>
          </Group>
          <Group title={T.groups.accounts}>
            <a href="/settings#contas" className="inline-flex min-h-11 items-center text-sm underline underline-offset-2">{T.accountsLink}</a>
          </Group>
          <div>
            <Button variant="outline" size="lg" onClick={() => void intakeDraft(buildIntake(f), slugOf(f)).then((r) => setDraft("path" in r ? T.draftSaved(r.path) : r.error))}>{T.draft}</Button>
            {draft && <p role="status" className="mt-2 break-all text-xs text-muted-foreground">{draft}</p>}
          </div>
        </div>
      </div>
    </details>
  );
}

/** One chip, only when the machine cannot start a run now: a row of green "ok"s is noise on this page. */
function MachineAlert() {
  const c = usePoll(loadCapacity, 0, 15_000);
  if (!c || c.slots >= 1) return null;
  const fit = fitChip(c);
  return <StatusChip tone="bad" title={fit.title}><span data-testid="machine-alert">{T.machine}: {fit.text.replace("sem folga · ", "falta ")}</span></StatusChip>;
}

/** Where a missing item lives on the page. */
const FIELD_ID: Record<Field, string> = {
  store: "f-store",
  platform: "f-platform",
  design: "f-design",
  code: "f-code",
  target: "f-target-0",
  repo: "f-repo",
  commerce: "f-commerce",
  maxUsd: "f-maxUsd",
  token: "f-token",
  blocked: "f-alert",
};

export function Wizard() {
  const [f, setF] = useState<Form>(emptyForm);
  const set = (p: Partial<Form>) => setF((x) => ({ ...x, ...p }));
  // Read once, never written: see the header. Signed in, there is no token, only the person's role.
  const [token, setToken] = useState(() => adminSeed(sessionStorage.getItem(KEY) ?? ""));
  // Asked once, when the page came without it, and kept on screen while it is typed (not only while empty).
  const [asksToken] = useState(() => asksAdminToken() && !token);
  const [targets, setTargets] = useState<TargetInfo[] | null>(null);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [det, setDet] = useState<Det>({ s: "idle" });
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(latest());
  useEffect(() => {
    void intakeTargets().then((r) => setTargets(Array.isArray(r) ? r : []));
    void intakeCapabilities().then((r) => "launch" in r && setCaps(r));
  }, []);

  async function detect(url: string) {
    const ticket = seq.current.next();
    setDet({ s: "busy" });
    const r = await intakeDetect(url, f.sourceRepo.trim() !== "");
    if (!seq.current.isCurrent(ticket)) return;
    if ("error" in r) return setDet({ s: "failed", error: r.error });
    setDet({ s: "done", d: r });
    setF((x) => detected(x, r));
  }
  function pickStore(url: string, brand?: string) {
    setError(null);
    setF((x) => otherStore(x, url, brand));
    void detect(url);
  }
  function typed(q: string) {
    const url = toUrl(q);
    if (url === f.prodUrl) return;
    // Whatever was being read is about another store now: its answer is dropped (`seq`) and the line cleared.
    seq.current.next();
    setDet({ s: "idle" });
    setF((x) => otherStore(x, url ?? ""));
  }

  const recommended = det.s === "done" ? recommendedTarget(det.d) : undefined;
  const target = targets?.find((t) => t.id === f.targetId);
  const launchOff = caps !== null && !caps.launch;
  const blocked = launchOff ? T.launchOffButton : caps?.blocked ? T.blockedButton : null;
  const needsToken = asksAdminToken() && !token;
  const gap = missing(f, { detection: det.s, needsToken, blocked });
  const changed = changedOptions(f).length;
  const intake = useMemo(() => buildIntake(f), [f]);
  const optimize = f.preset === "optimize";

  function goTo(field: Field) {
    if (field === "store" && f.prodUrl && !f.platform && det.s === "idle") return void detect(f.prodUrl);
    const show = () => {
      const el = document.getElementById(FIELD_ID[field]);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      el?.focus({ preventScroll: true });
      return Boolean(el);
    };
    // A field inside the closed options exists only once they open: then on the next tick.
    if (field === "commerce" || field === "maxUsd") setOptionsOpen(true);
    if (!show()) setTimeout(show, 0);
  }

  async function start() {
    if (gap) return goTo(gap.field);
    if (busy) return;
    setBusy(true);
    setError(null);
    const r = await intakeLaunch(intake, token, slugOf(f), true);
    if ("error" in r && !("id" in r)) {
      setBusy(false);
      return setError(r.error);
    }
    const done = r as Exclude<typeof r, { error: string; errors?: string[] }>;
    location.assign(`/m/${encodeURIComponent(done.id)}/${launchNoteQuery(done)}`);
  }

  const atRoot = location.pathname === "/";
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex min-h-12 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 sm:px-4">
        {!atRoot && <a href="/?todas" className="inline-flex min-h-11 items-center rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground">{T.back}</a>}
        <div className="size-5 rounded-md bg-brand" />
        <h1 className="font-semibold tracking-tight">{T.title}</h1>
        <div className="ml-auto flex items-center gap-2"><MachineAlert /><AccountChip /></div>
      </header>
      {!mayOperate() ? (
        <p className="mx-auto w-full max-w-2xl p-4 text-sm text-muted-foreground" data-testid="operator-only">{S.auth.operatorOnly}</p>
      ) : (
        <main className="mx-auto w-full max-w-2xl px-4 pb-4 pt-6">
          {(launchOff || caps?.blocked) && (
            <div id="f-alert" tabIndex={-1} role="alert" className="mb-6 rounded-xl bg-destructive/10 p-3 text-sm outline-none">
              {launchOff ? T.launchOff : T.blocked(caps?.blocked?.error ?? "")}{" "}
              <a className="font-semibold underline underline-offset-2" href={launchOff ? "/settings#hub" : "/settings#contas"}>{launchOff ? T.launchOffFix : T.blockedFix}</a>
            </div>
          )}
          <div className="space-y-9">
            <Block n={1} title={T.store}>
              <StoreBlock f={f} set={set} det={det} onPick={pickStore} onType={typed} onDetect={() => void detect(f.prodUrl)} />
              <Labeled label={T.code} htmlFor="f-code" hint={needsCode(f) ? <span className="text-tone-warn">{T.codeNeeded}</span> : T.codeHint}>
                <input id="f-code" value={f.sourceRepo} onChange={(e) => set({ sourceRepo: e.target.value })} placeholder={T.codePlaceholder} required={needsCode(f)} aria-required={needsCode(f)} className={INPUT} autoComplete="off" spellCheck={false} />
              </Labeled>
              {f.preset !== "figma" && <button type="button" onClick={() => { setF((x) => applyPreset(x, "figma")); goTo("design"); }} className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground">{T.figmaLink}</button>}
            </Block>

            {/* Only make it faster keeps the stack the site is on: there is no destination to choose. */}
            {!optimize && <Block n={2} title={T.target}>
              <div role="radiogroup" aria-labelledby="b2-h" className="grid gap-2 sm:grid-cols-3">
                {(targets ?? []).map((t, i) => {
                  const here = f.platform !== "" && PLATFORM_OF_TARGET[t.id] === f.platform;
                  return (
                    <RadioCard key={t.id} id={`f-target-${i}`} name="target" checked={f.targetId === t.id} onChange={() => set({ targetId: t.id, targetChosen: true })} title={T.targetName[t.id] ?? t.label} line={T.targetLine[t.id] ?? (t.platformLogin ? T.targetPlatformLogin : undefined)} badge={here || recommended === t.id ? <span className="rounded-full bg-tone-info/15 px-2 py-0.5 text-xs text-tone-info">{here ? T.alreadyHere : T.recommended}</span> : undefined} />
                  );
                })}
              </div>
              {recommended && f.targetId === recommended && <p className="text-xs text-muted-foreground" data-testid="recommended">{T.recommendedWhy[recommended]}</p>}
            </Block>}

            <Block n={optimize ? 2 : 3} id="b3" title={T.how}>
              <div role="radiogroup" aria-labelledby="b3-h" className="grid gap-2 sm:grid-cols-2">
                {(["as-is", "faster", "figma", "optimize"] as PresetId[]).map((p) => {
                  const [title, line] = T.preset[p] ?? [p, ""];
                  const mine = f.preset === p;
                  // Not offered where it cannot run: the card says what it needs instead (#1069).
                  const why = p === "optimize" && !mine ? optimizeBlocked(f) : null;
                  return (
                    <RadioCard key={p} id={p === "optimize" ? "f-optimize" : undefined} name="preset" checked={mine} disabled={why !== null} onChange={() => setF((x) => applyPreset(x, p))} title={title} line={why ?? line}
                      badge={mine && changed > 0 ? (
                        <>
                          <span className="text-xs text-tone-info">{T.custom(changed)}</span>
                          <button type="button" className="text-xs underline underline-offset-2" onClick={(e) => { e.preventDefault(); setF((x) => applyPreset(x, p)); }}>{T.reset}</button>
                        </>
                      ) : undefined}
                    />
                  );
                })}
              </div>
              {f.preset === "figma" && <DesignUpload f={f} set={set} caps={caps} token={token} />}
            </Block>

            {!optimize && <Block n={4} title={T.where}>
              <div role="radiogroup" aria-labelledby="b4-h" className="grid gap-2 sm:grid-cols-2">
                <RadioCard name="repo" checked={f.repoMode === "new"} onChange={() => set({ repoMode: "new" })} title={T.newRepo} line={T.newRepoLine} />
                <RadioCard name="repo" checked={f.repoMode === "existing"} onChange={() => set({ repoMode: "existing" })} title={T.existing} line={T.existingLine} />
              </div>
              {f.repoMode === "new" ? (
                <Labeled label={T.newRepoName} htmlFor="f-repo">
                  <input id="f-repo" value={newRepoName(f)} onChange={(e) => set({ newRepo: e.target.value })} className={INPUT} autoComplete="off" spellCheck={false} />
                </Labeled>
              ) : (
                <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
                  <Labeled label={T.existingRepo} htmlFor="f-repo"><input id="f-repo" value={f.targetRepo} placeholder="acme/loja" onChange={(e) => set({ targetRepo: e.target.value })} className={INPUT} autoComplete="off" spellCheck={false} /></Labeled>
                  <Labeled label={T.branch} htmlFor="f-branch"><input id="f-branch" value={f.targetBranch} onChange={(e) => set({ targetBranch: e.target.value })} className={INPUT} autoComplete="off" spellCheck={false} /></Labeled>
                  {f.hubMerges && <div className="sm:col-span-2"><Check checked={f.migrationOnly} onChange={(v) => set({ migrationOnly: v })} label={T.migrationOnly} hint={T.migrationOnlyHint} /></div>}
                </div>
              )}
            </Block>}

            <AllOptions f={f} set={set} open={optionsOpen} setOpen={setOptionsOpen} />
          </div>
        </main>
      )}
      {mayOperate() && (
        <div className="sticky bottom-0 z-10 border-t border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80">
          <form
            className="mx-auto w-full max-w-2xl space-y-2 px-4 py-2.5 sm:py-3"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
          >
            {/* "ver tudo" closes the sentence: on a phone the bar stays short, and its padding keeps the 44 px target. */}
            <p className="text-[13px] leading-snug sm:text-sm">
              <span data-testid="summary">{summary(f, target && (T.targetName[target.id] ?? target.label))}</span>{" "}
              <button type="button" aria-expanded={showAll} aria-controls="f-contract" onClick={() => setShowAll(!showAll)} className="-my-3.5 whitespace-nowrap py-3.5 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">{T.seeAll}</button>
            </p>
            {showAll && <ul id="f-contract" className="max-h-56 list-disc space-y-1 overflow-auto pl-5 text-xs text-muted-foreground">{contractWords(f, target && { ...target, label: T.targetName[target.id] ?? target.label }).map((w, i) => <li key={i}>{w}</li>)}</ul>}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              {asksToken && !launchOff && (
                <div className="sm:flex-1">
                  <label htmlFor="f-token" className="sr-only text-xs font-medium sm:not-sr-only sm:block">{T.token}</label>
                  <input id="f-token" type="password" autoComplete="off" placeholder={T.token} value={token} onChange={(e) => setToken(e.target.value)} className={INPUT} aria-describedby="f-token-hint" />
                  <span id="f-token-hint" className="sr-only">{T.tokenHint}</span>
                </div>
              )}
              <Button variant="brand" size="xl" className="w-full font-semibold sm:ml-auto sm:w-auto sm:min-w-56" aria-describedby={error ? "f-error" : undefined} type="submit" disabled={busy} data-testid="start">
                {busy ? T.starting : gap ? gap.text : optimize ? T.startOptimize : T.start}
              </Button>
            </div>
            {error && <p id="f-error" role="alert" className="text-sm text-tone-bad">{error}</p>}
          </form>
        </div>
      )}
    </div>
  );
}

/** On the overview of a migration the form created, when a step after the launch did not happen: what is missing, and the way to do it. */
export function LaunchNote() {
  const [note, setNote] = useState(() => {
    const q = new URLSearchParams(location.search);
    const step = q.get("inicio");
    return step === "contract" || step === "run" ? { step, error: q.get("motivo"), accounts: q.get("falta") === "accounts" } : null;
  });
  if (!note) return null;
  const close = () => {
    const u = new URL(location.href);
    for (const k of ["inicio", "motivo", "falta"]) u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
    setNote(null);
  };
  const N = S.launchNote;
  return (
    <div role="alert" className="rounded-xl bg-tone-warn/10 p-3 text-sm" data-testid="launch-note">
      <p className="font-semibold">{N.title}</p>
      {note.error && <p className="mt-1">{note.error}</p>}
      <p className="mt-2 flex flex-wrap items-center gap-3">
        {note.accounts ? (
          <a className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2" href="/settings#contas">{N.accounts}</a>
        ) : (
          <a className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2" href="#waiting-on-you">{note.step === "contract" ? N.contract : N.run}</a>
        )}
        <button type="button" className="min-h-11 text-xs underline" onClick={close}>{N.dismiss}</button>
      </p>
    </div>
  );
}

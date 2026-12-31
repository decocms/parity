import { Button } from "@ui/components/button.tsx";
import { Input } from "@ui/components/input.tsx";
import { Skeleton } from "@ui/components/skeleton.tsx";
import { useEffect, useId, useState } from "react";
import { type StoreSourceFields, type StoreSourceView, storeSourceCall } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { StatusChip } from "./hub-parts.tsx";

const T = S.storeSource;
const MAP_KEYS = ["list", "name", "url", "platform", "status"] as const;
type Msg = { ok: boolean; text: string } | null;

/**
 * Configurações: the organization's list of stores (store-source.ts on the hub). Only its admins reach it: the hub
 * refuses anyone else, and the page asks only with an admin's token or session. The credential goes one way: a
 * field that replaces it, never a value read back.
 */
export function StoreSourceSettings({ admin }: { admin: string }) {
  const [view, setView] = useState<StoreSourceView | null | undefined>(undefined);
  const [shape, setShape] = useState<StoreSourceFields["shape"]>("json");
  const [url, setUrl] = useState("");
  const [credential, setCredential] = useState("");
  const [tool, setTool] = useState("");
  const [args, setArgs] = useState("");
  const [map, setMap] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const fill = (v: StoreSourceView) => {
    setView(v);
    if (!v.configured) return;
    setShape(v.shape);
    setUrl(v.url);
    setTool(v.tool ?? "");
    setArgs(v.args ? JSON.stringify(v.args) : "");
    setMap(v.map ?? {});
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `fill` only sets this component's state
  useEffect(() => {
    void storeSourceCall(admin, "GET").then((r) => ("error" in r ? setView(null) : fill(r)));
  }, [admin]);

  if (view === undefined) return <Skeleton className="h-24 w-full" />;
  if (view === null) return null;

  async function save(enabled: boolean, done: string) {
    let parsed: Record<string, unknown> | undefined;
    if (shape === "mcp" && args.trim()) {
      try {
        parsed = JSON.parse(args);
      } catch {
        parsed = undefined;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return setMsg({ ok: false, text: T.argsInvalid });
    }
    const m = Object.fromEntries(Object.entries(map).filter(([, v]) => v.trim()));
    const body = {
      enabled,
      shape,
      url: url.trim(),
      ...(shape === "mcp" ? { tool: tool.trim(), args: parsed } : {}),
      ...(Object.keys(m).length ? { map: m } : {}),
      ...(credential.trim() ? { credential: credential.trim() } : {}),
    };
    setBusy(true);
    const r = await storeSourceCall(admin, "PUT", body);
    setBusy(false);
    if ("error" in r) return setMsg({ ok: false, text: r.error });
    setCredential("");
    fill(r);
    setMsg({ ok: true, text: done });
  }
  async function test() {
    setBusy(true);
    const r = await storeSourceCall<{ found: number; dropped?: number; error?: string }>(
      admin,
      "POST",
    );
    setBusy(false);
    if ("error" in r && !("found" in r)) return setMsg({ ok: false, text: r.error ?? "" });
    const t = r as { found: number; dropped?: number; error?: string };
    setMsg(
      t.error
        ? { ok: false, text: T.failed(t.error) }
        : { ok: true, text: T.found(t.found, t.dropped ?? 0) },
    );
  }
  async function remove() {
    setBusy(true);
    const r = await storeSourceCall(admin, "DELETE");
    setBusy(false);
    if ("error" in r) return setMsg({ ok: false, text: r.error });
    fill(r);
    setUrl("");
    setTool("");
    setArgs("");
    setMap({});
    setMsg({ ok: true, text: T.removed });
  }

  const on = view.configured && view.enabled;
  return (
    <section className="flex flex-col gap-4" data-testid="store-source">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">{T.title}</h2>
        <StatusChip tone={on ? "ok" : "neutral"}>{on ? T.on : T.off}</StatusChip>
      </div>
      <p className="text-meta">{T.intro}</p>
      {!view.persisted && <p className="text-sm text-tone-warn">{T.noFile}</p>}
      <form
        className="surface grid gap-4 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save(view.configured ? view.enabled : true, T.saved);
        }}
      >
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm">{T.shape}</legend>
          {(["json", "mcp"] as const).map((k) => (
            <label key={k} className="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="store-source-shape"
                checked={shape === k}
                onChange={() => setShape(k)}
                className="mt-1 size-4 accent-brand"
              />
              <span>
                <span className="block">{k === "json" ? T.shapeJson : T.shapeMcp}</span>
                <span className="text-meta block">
                  {k === "json" ? T.shapeJsonLine : T.shapeMcpLine}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="grid gap-1 text-sm">
          <label htmlFor={`${id}-url`}>{T.url}</label>
          <Input
            id={`${id}-url`}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://crm.example.com/api/stores"
            spellCheck={false}
            autoComplete="off"
          />
          <span className="text-meta">{T.urlHint}</span>
        </div>
        <div className="grid gap-1 text-sm">
          <label htmlFor={`${id}-credential`}>{T.credential}</label>
          <Input
            id={`${id}-credential`}
            type="password"
            value={credential}
            onChange={(e) => setCredential(e.target.value)}
            autoComplete="new-password"
            spellCheck={false}
          />
          <span className="text-meta">
            {view.configured && view.hasCredential ? T.credentialKept : T.credentialHint}
          </span>
        </div>
        {shape === "mcp" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1 text-sm">
              <label htmlFor={`${id}-tool`}>{T.tool}</label>
              <Input
                id={`${id}-tool`}
                value={tool}
                onChange={(e) => setTool(e.target.value)}
                placeholder="list_stores"
                spellCheck={false}
              />
            </div>
            <div className="grid gap-1 text-sm">
              <label htmlFor={`${id}-args`}>{T.args}</label>
              <Input
                id={`${id}-args`}
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                placeholder='{"stage": "won"}'
                spellCheck={false}
              />
            </div>
          </div>
        )}
        <fieldset className="grid gap-2">
          <legend className="text-sm">{T.map}</legend>
          <p className="text-meta">{T.mapHint}</p>
          <div className="grid gap-2 sm:grid-cols-3">
            {MAP_KEYS.map((k) => (
              <div key={k} className="grid gap-1 text-xs text-muted-foreground">
                <label htmlFor={`${id}-map-${k}`}>{T.mapField[k]}</label>
                <Input
                  id={`${id}-map-${k}`}
                  value={map[k] ?? ""}
                  onChange={(e) => setMap({ ...map, [k]: e.target.value })}
                  placeholder={k}
                  spellCheck={false}
                />
              </div>
            ))}
          </div>
        </fieldset>
        {msg && (
          <p
            role={msg.ok ? "status" : "alert"}
            className={`text-sm ${msg.ok ? "text-tone-ok" : "text-tone-bad"}`}
          >
            {msg.text}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !url.trim()}>
            {view.configured ? T.save : T.enable}
          </Button>
          {view.configured && (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void test()}>
              {T.test}
            </Button>
          )}
          {view.configured && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void save(!view.enabled, view.enabled ? T.turnedOff : T.saved)}
            >
              {view.enabled ? T.turnOff : T.turnOn}
            </Button>
          )}
          {view.configured && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void remove()}>
              {T.remove}
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

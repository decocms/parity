/**
 * "Loja atual: N de M páginas gravadas" (`parity/src/hub/recorded.ts`): the recording of the current store as it
 * arrives, a small picture per page, and a page opened with its sections, the ones that will be migrated. Web only:
 * the MCP bundle has no room for it, and a host's view has no network for pictures (`mcp.css` leaves this file out).
 */
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@ui/components/dialog.tsx";
import { useState } from "react";
import type { SetupStep } from "../lib/home.ts";
import {
  BAND,
  REC,
  type RecordedPageView,
  type StoreNoise,
  type Vp,
  loadRecorded,
  loadRecordedPage,
  pageName,
  sectionName,
  sectionUrl,
  shotUrl,
} from "../lib/recorded-words.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

const VPS: Vp[] = ["desktop", "mobile"];
/** A phone: the phone's pictures first, and a row of pages before "ver todas", or the gallery is a long scroll. */
const small = () => typeof matchMedia !== "undefined" && matchMedia("(max-width: 640px)").matches;
/** Once installed, a row of them; the rest on a click. */
const FOLDED = 6;
const WAITING_SHOWN = 12;

function VpToggle({ vp, set }: { vp: Vp; set: (v: Vp) => void }) {
  return (
    <fieldset
      aria-label={REC.viewport}
      className="inline-flex rounded-lg border border-border p-0.5 text-xs"
    >
      {VPS.map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={vp === v}
          onClick={() => set(v)}
          className={`rounded-md px-2.5 py-1 ${vp === v ? "bg-foreground text-background" : "text-muted-foreground"}`}
        >
          {REC.vp[v]}
        </button>
      ))}
    </fieldset>
  );
}

/** From the recording's own row in the setup, down to what it recorded: the block sits below the overview's others. */
export const RecordedLink = () => (
  <button
    type="button"
    onClick={() =>
      document
        .getElementById("loja-gravada")
        ?.scrollIntoView({ behavior: "smooth", block: "start" })
    }
    className="block text-left text-xs underline underline-offset-2"
  >
    {REC.see}
  </button>
);

/** What the store has against itself, folded: a person opens it to see why a difference cost nothing. */
function Noise({ n }: { n: StoreNoise }) {
  const head = "mt-3 font-medium";
  return (
    <details className="mt-3 text-sm" data-testid="store-noise">
      <summary className="cursor-pointer font-medium">{REC.noise(n)}</summary>
      <p className="mt-1 text-muted-foreground">{REC.noiseHint}</p>
      {n.unchecked.length > 0 && (
        <p className="mt-1 text-tone-warn">{REC.noiseUnchecked(n.unchecked.length)}</p>
      )}
      {n.moves.length > 0 && (
        <>
          <p className={head}>{REC.noiseMoves}</p>
          <ul className="mt-1 space-y-0.5">
            {n.moves.map((m) => (
              <li key={`${m.page} ${m.viewport}`} className="break-words">
                {pageName(m.page)}{" "}
                <span className="text-muted-foreground">{REC.noiseMove(m)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {n.findings?.length ? (
        <>
          <p className={head}>{REC.noiseFindings}</p>
          <ul className="mt-1 space-y-1">
            {n.findings.map((f) => (
              <li key={`${f.what} ${f.pages[0]}`} className="break-words">
                {f.what}{" "}
                <span className="text-xs text-muted-foreground">
                  {f.pages.length === 1 ? pageName(f.pages[0]!) : REC.noisePages(f.pages.length)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="mt-1 text-muted-foreground">
          {n.findings ? REC.noiseNone : REC.noiseNotRead}
        </p>
      )}
    </details>
  );
}

/** `step`: the recording's own row in the setup, when the setup is on screen. */
export function RecordedNow({ step }: { step?: SetupStep }) {
  const live = step?.state === "running";
  const setup = step !== undefined;
  const v = usePoll(loadRecorded, live, live ? 10_000 : 60_000);
  const [vp, setVp] = useState<Vp>(() => (small() ? "mobile" : "desktop"));
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  // A run that records nothing (cut before the recording existed, an optimize run) says nothing once its setup is over.
  if (v === undefined || (v?.state === "none" && !setup)) return null;
  if (v === null)
    return (
      <Section title={REC.store}>
        <p role="alert" className="text-sm text-tone-bad">
          {REC.failed}
        </p>
      </Section>
    );
  const foldable = v.pages.length > FOLDED && (v.state === "installed" || small());
  const folded = foldable && !all;
  const shown = folded ? v.pages.slice(0, FOLDED) : v.pages;
  return (
    <Section
      title={REC.title(v)}
      right={v.pages.length > 0 && <VpToggle vp={vp} set={setVp} />}
      id="loja-gravada"
    >
      <p className="text-sm text-muted-foreground" data-testid="recorded-lead">
        {REC.lead(v, live, !!step && step.state !== "pending")}
      </p>
      {shown.length > 0 && (
        <ul
          className={`mt-3 grid gap-3 ${vp === "desktop" ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" : "grid-cols-3 sm:grid-cols-5 lg:grid-cols-8 xl:grid-cols-10"}`}
          data-testid="recorded-pages"
        >
          {shown.map((p) => (
            <li key={p.path} className="min-w-0">
              <button
                type="button"
                onClick={() => setOpen(p.path)}
                aria-label={REC.open(p.path, p.kind)}
                className="group block w-full text-left"
              >
                <div
                  className={`overflow-hidden rounded-md border border-border bg-muted group-hover:border-foreground ${vp === "desktop" ? "aspect-[16/10]" : "aspect-[9/19]"}`}
                >
                  {p.viewports.includes(vp) ? (
                    <img
                      src={shotUrl(p.path, vp, "thumb")}
                      alt=""
                      loading="lazy"
                      className="size-full object-cover object-top"
                    />
                  ) : (
                    <span className="flex size-full items-center justify-center p-1 text-center text-xs text-muted-foreground">
                      {REC.noShot(vp)}
                    </span>
                  )}
                </div>
                <span className="mt-1 block truncate text-xs font-medium">
                  {pageName(p.path, p.kind)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {foldable && (
        <button
          type="button"
          onClick={() => setAll((x) => !x)}
          className="mt-2 text-sm underline underline-offset-2"
        >
          {all ? REC.showLess : REC.showAll(v.pages.length)}
        </button>
      )}
      {v.waiting.length > 0 && (
        <div className="mt-3 text-sm" data-testid="recorded-waiting">
          <p className="font-medium">{REC.waiting(v.waiting.length)}</p>
          <p className="mt-0.5 text-muted-foreground">
            {v.waiting
              .slice(0, WAITING_SHOWN)
              .map((p) => pageName(p.path, p.kind))
              .join(" · ")}
            {v.waiting.length > WAITING_SHOWN &&
              ` · ${REC.waitingMore(v.waiting.length - WAITING_SHOWN)}`}
          </p>
        </div>
      )}
      {v.noise && <Noise n={v.noise} />}
      <Dialog open={open !== null} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-[min(96vw,1200px)]">
          {open !== null && (
            <PageOpened
              path={open}
              kind={v.pages.find((p) => p.path === open)?.kind}
              vp={vp}
              setVp={setVp}
            />
          )}
        </DialogContent>
      </Dialog>
    </Section>
  );
}

function PageOpened({
  path,
  kind,
  vp,
  setVp,
}: { path: string; kind?: string; vp: Vp; setVp: (v: Vp) => void }) {
  const p = usePoll(() => loadRecordedPage(path), path, 60_000);
  const shot = p?.viewports[vp];
  return (
    <>
      <DialogHeader>
        <DialogTitle>{pageName(path, kind)}</DialogTitle>
      </DialogHeader>
      {p === undefined ? (
        <p className="text-sm text-muted-foreground">{REC.loading}</p>
      ) : p === null ? (
        <p role="alert" className="text-sm text-tone-bad">
          {REC.pageFailed}
        </p>
      ) : (
        <div
          className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
          data-testid="recorded-page"
        >
          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-semibold">{REC.shotTitle(vp)}</h4>
              <span className="ml-auto">
                <VpToggle vp={vp} set={setVp} />
              </span>
            </div>
            {shot ? (
              // Bounded on a phone, where the sections come after it: a whole page first would hide them.
              <div
                className={`max-h-[65vh] overflow-y-auto rounded-md border border-border lg:max-h-none ${vp === "mobile" ? "mx-auto max-w-[390px]" : ""}`}
              >
                {Array.from({ length: shot.bands }, (_, i) => (
                  // Each band is a request the browser makes as it scrolls near: a long page never arrives whole.
                  <img
                    // biome-ignore lint/suspicious/noArrayIndexKey: a band is its place on the page, and nothing else
                    key={`${vp}-${i}`}
                    src={shotUrl(path, vp, i)}
                    alt=""
                    loading="lazy"
                    width={shot.width}
                    height={Math.min(BAND, shot.height - i * BAND)}
                    className="block h-auto w-full"
                  />
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{REC.noShotHere(vp)}</p>
            )}
          </div>
          <Sections p={p} />
        </div>
      )}
    </>
  );
}

function Sections({ p }: { p: RecordedPageView }) {
  return (
    <div className="min-w-0">
      <h4 className="text-sm font-semibold">{REC.sectionsTitle(p.sections.length)}</h4>
      <p className="mt-0.5 text-xs text-muted-foreground">{REC.sectionsHint}</p>
      {!p.known ? (
        <p className="mt-2 text-sm">{REC.unknownSections}</p>
      ) : p.sections.length === 0 ? (
        <p className="mt-2 text-sm">{REC.noSections}</p>
      ) : (
        <ol className="mt-2 space-y-3" data-testid="recorded-sections">
          {p.sections.map((s, i) => (
            <li key={s.name} className="rounded-md border border-border p-2">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
                <span className="text-sm font-medium">{sectionName(s)}</span>
                <span className="text-xs text-muted-foreground">
                  {s.scope === "global" ? REC.everywhere : REC.usedOn(s.pages)}
                </span>
              </div>
              {s.shot ? (
                <figure className="mt-1.5">
                  <img
                    src={sectionUrl(s.name)}
                    alt={sectionName(s)}
                    loading="lazy"
                    className="max-h-48 w-full rounded border border-border object-contain object-top"
                  />
                  <figcaption className="mt-0.5 text-xs text-muted-foreground">
                    {REC.capture}
                  </figcaption>
                </figure>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">{REC.noCapture}</p>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

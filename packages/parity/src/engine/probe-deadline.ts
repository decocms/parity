import type { Browser } from "playwright";

/**
 * A wall-clock ceiling for one of the sweep's own-browser probes (menu links, a11y, overlays).
 *
 * Why this exists: the sweep's run phase is covered by the watchdog subprocess in `e2e.ts`, but
 * that watchdog is killed in its `finally` the moment the flows and the crawl are done, and the
 * probes run AFTER it, from `addProbeFindings`. A probe that navigates to a page whose main thread
 * never yields (an infinite loop, a runaway script) then waits forever on `page.mouse.wheel`,
 * `page.evaluate` or axe's `analyze()`: none of them has a timeout of its own, and Playwright's
 * default timeouts cover navigation and actions, not a renderer that stopped answering. The
 * report was already on disk, so the symptom was "the sweep wrote its report and never exited".
 *
 * Closing the BROWSER is what unsticks it: every call in flight on a closed browser rejects, so the
 * probe's own `finally` blocks run and its chromium is not left behind. A blanket `process.exit`
 * would end the process too, but also skip the trend, the board filing and the summary that come
 * after the probes, and would leave chromium orphaned.
 */
export const PROBE_DEADLINE_MS = 5 * 60_000;
/** How long the body gets to unwind after the browser was closed before we stop waiting for it. */
const UNWIND_GRACE_MS = 10_000;

export class ProbeTimeoutError extends Error {
  constructor(
    readonly label: string,
    readonly ms: number,
  ) {
    super(`probe "${label}" did not finish in ${Math.round(ms / 1000)}s`);
    this.name = "ProbeTimeoutError";
  }
}

export async function withBrowserDeadline<T>(
  browser: Pick<Browser, "close">,
  opts: { label: string; ms?: number; graceMs?: number },
  body: () => Promise<T>,
): Promise<T> {
  const ms = opts.ms ?? PROBE_DEADLINE_MS;
  const grace = opts.graceMs ?? UNWIND_GRACE_MS;
  let fired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      fired = true;
      // Never awaited: closing a browser whose renderer is wedged can itself be slow, and the grace
      // timer below is what bounds the wait.
      void Promise.resolve()
        .then(() => browser.close())
        .catch(() => undefined);
      graceTimer = setTimeout(() => reject(new ProbeTimeoutError(opts.label, ms)), grace);
    }, ms);
  });
  expired.catch(() => undefined);
  try {
    const result = await Promise.race([body(), expired]);
    // A body that swallows its own errors (`.catch(() => null)`) "finishes" once the browser is
    // closed under it, with whatever it had by then: that is a cut-short probe, not a result.
    if (fired) throw new ProbeTimeoutError(opts.label, ms);
    return result;
  } catch (err) {
    // The body failing BECAUSE its browser was closed is the timeout, not an unrelated error.
    if (fired) throw new ProbeTimeoutError(opts.label, ms);
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
  }
}

import type { FlowCapture, FlowName, PageCapture, StepCapture } from "../../types/schema.ts";
import { installDataLayerRecorder, trackStepDataLayer } from "../datalayer.ts";
import { flowAccountArea } from "./account-area.ts";
import { flowAdversarial } from "./adversarial.ts";
import { flowCartInteractions } from "./cart-interactions.ts";
import { flowCheckout } from "./checkout.ts";
import { flowLogin } from "./login.ts";
import { flowPurchaseJourney } from "./purchase-journey.ts";
import { flowSearch } from "./search.ts";
import { type FlowContext, rememberDedicatedCaptures } from "./shared.ts";
import { flowHomepage, flowPdp, flowPlp } from "./simple.ts";
import { flowSpaNavigation } from "./spa-navigation.ts";

export type { FlowContext, StepActionResult, StepProgressEvent } from "./shared.ts";

/**
 * Per-flow hard deadlines so a single misbehaving page can never freeze the
 * whole crawl. `capturePage` already has its own 60s + 10s outer race in
 * `collect.ts`, but a flow can include several page captures plus selector
 * discovery, click + navigation waits, and LLM recovery calls. Real-world
 * runs against CMS-heavy sites have hung for 1h+ at `running flow "plp"`
 * because something inside the flow was waiting on a Playwright op that
 * doesn't honor its declared timeout (most commonly `page.click` followed
 * by an implicit navigation wait when the target page never reaches a
 * settled state).
 *
 * Budget scales with how much each flow has to do — homepage is a single
 * capture, plp/pdp add a navigation step, purchase-journey runs 9 steps.
 * Each individual step has its own timeout caps; this is the safety net
 * for the case where those caps misbehave.
 */
export const FLOW_DEADLINE_MS: Record<FlowName, number> = {
  homepage: 90_000,
  plp: 300_000, // +3 interactive pagination steps (detect/paginate/verify) + open-filters (<=20s net) + apply-sort (<=25s net, plus two listing reloads) on top of home+PLP capture
  pdp: 240_000,
  "purchase-journey": 420_000, // 9 steps × ~30s + LLM recovery + variant heuristic scroll
  search: 300_000, // 6 steps (home + autocomplete + results + no-results + empty)
  "cart-interactions": 360_000, // 13 steps (seed + multi-item add/validate + persistence reload + qty +/- + qty-input + coupon + VTEX seller-null probe + remove) — one extra PLP+PDP round trip plus a page reload
  login: 180_000, // 5 steps (gated, only with credentials)
  "spa-navigation": 120_000, // 3 steps (F5 load + click-nav + verify F5 of destination) — lighter than purchase-journey
  // parity sweep flows. Each probe is capped at 45s inside the flow; these are the outer nets.
  "account-area": 240_000, // ~8 account pages + reload + logout
  adversarial: 600_000, // ~20 probes incl. a cart seed (home → PLP → PDP → add → minicart)
  checkout: 420_000, // cart seed + 6 VTEX checkout steps, each waiting on the orderForm
};

/**
 * Run a named flow. Returns all pages visited and (for purchase-journey) ordered steps.
 */
export async function runFlow(flow: FlowName, flowCtx: FlowContext): Promise<FlowCapture> {
  const start = Date.now();
  const deadlineMs = FLOW_DEADLINE_MS[flow];
  // Attach the dataLayer pushes seen between a step's start and end events to the step of that
  // name once the flow ended (`runFlow`, after a flush). Wrapping `onStep` avoids touching the 27 sites that build StepCapture.
  // Installed here, not in `newContext`: only the contexts of a run record pushes (the collector
  // sink is in `newContext`, for every context).
  await installDataLayerRecorder(flowCtx.ctx).catch(() => undefined);
  const dl = trackStepDataLayer(flowCtx.ctx);
  const userOnStep = flowCtx.onStep;
  const ctx: FlowContext = {
    ...flowCtx,
    onStep: (e) => {
      dl.onStep(e);
      userOnStep?.(e);
    },
  };
  // Catch ANY inner error and convert to a failed FlowCapture. Without this
  // a thrown error inside e.g. `flowSearch` (the most common being
  // "browserContext.newPage: Target page, context or browser has been
  // closed" when a previous flow corrupted the context) propagates through
  // `Promise.race` below and aborts the entire run. Returning a failed
  // capture instead means one bad flow doesn't kill the other 3 sides ×
  // viewports — the report still renders with the surviving data.
  const inner = async (): Promise<FlowCapture> => {
    try {
      switch (flow) {
        case "homepage":
          return finalize(flow, ctx, await flowHomepage(ctx), [], start);
        case "plp": {
          const { pages, steps } = await flowPlp(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "pdp":
          return finalize(flow, ctx, await flowPdp(ctx), [], start);
        case "purchase-journey": {
          const { pages, steps } = await flowPurchaseJourney(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "search": {
          const { pages, steps } = await flowSearch(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "cart-interactions": {
          const { pages, steps } = await flowCartInteractions(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "login": {
          const { pages, steps } = await flowLogin(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "spa-navigation": {
          const { pages, steps } = await flowSpaNavigation(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "account-area": {
          const { pages, steps } = await flowAccountArea(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "adversarial": {
          const { pages, steps } = await flowAdversarial(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
        case "checkout": {
          const { pages, steps } = await flowCheckout(ctx);
          return finalize(flow, ctx, pages, steps, start);
        }
      }
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      ctx.onStep?.({
        phase: "end",
        name: "flow-error",
        index: 0,
        total: 1,
        status: "failed",
        durationMs: Date.now() - start,
        note: msg.slice(0, 120),
      });
      return finalize(
        flow,
        ctx,
        [],
        [
          {
            step: 0,
            name: "flow-error",
            side: ctx.side,
            viewport: ctx.viewport,
            status: "failed",
            durationMs: Date.now() - start,
            screenshotPath: "",
            note: msg.slice(0, 200),
            actionDescription: `[flow-error] ${flow}: ${msg.slice(0, 200)}`,
          },
        ],
        start,
      );
    }
  };

  // Run the flow exactly once. If it rejects after the deadline has
  // already won the race (e.g. because we closed its pages), swallow
  // the rejection silently — Promise.race already returned the
  // timeout's FlowCapture and the inner rejection isn't actionable.
  const innerPromise = inner();
  innerPromise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanup: Promise<unknown> = Promise.resolve();
  let timedOut = false;
  const timeoutPromise = new Promise<FlowCapture>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      const pages = ctx.ctx.pages();
      // Seal the timeout result FIRST, synchronously. Closing pages
      // makes any in-flight Playwright op inside `inner()` reject with
      // "Target closed" almost immediately; if we awaited those closes
      // before resolving, Promise.race could pick up the inner
      // rejection first and make runFlow throw instead of returning
      // this timeout FlowCapture.
      resolve(
        finalize(
          flow,
          ctx,
          [],
          [
            {
              step: 0,
              name: "flow-timeout",
              side: ctx.side,
              viewport: ctx.viewport,
              status: "failed",
              durationMs: deadlineMs,
              screenshotPath: "",
              actionDescription: `[flow-timeout] flow "${flow}" excedeu ${deadlineMs}ms — captura abortada pela safety net externa, ${pages.length} page(s) fechada(s) para liberar o contexto.`,
            },
          ],
          start,
        ),
      );
      // Kick off close on every page in the BrowserContext. Cap each
      // close at 5s so the cleanup awaitable always resolves.
      const CLOSE_CAP_MS = 5_000;
      const cappedClose = (p: (typeof pages)[number]): Promise<void> =>
        Promise.race([
          p.close().catch(() => undefined),
          new Promise<void>((resolveClose) => setTimeout(resolveClose, CLOSE_CAP_MS)),
        ]);
      cleanup = Promise.allSettled(pages.map(cappedClose));
    }, deadlineMs);
  });

  const result = await Promise.race([innerPromise, timeoutPromise]);
  // Right after the race, not in a `finally`: the flush below can take seconds, and a deadline
  // firing inside it would close the pages being flushed and double-resolve a finished flow.
  if (timer !== undefined) clearTimeout(timer);
  await cleanup;
  // Skipped on the timeout path: its pages were just closed, so there is nothing to scan.
  if (!timedOut) await dl.flush();
  dl.attach(result.steps ?? []);
  // Coverage is tri-state. `true`: step events were emitted, pushes are attributed per step.
  // `false`: the flow returned steps but never emitted a step event (plp), so there is no window
  // to attribute pushes to. Unset: a deadline cut the flow short, its windows are partial and
  // whether it would have covered is unknown. The check treats both non-true as inconclusive.
  if (result.steps?.length && !timedOut) result.dataLayerCovered = dl.covered;
  return result;
}

function finalize(
  flow: FlowName,
  ctx: FlowContext,
  pages: PageCapture[],
  steps: StepCapture[],
  start: number,
): FlowCapture {
  rememberDedicatedCaptures(flow, ctx.ctx, pages);
  return {
    flow,
    side: ctx.side,
    viewport: ctx.viewport,
    pages,
    steps,
    totalDurationMs: Date.now() - start,
  };
}

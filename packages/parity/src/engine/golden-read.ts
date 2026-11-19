import { existsSync } from "node:fs";
import type { CaptureResult } from "../commands/heatmap.ts";
import type { LoadedRecording } from "../storage/capture-store.ts";
import type { PageCapture, Viewport } from "../types/schema.ts";
import { goldenAge } from "./golden.ts";

/**
 * Prod's side of a single-page command (`section`, `heatmap`, `locate`) read from a `--record`
 * recording instead of a live load. Same contract as `parity probe --golden`: the recording
 * answers only what it recorded, and anything it cannot answer is the CALLER's cue to fall back
 * to live prod with a note. Nothing here guesses, and a page the recording lacks is `undefined`,
 * never an empty stand-in that a comparison could mistake for prod having nothing.
 */

/** `path?query`, the page key a recording's visual pass stores (`?page=2` is another page). */
export function pathAndQuery(url: string): string {
  try {
    const u = new URL(url);
    return (u.pathname || "/") + u.search;
  } catch {
    return url;
  }
}

export interface GoldenPage {
  cap: PageCapture;
  /** Full-page screenshot + repeat + box tree of the visual pass, when it was recorded. */
  probe?: CaptureResult;
}

/** The recorded visual-pass capture of `page` at `viewport` (the only pass that has a probe). */
export function goldenPage(
  rec: LoadedRecording,
  page: string,
  viewport: Viewport,
): GoldenPage | undefined {
  const cap = rec.ctx.prodPages.find(
    (p) =>
      p.pass === "visual" &&
      p.viewport === viewport &&
      (p.pairKey ?? pathAndQuery(p.url)) === page &&
      p.status !== 0,
  );
  if (!cap) return undefined;
  return { cap, probe: rec.ctx.visualProbes?.get(cap.screenshotPath) };
}

/**
 * A probe heatmap can judge with: both frames on disk and the capture clean. A missing repeat or
 * a clipped capture is a reason to go live, not a pixel comparison against a half-read page.
 */
export function usableProbe(g: GoldenPage | undefined): CaptureResult | undefined {
  const p = g?.probe;
  if (!p || p.side.error || !p.side.screenshot || !p.repeatScreenshot) return undefined;
  return existsSync(p.side.screenshot) && existsSync(p.repeatScreenshot) ? p : undefined;
}

/** "recorded 2 days ago" (+ a stale warning), for the note printed beside a golden-sourced read. */
export function goldenNote(rec: LoadedRecording): string {
  const a = goldenAge(rec.meta.recordedAt);
  return `prod read from the recording (${a.text}${a.warn ? ", stale: prod may have moved" : ""})`;
}

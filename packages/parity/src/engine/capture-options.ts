import type { Browser } from "playwright";
import { type StoppedRequest, unknownStops, writeGuardOf } from "./write-guard.ts";

/** One entry that answers a consent banner: a cookie, or a `localStorage` key. */
export interface ConsentEntry {
  where: "cookie" | "storage";
  name: string;
  value: string;
}

/**
 * The options of a capture (#1242: it must not touch the store; `--block-tags` and `--consent`: both sides
 * load without the tag manager and with the consent already given), the same on `run` (and so on
 * its `--record`, the recording of production), `heatmap` and `section`. They are data: nothing the
 * caller passes runs in the page (#525 took a JS module, and an agent being measured could have used it
 * to restyle the page into a match).
 *
 * They are applied in ONE place, `launchBrowser`, before any context exists: every context and page of
 * that browser, both sides, gets the same. All off = the browser parity always launched, byte for byte.
 */
export interface CaptureOptionSet {
  /** `--block-writes`: requests that write are stopped before they leave the browser (`write-guard.ts`). */
  blockWrites?: boolean;
  /** `--keep-consent`: the cookie banner is never clicked; the consent the caller set up stays. */
  keepConsent?: boolean;
  /** `--browser-path`: this Chromium, never another; missing or not starting = inconclusive. */
  browserPath?: string;
  /** `--block-tags`: the tag manager's container never loads, so nothing it would inject does (`isTagContainer`). */
  blockTags?: boolean;
  /** `--consent`: set on `sites` before any page script, and the banner is never clicked. */
  consent?: ConsentEntry;
  /** The compared sites' URLs, the only hosts `consent` is set on (`captureRules` fills it). */
  sites?: string[];
}

/** What a report says of them: present only when one was given, so a run without them is unchanged. */
export interface CaptureOptionsRecord {
  blockWrites: boolean;
  keepConsent: boolean;
  browserPath: string | null;
  /** Present only when on, as is `consent`. */
  blockTags?: boolean;
  consent?: ConsentEntry;
  /** With `blockWrites`: the requests stopped, by host and path, on both sides together. */
  stopped?: StoppedRequest[];
}

export function anyCaptureOption(o: CaptureOptionSet | undefined): boolean {
  return !!(o?.blockWrites || o?.keepConsent || o?.browserPath || o?.blockTags || o?.consent);
}

/** `cookie:<name>=<value>` or `storage:<name>=<value>` (`localStorage`); throws on anything else. */
export function parseConsent(raw: string): ConsentEntry {
  const m = /^(cookie|storage):([^=]+)=([\s\S]+)$/.exec(raw);
  if (!m) throw new Error(`--consent "${raw}": use cookie:<name>=<value> or storage:<name>=<value>`);
  return { where: m[1] as ConsentEntry["where"], name: m[2] as string, value: m[3] as string };
}

export const consentText = (c: ConsentEntry): string => `${c.where}:${c.name}=${c.value}`;

/** The options of a CLI command's parsed flags (commander's camelCase). */
export function captureOptionsOf(opts: {
  blockWrites?: boolean;
  keepConsent?: boolean;
  browserPath?: string;
  blockTags?: boolean;
  consent?: ConsentEntry;
}): CaptureOptionSet | undefined {
  const o: CaptureOptionSet = {
    ...(opts.blockWrites ? { blockWrites: true } : {}),
    ...(opts.keepConsent ? { keepConsent: true } : {}),
    ...(opts.browserPath ? { browserPath: opts.browserPath } : {}),
    ...(opts.blockTags ? { blockTags: true } : {}),
    ...(opts.consent ? { consent: opts.consent } : {}),
  };
  return anyCaptureOption(o) ? o : undefined;
}

/** The report's record, read from the browser after the capture; undefined when no option was given. */
export function captureOptionsRecord(
  opts: CaptureOptionSet | undefined,
  browser: Browser | null | undefined,
): CaptureOptionsRecord | undefined {
  if (!anyCaptureOption(opts)) return undefined;
  return {
    blockWrites: !!opts?.blockWrites,
    keepConsent: !!opts?.keepConsent,
    browserPath: opts?.browserPath ?? null,
    ...(opts?.blockTags ? { blockTags: true } : {}),
    ...(opts?.consent ? { consent: opts.consent } : {}),
    ...(opts?.blockWrites ? { stopped: writeGuardOf(browser)?.stopped() ?? [] } : {}),
  };
}

/**
 * Why a comparison that found no difference cannot say so: a request stopped that may have been a read,
 * so the page measured may be missing what it loads. Null when nothing like that was stopped.
 */
export function stoppedReadReason(rec: CaptureOptionsRecord | undefined): string | null {
  const unknown = unknownStops(rec?.stopped);
  if (unknown.length === 0) return null;
  const list = unknown
    .slice(0, 3)
    .map((s) => `${s.method} ${s.host}${s.path}`)
    .join(", ");
  const more = unknown.length > 3 ? ` and ${unknown.length - 3} more` : "";
  return `--block-writes stopped request(s) it cannot tell from a read (${list}${more}): the page measured may lack what they load`;
}

/** The browser named by `--browser-path` is missing or does not start. The result is inconclusive. */
export class BrowserPathError extends Error {
  constructor(path: string, cause: string) {
    super(`--browser-path ${path}: ${cause.split("\n")[0]} (no other browser is used)`);
    this.name = "BrowserPathError";
  }
}

/** Flows that exist to write: `--block-writes` refuses them rather than run them without the guard, or with it. */
export const WRITING_FLOWS = [
  "purchase-journey",
  "cart-interactions",
  "login",
  "account-area",
  "adversarial",
  "checkout",
] as const;

/** The option names in force, for a log line. */
export function describeCaptureOptions(o: CaptureOptionSet | undefined): string {
  return [
    o?.blockWrites ? "--block-writes" : null,
    o?.keepConsent ? "--keep-consent" : null,
    o?.browserPath ? `--browser-path ${o.browserPath}` : null,
    o?.blockTags ? "--block-tags" : null,
    o?.consent ? `--consent ${consentText(o.consent)}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The options that change what a page renders, as a recording keeps them (the browser path does not). */
export type RecordedCaptureRules = Pick<
  CaptureOptionSet,
  "blockWrites" | "keepConsent" | "blockTags" | "consent"
>;

/** What a `--record` writes: nothing when all are off, so a recording without them is unchanged. */
export function recordedRules(o: CaptureOptionSet | undefined): RecordedCaptureRules | undefined {
  const { browserPath: _, sites: __, ...rules } = captureOptionsOf(o ?? {}) ?? {};
  return anyCaptureOption(rules) ? rules : undefined;
}

/**
 * Null when a recording's prod was captured under the options this run applies to cand, else why not:
 * both sides get the same options, and a golden is one side.
 */
export function rulesMismatch(
  recorded: RecordedCaptureRules | undefined,
  now: CaptureOptionSet | undefined,
): string | null {
  const said = (o: RecordedCaptureRules | undefined) => ({
    "--block-writes": o?.blockWrites ? "on" : "off",
    "--keep-consent": o?.keepConsent ? "on" : "off",
    "--block-tags": o?.blockTags ? "on" : "off",
    "--consent": o?.consent ? consentText(o.consent) : "off",
  });
  const [was, is] = [said(recorded), said(now)];
  const diffs = (Object.keys(was) as Array<keyof typeof was>)
    .filter((k) => was[k] !== is[k])
    .map((k) => `${k} was ${was[k]} in the recording and is ${is[k]} now`);
  return diffs.length ? diffs.join("; ") : null;
}

/**
 * The options a command captures `sites` under, the ONE place a recording's rules are taken: what was asked for, plus
 * what `recorded` (its `--golden`) was made with, so nobody has to repeat them. An option asked for that the recording
 * was not made with is a `mismatch`: its prod is not the side this capture would have made, and only what was asked
 * for stands.
 */
export function captureRules(
  asked: CaptureOptionSet | undefined,
  recorded: RecordedCaptureRules | undefined,
  sites: Array<string | undefined>,
): { capture: CaptureOptionSet | undefined; mismatch: string | null } {
  const both = { ...recorded, ...asked };
  const mismatch = recorded || asked ? rulesMismatch(recorded, both) : null;
  const o = mismatch ? { ...asked } : both;
  if (o.consent) o.sites = sites.filter((s): s is string => !!s);
  return { capture: anyCaptureOption(o) ? o : undefined, mismatch };
}

/** The record in words, for the text output: the options, then each request stopped (up to `max`). */
export function captureOptionsLines(rec: CaptureOptionsRecord | undefined, max = 10): string[] {
  if (!rec) return [];
  const on = describeCaptureOptions({
    blockWrites: rec.blockWrites,
    keepConsent: rec.keepConsent,
    browserPath: rec.browserPath ?? undefined,
    blockTags: rec.blockTags,
    consent: rec.consent,
  });
  const lines = [`options: ${on}`];
  if (rec.stopped) {
    lines.push(
      rec.stopped.length
        ? `stopped ${rec.stopped.length} request(s), both sides together:`
        : "stopped no request",
    );
    for (const s of rec.stopped.slice(0, max))
      lines.push(
        `  ${s.kind === "unknown" ? "?" : "×"} ${s.method} ${s.host}${s.path} ×${s.count} (${s.why})`,
      );
    if (rec.stopped.length > max)
      lines.push(`  … ${rec.stopped.length - max} more (--json lists them)`);
  }
  return lines;
}

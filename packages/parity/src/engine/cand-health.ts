import { TOLERANCES } from "../checks/tolerances.ts";
import type { PageCapture } from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";

/**
 * Noticing that a LOCAL candidate got worse DURING the run (engine/cand-prime.ts handles one that
 * starts cold). In a pilot a dev server's loader de-duplication wedged after aborted requests: every
 * later request waited ~10 s per loader, the home page came back at 13% of its size with sections
 * missing, and the empty-data branch of the page threw. Judged as-is, that is a "section crashed"
 * finding and a page 500 px shorter than prod: a defect of the harness, reported as one of the site.
 *
 * THE SIGNAL. Priming already loads every candidate URL once, sequentially, against a server that
 * was healthy by definition (it had just compiled the route). That load is a free baseline per URL:
 * status, document bytes, response time. After the passes the same URLs are requested again, one at
 * a time, with a plain fetch. A server that is fine answers like it did; a wedged one does not, and
 * the difference needs no model of "what a good page looks like". The captures add their own
 * evidence: each carries its document response (status, bytes, time), compared with the same URL's
 * baseline. Alternatives rejected: wall-clock of the passes (the run's own timeouts dominate it),
 * and a health endpoint (not every dev server has one, and a wedged loader pool answers it fine).
 *
 * SCOPING. The run is called degraded by the re-request OR by several captures independently
 * showing collapsed documents. Only then are individual captures marked, and only those carrying
 * their own evidence: a capture of another page, taken before the server went bad, is as good as
 * ever. Everything here is pure; `recheckCand` is the only network call.
 */

const T = TOLERANCES.candHealth;

export interface CandProbe {
  url: string;
  /** 0 = never answered. */
  status: number;
  /** Document bytes (decoded). Null when the body could not be read. */
  bytes: number | null;
  ms: number;
}

export type DegradeKind = "no-answer" | "server-error" | "bytes-collapsed" | "slow";

export interface DegradeEvidence {
  url: string;
  kind: DegradeKind;
  before: CandProbe;
  after: Pick<CandProbe, "status" | "bytes" | "ms">;
}

/** Whether one observation of a URL is worse than its baseline, and how. Null = fine or not comparable. */
export function judgeProbe(
  before: CandProbe,
  after: Pick<CandProbe, "status" | "bytes" | "ms">,
): DegradeKind | null {
  // A URL that never answered at priming has no healthy baseline to degrade from.
  if (before.status === 0) return null;
  if (after.status === 0) return "no-answer";
  // 404/500 on BOTH sides of the comparison is the site's answer, not a degradation.
  if (after.status >= 500 && before.status < 500) return "server-error";
  if (after.status !== before.status && after.status >= 400 && before.status < 400) {
    return "server-error";
  }
  if (
    before.bytes !== null &&
    after.bytes !== null &&
    before.bytes > 0 &&
    after.bytes < before.bytes * T.bytesCollapseRatio.value
  ) {
    return "bytes-collapsed";
  }
  if (after.ms >= Math.max(before.ms * T.slowRatio.value, T.slowFloorMs.value)) return "slow";
  return null;
}

export interface CandHealthVerdict {
  degraded: boolean;
  evidence: DegradeEvidence[];
}

/**
 * Call the candidate degraded from the re-request pass: any hard evidence on one URL, or slowness
 * on `slowMinUrls` URLs. `after` holds the re-request of each baseline URL (absent = not asked).
 */
export function judgeRecheck(
  baselines: ReadonlyMap<string, CandProbe>,
  after: ReadonlyMap<string, Pick<CandProbe, "status" | "bytes" | "ms">>,
): CandHealthVerdict {
  const evidence: DegradeEvidence[] = [];
  for (const [url, before] of baselines) {
    const now = after.get(url);
    if (!now) continue;
    const kind = judgeProbe(before, now);
    if (kind) evidence.push({ url, kind, before, after: now });
  }
  const hard = evidence.some((e) => e.kind !== "slow");
  const slow = evidence.filter((e) => e.kind === "slow").length;
  return { degraded: hard || slow >= T.slowMinUrls.value, evidence };
}

/** The document's own network entry for a capture (the entry a navigation produced). */
function documentEntry(cap: PageCapture) {
  const docs = cap.network.filter((n) => n.resourceType === "document" && n.method === "GET");
  return docs.find((n) => n.url === cap.url || n.url === cap.finalUrl) ?? docs[0];
}

/**
 * Per-capture evidence against the URL's baseline, or null. Only cand captures of a baselined URL
 * can carry it: a page the priming never loaded (flow-discovered PLP/PDP) has nothing to compare
 * with and is left alone rather than guessed at.
 */
export function captureDegradation(
  cap: PageCapture,
  baselines: ReadonlyMap<string, CandProbe>,
): { kind: DegradeKind; text: string } | null {
  if (cap.side !== "cand") return null;
  const before = baselines.get(cap.url);
  if (!before || before.status === 0) return null;
  if (cap.status === 0) {
    return { kind: "no-answer", text: `no answer (the priming load answered ${before.status})` };
  }
  const doc = documentEntry(cap);
  const kind = judgeProbe(before, {
    status: cap.status,
    bytes: doc?.bytes ?? null,
    ms: doc?.durationMs ?? 0,
  });
  if (!kind) return null;
  const kb = (n: number | null) => (n === null ? "?" : `${Math.round(n / 1024)} KB`);
  const text =
    kind === "bytes-collapsed"
      ? `document ${kb(doc?.bytes ?? null)} against ${kb(before.bytes)} at priming`
      : kind === "slow"
        ? `document took ${Math.round((doc?.durationMs ?? 0) / 1000)}s against ${Math.round(before.ms / 1000)}s at priming`
        : `answered ${cap.status} where priming got ${before.status}`;
  return { kind, text };
}

export interface DegradedMarking {
  degraded: boolean;
  /** Captures marked (also set on the objects: `candDegraded`). */
  marked: number;
}

/**
 * Decide whether the run is degraded and mark the affected cand captures in place (`candDegraded`).
 * Degraded = the re-request says so, or `collapsedCapturesMin` captures show a collapsed document
 * on their own (the server may have been restarted or recovered before the re-request). Not
 * degraded: nothing is marked, even a capture with a lone slow document: one slow request is not
 * evidence about the server (tolerances.candHealth.slowMinUrls).
 */
export function markDegradedCaptures(
  candPages: PageCapture[],
  baselines: ReadonlyMap<string, CandProbe>,
  recheck: CandHealthVerdict,
): DegradedMarking {
  if (baselines.size === 0) return { degraded: false, marked: 0 };
  const own = candPages.map((cap) => ({ cap, d: captureDegradation(cap, baselines) }));
  const collapsed = own.filter((o) => o.d?.kind === "bytes-collapsed").length;
  const degraded = recheck.degraded || collapsed >= T.collapsedCapturesMin.value;
  if (!degraded) return { degraded: false, marked: 0 };
  let marked = 0;
  for (const { cap, d } of own) {
    if (!d) continue;
    cap.candDegraded = d.text;
    marked++;
  }
  return { degraded: true, marked };
}

/** Whether to watch this candidate at all: same scope as priming. */
export function watchesCandHealth(candBase: string): boolean {
  return isLocalhost(candBase);
}

/**
 * Re-request every baseline URL once, strictly sequentially, with a generous cap. Sequential and
 * patient on purpose: an aborted request is what wedges this kind of server, so the probe that
 * looks for the damage must not add to it. A throw/timeout is recorded as status 0.
 */
export async function recheckCand(
  urls: readonly string[],
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<Map<string, Pick<CandProbe, "status" | "bytes" | "ms">>> {
  const out = new Map<string, Pick<CandProbe, "status" | "bytes" | "ms">>();
  for (const url of urls) {
    const t = Date.now();
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: opts.headers,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
      });
      const body = await res.arrayBuffer();
      out.set(url, { status: res.status, bytes: body.byteLength, ms: Date.now() - t });
    } catch {
      out.set(url, { status: 0, bytes: null, ms: Date.now() - t });
    }
  }
  return out;
}

export interface CandHealthReport {
  degraded: boolean;
  /** Baselines taken at priming; 0 = nothing was watched (remote candidate, priming off). */
  baselined: number;
  captures: number;
  evidence: Array<{
    url: string;
    kind: DegradeKind;
    before: { status: number; bytes: number | null; ms: number };
    after: { status: number; bytes: number | null; ms: number };
  }>;
}

export function buildCandHealthReport(
  baselines: ReadonlyMap<string, CandProbe>,
  recheck: CandHealthVerdict,
  marking: DegradedMarking,
): CandHealthReport {
  return {
    degraded: marking.degraded,
    baselined: baselines.size,
    captures: marking.marked,
    evidence: recheck.evidence.map((e) => ({
      url: e.url,
      kind: e.kind,
      before: { status: e.before.status, bytes: e.before.bytes, ms: e.before.ms },
      after: e.after,
    })),
  };
}

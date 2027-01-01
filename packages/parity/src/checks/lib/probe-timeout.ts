import { isLocalhost } from "../../util/localhost.ts";
import { politeFetch } from "../../engine/noise.ts";

/**
 * Timeout for a check's own fetch probe. A probe that times out ABORTS its request, and an aborted
 * request is what wedges a local dev server's loader de-duplication (the entry never settles and
 * every later request queues behind it); a local candidate is slow on a first compile, not dead. So
 * a local URL waits generously, and the abort becomes the rare "really not answering" case. Remote
 * URLs keep the caller's number: prod/deployed builds do not have this failure.
 */
export const LOCAL_PROBE_TIMEOUT_MS = 60_000;

export function probeTimeoutMs(url: string, remoteMs: number): number {
  return isLocalhost(url) ? Math.max(remoteMs, LOCAL_PROBE_TIMEOUT_MS) : remoteMs;
}

/**
 * The status of a candidate link that is about to be called broken. Some servers answer 404 or 405 to a HEAD of a
 * page they serve, so a bad HEAD is asked again as the GET a visitor makes. Candidate only: a golden recording holds
 * production's HEADs and would be stale for a GET it never saw.
 */
export async function confirmBroken(url: string, head: number): Promise<number> {
  if (head >= 200 && head < 400) return head;
  try {
    const res = await politeFetch(
      url,
      { redirect: "follow" },
      { timeoutMs: probeTimeoutMs(url, 8_000) },
    );
    await res.body?.cancel();
    return res.status;
  } catch {
    return head;
  }
}

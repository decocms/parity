import { isLocalhost } from "../../util/localhost.ts";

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

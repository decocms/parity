export interface HubConfig {
  url: string;
  machineToken: string;
}
export function localCredentialFile(env?: Record<string, string | undefined>): string;
export function hubConfig(env?: Record<string, string | undefined>): HubConfig | null;
export function assertTransport(url: string): void;
export type LeaseResult =
  | { label: string; token: string; planType: string }
  | { none: true; earliestAt: string | null; status: number; error: string };
export function lease(
  cfg: HubConfig,
  request?: { role?: string; model?: string },
  fetchImpl?: typeof fetch,
): Promise<LeaseResult>;
export function report(
  cfg: HubConfig,
  body: {
    label: string;
    event: "limited" | "ok" | "failed";
    resetAt?: string;
    model?: string;
    usage?: { input?: number | null; output?: number | null; cacheWrite?: number | null };
  },
  fetchImpl?: typeof fetch,
): Promise<boolean>;

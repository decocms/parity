/**
 * Per-feature model routing. Each LLM call site declares its `feature`, and
 * we map to a model tier (haiku / sonnet / opus). Tiers map to provider-specific
 * model IDs. Users can override per-feature or globally via CLI flags.
 *
 * The default map biases toward the cheapest model that still does the job:
 * selector discovery and step recovery need fast small calls; visual diff,
 * and explain default to sonnet-class reasoning. Opt into opus on
 * the reasoning-heavy calls with `--llm-premium` (issue #256).
 */

export type Feature =
  | "selector-discovery"
  | "step-recovery"
  | "search-terms"
  | "plp-matching"
  | "pdp-matching"
  | "section-understanding"
  | "visual-diff"
  | "explain"
  | "component-detection";

const ALL_FEATURES: readonly Feature[] = [
  "selector-discovery",
  "step-recovery",
  "search-terms",
  "plp-matching",
  "pdp-matching",
  "section-understanding",
  "visual-diff",
  "explain",
  "component-detection",
];

export type ModelTier = "haiku" | "sonnet" | "opus";

export type Provider = "anthropic" | "openrouter" | "claude-agent-sdk";

/**
 * Default tier per feature. Selector-related features (discovery, recovery,
 * PLP/PDP matching) default to Sonnet because Haiku regressed real
 * purchase-journey runs against bagaggio in 0.11.x: Haiku-discovered
 * selectors didn't match the PLP markup and Haiku step-recovery couldn't
 * find a product card either, causing the journey to skip enter-pdp and
 * everything downstream. Lighter calls (search-terms) stay on Haiku.
 * Issue #102 (regression from #66).
 *
 * Want the old Haiku-everywhere behavior to save cost? Use
 * `--llm-tier-default haiku` to flip everything in one shot. Want opus on the
 * reasoning-heavy calls? Use `--llm-premium` (see `PREMIUM_FEATURE_TIER`).
 *
 * `explain` defaults to **sonnet**, not opus (issue #256): on real runs opus
 * blew the 60s LLM timeout on almost every aggregate/fix and cost the most,
 * while sonnet produces equivalent patches for the vast majority of fixes.
 * Opt into opus for the hard cases with `--llm-premium`.
 */
export const DEFAULT_FEATURE_TIER: Record<Feature, ModelTier> = {
  "selector-discovery": "sonnet",
  "step-recovery": "sonnet",
  "search-terms": "haiku",
  "plp-matching": "sonnet",
  "pdp-matching": "sonnet",
  "section-understanding": "sonnet",
  "visual-diff": "sonnet",
  explain: "sonnet",
  // M5 `parity extract` optional component-relabeling pass — same tier as
  // section-understanding (reads compacted HTML, no vision needed).
  "component-detection": "sonnet",
};

/**
 * `--llm-premium` overlay: bumps only the reasoning-heavy features to opus,
 * leaving the mechanical ones (selectors, search-terms) on their cheaper
 * defaults. Applied above `DEFAULT_FEATURE_TIER` but below an explicit
 * `--llm-tier-default`/per-feature override (issue #256).
 */
const PREMIUM_FEATURE_TIER: Partial<Record<Feature, ModelTier>> = {
  explain: "opus",
  "visual-diff": "opus",
};

/**
 * Provider-specific model identifiers per tier.
 *
 * `claude-agent-sdk` takes the tier aliases: Claude Code resolves `haiku` / `sonnet` / `opus` to the
 * current generation, so that path follows each release with no edit here. It can, because it asks
 * for structured output (providers/claude-agent-sdk.ts), which every generation accepts.
 *
 * `anthropic` is pinned, because the API has no "latest" alias and because a generation can break
 * the request: client.ts forces the tool (`tool_choice: {type: "tool"}`), which Sonnet 5.5 and
 * Opus 5.5 reject with a 400. Haiku 5.5 accepts it (it skips thinking on a forced call, which a
 * 200-token search-terms call does not need). `bun run models:check` lists the newer models the
 * API serves for each tier, so a bump is a decision, not a surprise.
 *
 * OpenRouter slugs follow `anthropic/<family>-<version>`; override with the env vars.
 */
export const PROVIDER_MODELS: Record<Provider, Record<ModelTier, string>> = {
  anthropic: {
    haiku: "claude-haiku-5-5",
    sonnet: "claude-sonnet-5",
    opus: "claude-opus-5",
  },
  openrouter: {
    haiku: process.env.PARITY_OPENROUTER_MODEL_HAIKU ?? "anthropic/claude-haiku-4.5",
    sonnet: process.env.PARITY_OPENROUTER_MODEL ?? "anthropic/claude-sonnet-4.5",
    opus: process.env.PARITY_OPENROUTER_MODEL_OPUS ?? "anthropic/claude-opus-4.7",
  },
  "claude-agent-sdk": {
    haiku: "haiku",
    sonnet: "sonnet",
    opus: "opus",
  },
};

// Mutable overrides applied via CLI flags. Mutated once at startup, read on each call.
const featureOverrides: Partial<Record<Feature, string>> = {};
let defaultTierOverride: ModelTier | null = null;
let defaultModelOverride: string | null = null;
let premiumEnabled = false;

/**
 * Apply CLI flag overrides. Call once at startup. Pass `null`/undefined to clear.
 * - `perFeature`: `{ "visual-diff": "opus-4-7" }` → exact model ID override for that feature
 * - `defaultTier`: bumps the default tier for every feature that doesn't have a per-feature override
 * - `defaultModel`: forces every feature to use this exact model ID (highest precedence)
 */
export function applyModelOverrides(opts: {
  perFeature?: Partial<Record<Feature, string>>;
  defaultTier?: ModelTier | null;
  defaultModel?: string | null;
  premium?: boolean;
}): void {
  if (opts.perFeature) {
    for (const k of Object.keys(opts.perFeature) as Feature[]) {
      const v = opts.perFeature[k];
      if (v) featureOverrides[k] = v;
    }
  }
  if (opts.defaultTier !== undefined) defaultTierOverride = opts.defaultTier;
  if (opts.defaultModel !== undefined) defaultModelOverride = opts.defaultModel;
  if (opts.premium !== undefined) premiumEnabled = opts.premium;
}

export function resetModelOverrides(): void {
  for (const k of Object.keys(featureOverrides) as Feature[]) delete featureOverrides[k];
  defaultTierOverride = null;
  defaultModelOverride = null;
  premiumEnabled = false;
}

/**
 * `PARITY_LLM_MODEL=<feature>=<model>,…`: the per-feature override as an env var. `--llm-model`
 * exists only on `parity run`; the env var reaches every command (section, extract, explain, the
 * plan workers) without threading a flag through each, which is what trying one role on another
 * tier needs. A malformed entry is said once on stderr: silently running the default would make the
 * comparison measure the default against itself.
 */
let envSpec: string | undefined;
let envParsed: Partial<Record<Feature, string>> = {};
function envFeatureOverrides(): Partial<Record<Feature, string>> {
  const spec = process.env.PARITY_LLM_MODEL ?? "";
  if (spec === envSpec) return envParsed;
  envSpec = spec;
  const { overrides, errors } = parseFeatureOverrides(spec);
  if (errors.length) console.error(`[llm] PARITY_LLM_MODEL: ${errors.join("; ")}`);
  envParsed = overrides;
  return envParsed;
}

/*
 * Trying a faster (cheaper) model on one role — the procedure, since a tier is never changed on
 * judgement alone (#102: a Haiku downgrade broke the purchase journey):
 *
 *   1. Fix the inputs: one target, the same pages/flows, one ledger per arm so they do not mix:
 *      `PARITY_USAGE_LOG=/tmp/arm-a/llm-usage.jsonl`, then `/tmp/arm-b/llm-usage.jsonl`.
 *   2. Baseline arm: run as usual. Candidate arm: the same command with only that role moved, e.g.
 *      `PARITY_LLM_MODEL=step-recovery=claude-haiku-5-5 parity run …`.
 *   3. Compare with `parity usage --dir /tmp/arm-a` vs `/tmp/arm-b` (`--json` to diff): `By model`
 *      confirms the candidate model actually served the role; then p50/p90 latency, empty and error
 *      rate, tokens, cost for that feature.
 *   4. Compare the outcome, not just the call: the run's own result (journey steps reached, score,
 *      findings) on both arms. Empty rate is the LLM-side proxy; the run outcome is the verdict.
 *   5. Keep only if outcomes hold on every input. Then change `DEFAULT_FEATURE_TIER` in a PR that
 *      carries both `parity usage` tables and the outcome comparison; otherwise record the result
 *      in the comment above the tier so nobody re-runs the same experiment.
 */

/**
 * Resolve the model ID for a feature/provider pair. Precedence:
 *   1. `--llm-model-default <model>` (defaultModelOverride) — wins everything
 *   2. `--llm-model <feat>=<model>` (featureOverrides[feature]), then `PARITY_LLM_MODEL`
 *   3. `--llm-tier-default <tier>` (defaultTierOverride) + provider map
 *   4. `--llm-premium` (PREMIUM_FEATURE_TIER overlay, reasoning-heavy → opus)
 *   5. DEFAULT_FEATURE_TIER[feature] + provider map
 */
export function resolveModel(feature: Feature, provider: Provider): string {
  if (defaultModelOverride) return defaultModelOverride;
  const perFeature = featureOverrides[feature] ?? envFeatureOverrides()[feature];
  if (perFeature) return perFeature;
  const tier =
    defaultTierOverride ??
    (premiumEnabled
      ? (PREMIUM_FEATURE_TIER[feature] ?? DEFAULT_FEATURE_TIER[feature])
      : DEFAULT_FEATURE_TIER[feature]);
  return PROVIDER_MODELS[provider][tier];
}

/**
 * Parse a `<feature>=<model>,<feature>=<model>` CLI string into the override map.
 * Unknown feature keys are reported in the returned `errors` array and skipped.
 */
export function parseFeatureOverrides(spec: string): {
  overrides: Partial<Record<Feature, string>>;
  errors: string[];
} {
  const overrides: Partial<Record<Feature, string>> = {};
  const errors: string[] = [];
  const known = new Set<string>(ALL_FEATURES);
  for (const pair of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq < 0) {
      errors.push(`malformed override "${pair}" (expected feature=model)`);
      continue;
    }
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!known.has(key)) {
      errors.push(`unknown feature "${key}" (valid: ${ALL_FEATURES.join(", ")})`);
      continue;
    }
    if (!value) {
      errors.push(`empty model for feature "${key}"`);
      continue;
    }
    overrides[key as Feature] = value;
  }
  return { overrides, errors };
}

/** Snapshot the resolved model per feature for the active provider — used for the startup banner. */
export function snapshotResolved(provider: Provider): Record<Feature, string> {
  const out = {} as Record<Feature, string>;
  for (const f of ALL_FEATURES) out[f] = resolveModel(f, provider);
  return out;
}

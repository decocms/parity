/**
 * Environment scenarios — the conditions a shopper is really in when a page breaks: a slow
 * network, a phone in low-power mode, a link opened inside Instagram's in-app browser, a return
 * visit with yesterday's cookies, a keyboard instead of a mouse.
 *
 * A scenario is DATA (this table), applied to a browser context before a flow runs. Two rules
 * the rest of the code hangs on:
 *
 * - **No scenario = today's run, byte for byte.** `scenario` is an optional field on captures and
 *   steps; unset, every pairing key and step name is what it was. Old report.json files pair and
 *   score exactly as before (AGENTS.md: report changes are additive only).
 * - **A scenario never goes into a step `name`.** Checks pair steps by name; `homepage@slow-3g`
 *   would silently unpair every flow. The scenario rides beside the name, and each check sees one
 *   scenario at a time (the run filters its context per scenario), so the 51 checks that look a
 *   flow up by `(flow, viewport)` never need to learn about scenarios.
 *
 * Some conditions only exist on a real phone (VoiceOver, iOS Low Power Mode). Those presets are
 * `manualOnly`: a run refuses them with the reason, and they become a guided checklist a person
 * executes and attests. A manual scenario is never reported as automated coverage.
 */

type ScenarioKind = "network" | "power" | "in-app" | "storage" | "a11y";

interface NetworkConditions {
  /** Added round-trip latency, ms. */
  latencyMs: number;
  /** Throughput, kilobits per second. */
  downKbps: number;
  upKbps: number;
  /** Load the page online, then cut the network: what does the next interaction do? */
  offlineAfterLoad?: boolean;
}

export interface Scenario {
  id: string;
  label: string;
  kind: ScenarioKind;
  /** What a reader learns from this scenario failing — shown in `parity scenarios` and the docs. */
  why: string;
  network?: NetworkConditions;
  /** CDP `Emulation.setCPUThrottlingRate` factor (4 = four times slower). */
  cpuThrottle?: number;
  media?: { reducedMotion?: boolean; reducedData?: boolean };
  /**
   * Leave CSS animations running. Every capture freezes them by default to keep screenshots
   * stable (`DISABLE_ANIMATIONS_CSS` in engine/browser.ts); a motion scenario that froze them
   * would measure the freeze, not the site.
   */
  keepMotion?: boolean;
  /** Replaces the viewport's user agent. */
  userAgent?: string;
  /** Query parameters a real arrival carries (an in-app share adds `fbclid`, `utm_source`…). */
  urlDecorations?: Record<string, string>;
  /** `returning`: warm one visit, keep its storage state, then open the page again. */
  storage?: "fresh" | "returning";
  a11y?: "keyboard" | "tree";
  /** Needs a CDP session — on a non-Chromium engine the scenario is inconclusive, never skipped silently. */
  needsCdp?: boolean;
  /** Only reproducible on a real device: a guided checklist, never an automated run. */
  manualOnly?: boolean;
}

// In-app browser user agents. These are representative shapes (the app token after a mobile
// Safari/Chrome UA), which is what sites sniff for; refresh them from a real device when an app
// changes its format. The token, not the version, is what a check relies on.
const IOS_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

export const SCENARIOS: readonly Scenario[] = [
  {
    id: "private",
    label: "Navegação anônima (contexto limpo)",
    kind: "storage",
    why: "The default: no cookies, no storage. Named so a matrix can show it next to `returning`.",
    storage: "fresh",
  },
  {
    id: "returning",
    label: "Visita de retorno (cookies e storage persistidos)",
    kind: "storage",
    why: "Cart, session, CEP and consent must survive a second visit; a fresh context never sees that.",
    storage: "returning",
  },
  {
    id: "slow-4g",
    label: "Rede lenta (4G ruim)",
    kind: "network",
    why: "Skeletons, image priority and layout shift only show when bytes arrive late.",
    network: { latencyMs: 150, downKbps: 1600, upKbps: 750 },
    needsCdp: true,
  },
  {
    id: "slow-3g",
    label: "Rede muito lenta (3G)",
    kind: "network",
    why: "Timeouts, double submits and spinners that never end appear on a 3G link.",
    network: { latencyMs: 400, downKbps: 400, upKbps: 400 },
    needsCdp: true,
  },
  {
    id: "offline-after-load",
    label: "Cai a conexão depois de carregar",
    kind: "network",
    why: "The next click with no network must fail visibly, not hang or lose the cart.",
    network: { latencyMs: 0, downKbps: 0, upKbps: 0, offlineAfterLoad: true },
    needsCdp: true,
  },
  {
    id: "low-power",
    label: "Economia de bateria (CPU lenta, reduced motion/data)",
    kind: "power",
    why: "A slow CPU delays hydration; prefers-reduced-motion and reduced-data change what renders.",
    cpuThrottle: 4,
    media: { reducedMotion: true, reducedData: true },
    keepMotion: true,
    needsCdp: true,
  },
  {
    id: "inapp-instagram",
    label: "Link aberto no navegador do Instagram",
    kind: "in-app",
    why: "In-app webviews sniff differently, strip popups and arrive with tracking params.",
    userAgent: `${IOS_SAFARI} Instagram 380.0.0.0.0 (iPhone16,2; iOS 18_5; pt_BR; pt-BR; scale=3.00; 1290x2796)`,
    urlDecorations: { utm_source: "instagram", utm_medium: "social", igshid: "parity" },
  },
  {
    id: "inapp-facebook",
    label: "Link aberto no navegador do Facebook",
    kind: "in-app",
    why: "The Facebook webview adds `fbclid`; a redirect or cache key that drops it loses the page.",
    userAgent: `${IOS_SAFARI} [FBAN/FBIOS;FBAV/480.0.0.0;FBBV/0;FBDV/iPhone16,2;FBMD/iPhone;FBSN/iOS;FBSV/18.5;FBSS/3;FBLC/pt_BR]`,
    urlDecorations: { utm_source: "facebook", utm_medium: "social", fbclid: "parity" },
  },
  {
    id: "inapp-whatsapp",
    label: "Link aberto a partir do WhatsApp",
    kind: "in-app",
    why: "A WhatsApp share arrives with its own params and, on Android, inside a webview.",
    userAgent: `${IOS_SAFARI} WhatsApp/2.25.0`,
    urlDecorations: { utm_source: "whatsapp", utm_medium: "social" },
  },
  {
    id: "keyboard",
    label: "Só teclado (Tab, Enter, Esc)",
    kind: "a11y",
    why: "Tab order, visible focus, focus trapped in a modal and returned on close.",
    a11y: "keyboard",
  },
  {
    id: "a11y-tree",
    label: "Árvore de acessibilidade (o que um leitor de tela lê)",
    kind: "a11y",
    why: "Roles, accessible names and states a screen reader announces, prod against cand.",
    a11y: "tree",
    needsCdp: true,
  },
  {
    id: "voiceover",
    label: "VoiceOver no iPhone",
    kind: "a11y",
    why: "What VoiceOver actually announces and in what order; no emulator reproduces it.",
    manualOnly: true,
  },
  {
    // The `inapp-*` presets above carry the app's user agent and arrival params, not its webview: the app's own
    // cookie jar, popup and login handling, the "open in browser" hand-off. Those exist only inside the real app.
    id: "inapp-instagram-app",
    label: "Link aberto dentro do app do Instagram, num celular de verdade",
    kind: "in-app",
    why: "The emulated in-app scenarios reproduce the user agent and the tracking params, not the app's webview; only the real app shows its login, popups and hand-off.",
    manualOnly: true,
  },
  {
    id: "ios-low-power",
    label: "Modo Pouca Energia no iPhone",
    kind: "power",
    why: "iOS throttles timers and video autoplay in Low Power Mode; only a device shows it.",
    manualOnly: true,
  },
];

/**
 * Pages a scenario pass visits. Bounded: every page costs scenarios × viewports × 2 loads. Here, not in the pass,
 * so the hub can say the bound without loading a browser module.
 */
export const SCENARIO_MAX_PAGES = 5;

const BY_ID = new Map(SCENARIOS.map((s) => [s.id, s]));

export function scenarioById(id: string): Scenario | undefined {
  return BY_ID.get(id);
}

export type ScenarioResolution =
  | { ok: true; scenarios: Scenario[] }
  | { ok: false; reason: string };

/**
 * Resolve a `--scenario a,b` list (or `.parityrc` `scenarios`). An unknown id or a manual-only
 * one is an error, never dropped: a run asked for `voiceover` that quietly ran without it would
 * report coverage nobody measured.
 */
export function resolveScenarios(ids: readonly string[]): ScenarioResolution {
  const clean = [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
  const unknown = clean.filter((id) => !BY_ID.has(id));
  if (unknown.length) {
    return { ok: false, reason: `unknown scenario: ${unknown.join(", ")} (see \`parity scenarios\`)` };
  }
  const manual = clean.filter((id) => BY_ID.get(id)?.manualOnly);
  if (manual.length) {
    return {
      ok: false,
      reason: `${manual.join(", ")} only exist on a real device: a guided checklist, not an automated run`,
    };
  }
  return { ok: true, scenarios: clean.map((id) => BY_ID.get(id) as Scenario) };
}

/** Append a scenario's arrival params to a URL, keeping any the URL already has. */
export function decorateUrl(url: string, scenario: Scenario | undefined): string {
  if (!scenario?.urlDecorations) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  for (const [k, v] of Object.entries(scenario.urlDecorations)) {
    if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  }
  return u.toString();
}

function conditions(s: Scenario): string {
  const out: string[] = [];
  if (s.network) {
    out.push(
      s.network.offlineAfterLoad
        ? "offline after load"
        : `${s.network.latencyMs} ms RTT, ${s.network.downKbps}/${s.network.upKbps} kbps`,
    );
  }
  if (s.cpuThrottle) out.push(`CPU ${s.cpuThrottle}×`);
  if (s.media?.reducedMotion) out.push("prefers-reduced-motion");
  if (s.media?.reducedData) out.push("prefers-reduced-data");
  if (s.keepMotion) out.push("animations kept");
  if (s.urlDecorations) out.push(`?${new URLSearchParams(s.urlDecorations).toString()}`);
  if (s.userAgent) out.push("in-app user agent");
  if (s.storage === "returning") out.push("storage kept between visits");
  if (s.storage === "fresh") out.push("clean context");
  if (s.a11y) out.push(s.a11y === "keyboard" ? "keyboard only" : "accessibility tree");
  return out.join(" · ");
}

/** The docs table (`docs/scenarios.md` is this output; a test keeps them equal). */
export function scenariosMarkdown(list: readonly Scenario[] = SCENARIOS): string {
  const row = (s: Scenario) =>
    `| \`${s.id}\` | ${s.label} | ${s.manualOnly ? "manual (device)" : "automated"} | ${conditions(s) || "—"} | ${s.why} |`;
  return [
    "| id | Scenario | Mode | Conditions | Why |",
    "| --- | --- | --- | --- | --- |",
    ...list.map(row),
  ].join("\n");
}

export interface CdpCommand {
  method: string;
  params: Record<string, unknown>;
}

/**
 * The CDP calls that put one page under a scenario, in order. Pure, so the mapping from preset
 * to protocol is tested without a browser. CDP sessions are per page, so `newContext` runs these
 * on every page the context opens, before its first navigation.
 *
 * `offline-after-load` emits nothing here on purpose: throttling to 0 kbps up front would block
 * the very load the scenario needs to finish first; the scenario pass cuts the network after it.
 */
export function scenarioCdpCommands(s: Scenario): CdpCommand[] {
  const out: CdpCommand[] = [];
  if (s.network && !s.network.offlineAfterLoad) {
    out.push({ method: "Network.enable", params: {} });
    out.push({
      method: "Network.emulateNetworkConditions",
      params: {
        offline: false,
        latency: s.network.latencyMs,
        // CDP wants bytes per second.
        downloadThroughput: Math.round((s.network.downKbps * 1024) / 8),
        uploadThroughput: Math.round((s.network.upKbps * 1024) / 8),
      },
    });
  }
  if (s.cpuThrottle && s.cpuThrottle > 1) {
    out.push({ method: "Emulation.setCPUThrottlingRate", params: { rate: s.cpuThrottle } });
  }
  if (s.media?.reducedData) {
    // One call sets every emulated media feature: list reduced-motion again, or this call would
    // reset the one Playwright's `reducedMotion` context option already set.
    const features = [{ name: "prefers-reduced-data", value: "reduce" }];
    if (s.media.reducedMotion) features.push({ name: "prefers-reduced-motion", value: "reduce" });
    out.push({ method: "Emulation.setEmulatedMedia", params: { features } });
  }
  return out;
}

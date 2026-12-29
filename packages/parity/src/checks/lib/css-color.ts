/**
 * Parse a computed CSS colour into alpha and (when it is expressible in sRGB) channels.
 *
 * Why this exists: the same colour serialises differently across stacks. Tailwind v3 computes to
 * `rgb(255 255 255 / 0.08)` / `rgba(...)`, v4 to `oklch(...)` / `oklab(...)` or `color(srgb ...)`,
 * and a string compare of those reports a difference where there is none. Alpha is readable from
 * every functional form (the part after the `/`), channels only where we can convert; a colour we
 * cannot read yields `null` for that part and the caller must not judge it (a guess here would be
 * a false finding, the failure class this repo is most wary of).
 */
export interface ParsedColor {
  /** 0-1, null when the form carries one we cannot read (an unresolved `color-mix()`). */
  alpha: number | null;
  /** sRGB channels 0-1, null when the colour space is not converted (display-p3, lab, color-mix). */
  rgb: [number, number, number] | null;
}

const num = (s: string | undefined): number | null => {
  if (s === undefined || s === "none") return s === "none" ? 0 : null;
  const v = s.endsWith("%") ? Number.parseFloat(s) / 100 : Number.parseFloat(s);
  return Number.isFinite(v) ? v : null;
};

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function parseAlpha(raw: string | undefined): number | null {
  if (raw === undefined) return 1;
  const v = num(raw);
  return v === null ? null : clamp01(v);
}

/** Linear-light sRGB channel to gamma-encoded. */
const encode = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function oklabToSrgb(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    clamp01(encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    clamp01(encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    clamp01(encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)),
  ];
}

export function parseCssColor(input: string | null | undefined): ParsedColor | null {
  const v = (input ?? "").trim().toLowerCase();
  if (!v) return null;
  if (v === "transparent") return { alpha: 0, rgb: [0, 0, 0] };
  const m = /^([a-z-]+)\((.*)\)$/.exec(v);
  if (!m) return null;
  const fn = m[1] as string;
  const [body = "", alphaRaw] = (m[2] as string).split("/").map((x) => x.trim());
  // Legacy comma syntax carries alpha as a 4th comma part, modern syntax after `/`.
  const parts = body.split(/[\s,]+/).filter(Boolean);
  // Typed wide: `parts.pop()` is `string | undefined`, and the cockpit compiles this file too
  // (through `qa/checklist.ts`) with `noUncheckedIndexedAccess`.
  let alphaStr: string | undefined = alphaRaw;
  if (
    alphaStr === undefined &&
    (fn === "rgba" || fn === "rgb" || fn === "hsla") &&
    parts.length === 4
  ) {
    alphaStr = parts.pop();
  }
  const alpha = parseAlpha(alphaStr);

  if (fn === "rgb" || fn === "rgba") {
    if (parts.length !== 3) return null;
    const ch = parts.map((p) => {
      const x = num(p);
      return x === null ? null : p.endsWith("%") ? x : x / 255;
    });
    if (ch.some((x) => x === null)) return { alpha, rgb: null };
    return { alpha, rgb: ch.map((x) => clamp01(x as number)) as [number, number, number] };
  }
  if (fn === "color" && parts[0] === "srgb") {
    const ch = parts.slice(1, 4).map(num);
    if (ch.length !== 3 || ch.some((x) => x === null)) return { alpha, rgb: null };
    return { alpha, rgb: ch.map((x) => clamp01(x as number)) as [number, number, number] };
  }
  if (fn === "oklab" || fn === "oklch") {
    const L = num(parts[0]);
    const x = num(parts[1]);
    const y = num(parts[2]);
    if (L === null || x === null || y === null) return { alpha, rgb: null };
    if (fn === "oklab") return { alpha, rgb: oklabToSrgb(L, x, y) };
    const h = (y * Math.PI) / 180;
    return { alpha, rgb: oklabToSrgb(L, x * Math.cos(h), x * Math.sin(h)) };
  }
  // color-mix(), lab(), lch(), hsl(), display-p3...: a mix's alpha depends on its operands, so
  // none of it is read; the caller treats this as "not judged".
  if (fn === "color-mix") return null;
  return { alpha, rgb: null };
}

/** Largest per-channel difference of two parsed colours (0-1); null when either has no channels. */
export function channelDistance(a: ParsedColor, b: ParsedColor): number | null {
  if (!a.rgb || !b.rgb) return null;
  return Math.max(...a.rgb.map((c, i) => Math.abs(c - (b.rgb as number[])[i]!)));
}

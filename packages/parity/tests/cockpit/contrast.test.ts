import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The 4.5:1 floor for the 12px text the hub is full of, measured on the token values the stylesheets
 * really declare (vendored design system + this app's overrides), in both modes. A test that reads
 * the CSS, so changing a token cannot quietly pass.
 */
const css = (p: string) => readFileSync(new URL(`../../../cockpit/${p}`, import.meta.url), "utf8");
const vendor = css("vendor/decocms-ui/styles/global.css");
const app = css("src/styles.css");

/** `--name: oklch(L C H)` declared inside the first `selector { ... }` block of `src`, merged over earlier ones. */
function tokens(selector: string, ...srcs: string[]): Record<string, [number, number, number]> {
  const out: Record<string, [number, number, number]> = {};
  for (const src of srcs) {
    for (const block of src.matchAll(new RegExp(`(?:^|\\n)${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`, "g"))) {
      for (const m of block[1]!.matchAll(/--([\w-]+):\s*oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/g)) out[m[1]!] = [Number(m[2]), Number(m[3]), Number(m[4])];
    }
  }
  return out;
}

function lin([L, C, h]: [number, number, number]): [number, number, number] {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const c = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  return c.map((v) => Math.min(1, Math.max(0, v))) as [number, number, number];
}
const Y = (c: [number, number, number]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const ratio = (a: [number, number, number], b: [number, number, number]) => {
  const [x, y] = [Y(lin(a)), Y(lin(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const modes = { light: tokens(":root", vendor, app), dark: { ...tokens(":root", vendor, app), ...tokens(".dark", vendor, app) } };
const SURFACES = ["background", "card", "muted"] as const;
const TEXT = ["muted-foreground", "tone-ok", "tone-warn", "tone-info", "tone-bad"] as const;

describe("text contrast >= 4.5:1", () => {
  it("reads the tokens it is about to judge (floor: nothing read means nothing judged)", () => {
    for (const mode of Object.values(modes)) for (const k of [...SURFACES, ...TEXT]) expect(mode[k], k).toBeDefined();
  });
  for (const [name, t] of Object.entries(modes)) {
    for (const fg of TEXT) {
      for (const bg of SURFACES) {
        it(`${name}: ${fg} on ${bg}`, () => {
          expect(ratio(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }
  it("the fill colours the chips used to take their text from were under the floor (the test can fail)", () => {
    expect(ratio(modes.dark.destructive!, modes.dark.card!)).toBeLessThan(4.5);
    expect(ratio(modes.light.warning!, modes.light.card!)).toBeLessThan(4.5);
  });
});

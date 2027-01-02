import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentKitRoot } from "../../src/agent-kit.ts";
import {
  TARGETS,
  TARGET_NAMES,
  getTargetTheme,
  listTargets,
} from "../../src/migrate/targets/index.ts";
import type { ThemeBundle } from "../../src/types/migrate.ts";

const THEME: ThemeBundle = {
  colors: {
    primary: "#0a5",
    secondary: "#f30",
    background: "#fff",
    text: "#111",
    palette: [],
  },
  typography: { fontFamilies: ["Inter", "Georgia"], sizeScale: [] },
  spacingScale: [],
  radii: ["2px", "8px", "16px"],
  shadows: ["0 1px 2px rgba(0,0,0,.1)"],
  breakpoints: ["640px", "768px", "1024px", "1280px"],
  motion: { durations: [], easings: [] },
  tokens: {},
} as unknown as ThemeBundle;

describe("target theme registry (#309)", () => {
  it("declares a starter theme for every registered target", () => {
    // The bug this replaces: theme generation was hardcoded to one target, so the others silently
    // produced nothing. A target may legitimately have no theme — but it has to be visible here,
    // not an omission in a caller.
    const missing = TARGET_NAMES.filter((name) => !getTargetTheme(name));
    expect(missing).toEqual([]);
  });

  it("declares a template for every registered target, with its theme inside the copied tree", () => {
    // template-bootstrap fails on a target with none: the run would stop at that phase.
    expect(TARGET_NAMES.length).toBeGreaterThanOrEqual(6);
    for (const name of TARGET_NAMES) {
      const b = TARGETS[name]?.bootstrap;
      expect(b?.template, name).toMatch(/^[\w.-]+\/[\w.-]+$/);
      expect(b?.themeAt, name).toMatch(/^src\/.+\.(s?css)$/);
    }
  });

  it("gives FastStore v4 SCSS, because @faststore/cli mandates the --fs-* contract", () => {
    const t = getTargetTheme("faststore-v4");
    expect(t?.filename).toBe("custom-theme.scss");
    const out = t?.build(THEME) ?? "";
    expect(out).toContain("--fs-");
    expect(out).not.toContain("@theme");
  });

  it("gives the Tailwind targets a @theme block", () => {
    for (const name of ["faststore-next", "tanstack-deco"]) {
      const t = getTargetTheme(name);
      expect(t?.filename, name).toBe("theme.css");
      const out = t?.build(THEME) ?? "";
      expect(out, name).toContain("@theme {");
      expect(out, name).toContain("--color-brand-primary: #0a5;");
    }
  });

  it("names the command that produced the file, so the header is not misleading", () => {
    expect(getTargetTheme("faststore-deco-file")?.build(THEME)).toContain(
      "--target faststore-deco-file",
    );
    expect(getTargetTheme("tanstack-deco")?.build(THEME)).toContain("--target tanstack-deco");
  });

  it("tells the Deco target to reconcile rather than drop the file in", () => {
    const out = getTargetTheme("tanstack-deco")?.build(THEME) ?? "";
    // Three parallel token sets is the failure mode worth warning about up front.
    expect(out).toContain("Reconcile");
  });

  it("keeps the aliases pointing at the same target object", () => {
    expect(TARGETS.faststore).toBe(TARGETS["faststore-v4"]);
    expect(TARGETS.tanstack).toBe(TARGETS["tanstack-deco"]);
  });

  it("returns null for an unknown target instead of throwing", () => {
    expect(getTargetTheme("nope")).toBeNull();
  });
});

describe("target playbooks", () => {
  it("name only target skills that exist", () => {
    // The decofile target's playbook sent agents to `skills/target-faststore-next/SKILL.md`, a name the skill had
    // lost: the reference was dropped and the porter worked without the target's rules.
    const named = listTargets().flatMap((t) =>
      [...(TARGETS[t.id]?.playbook ?? "").matchAll(/skills\/(target-[\w-]+)\/SKILL\.md/g)].map(
        (m) => ({
          target: t.id,
          skill: m[1] as string,
        }),
      ),
    );
    expect(named.map((n) => n.target)).toContain("faststore-deco-file");
    for (const n of named)
      expect(
        existsSync(join(agentKitRoot(), "skills", n.skill, "SKILL.md")),
        `${n.target}: ${n.skill}`,
      ).toBe(true);
  });
});

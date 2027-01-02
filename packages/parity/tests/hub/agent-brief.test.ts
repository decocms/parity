import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BriefFacts,
  WHEN_KEYS,
  briefFacts,
  fitBrief,
  parseWhen,
} from "../../src/hub/agent-brief.ts";
import { loadAgent } from "../../src/hub/dispatch.ts";
import { SOURCE_KINDS } from "../../src/migrate/sources/index.ts";
import { listTargets } from "../../src/migrate/targets/index.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const AGENTS = join(import.meta.dirname, "../../../../agents");
const FENCE = /<!-- (?:when ([^>]*?)|\/when|routes-scope:(?:begin|end)) -->/g;

describe("fitBrief", () => {
  const text = [
    "always",
    "<!-- when source=figma -->",
    "design only",
    "<!-- /when -->",
    "  <!-- when target=tanstack-deco,faststore-deco-file source=deco-fresh -->",
    "  deco pages",
    "  <!-- /when -->",
    "<!-- routes-scope:begin -->",
    "scoped",
    "<!-- routes-scope:end -->",
    "end",
  ].join("\n");

  it("keeps what applies and drops the fences", () => {
    const f: BriefFacts = { source: "figma", target: "tanstack-deco", routes: "scoped" };
    expect(fitBrief(text, f)).toBe(["always", "design only", "scoped", "end"].join("\n"));
    expect(
      fitBrief(text, { source: "deco-fresh", target: "faststore-deco-file", routes: "none" }),
    ).toBe(["always", "  deco pages", "end"].join("\n"));
  });

  it("drops nothing on a fact nobody recorded, a key it does not know or fences that do not pair", () => {
    // No migration.json: every part stays, as the plugin reads the file.
    expect(fitBrief(text, {})).toBe(
      text
        .split("\n")
        .filter((l) => !l.includes("<!--"))
        .join("\n"),
    );
    const odd = "a\n<!-- when colour=red -->\nb\n<!-- /when -->";
    expect(fitBrief(odd, { source: "vtex-io" })).toBe("a\nb");
    const open = "a\n<!-- when source=figma -->\nb";
    expect(fitBrief(open, { source: "vtex-io" })).toBe(open);
    const close = "a\n<!-- /when -->\nb";
    expect(fitBrief(close, { source: "vtex-io" })).toBe(close);
  });
});

describe("briefFacts", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp?.cleanup());
  it("reads the source, the canonical target and whether routes are scoped", () => {
    tmp = makeTmpDir();
    expect(briefFacts(tmp.path)).toEqual({});
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({ source: { kind: "vtex-io" }, target: { platform: "tanstack-deco" } }),
    );
    expect(briefFacts(tmp.path)).toEqual({
      source: "vtex-io",
      target: "tanstack-deco",
      routes: "none",
    });
    writeFileSync(join(tmp.path, "routes.json"), "{}");
    expect(briefFacts(tmp.path).routes).toBe("scoped");
  });
});

describe("the agent files' fences", () => {
  const files = readdirSync(AGENTS).filter((f) => f.endsWith(".md"));
  const fenced = files.filter((f) => readFileSync(join(AGENTS, f), "utf8").match(FENCE));

  it("pair, and name only keys and values that exist", () => {
    expect(files.length).toBeGreaterThan(15);
    // porter, fixer, qa and every other agent that carries the route scope.
    expect(fenced.length).toBeGreaterThanOrEqual(3);
    const values: Record<string, readonly string[]> = {
      source: SOURCE_KINDS,
      target: listTargets().map((t) => t.id),
      routes: ["scoped", "none"],
    };
    let seen = 0;
    for (const f of fenced) {
      const text = readFileSync(join(AGENTS, f), "utf8");
      let depth = 0;
      for (const m of text.matchAll(FENCE)) {
        if (m[0].includes("/when") || m[0].includes(":end")) depth--;
        else depth++;
        expect(depth, f).toBeGreaterThanOrEqual(0);
        if (!m[1]) continue;
        const pairs = parseWhen(m[1]);
        expect(pairs, `${f}: ${m[0]}`).not.toBeNull();
        for (const [k, vs] of pairs ?? []) {
          expect(WHEN_KEYS).toContain(k);
          for (const v of vs) expect(values[k], `${f}: ${m[0]}`).toContain(v);
          seen++;
        }
      }
      expect(depth, f).toBe(0);
    }
    expect(seen).toBeGreaterThanOrEqual(6);
  });

  // A made-up store: a VTEX IO site moved to TanStack deco, no Figma file, no route list.
  const store: BriefFacts = { source: "vtex-io", target: "tanstack-deco", routes: "none" };
  const fit = (agent: string, f: BriefFacts) => fitBrief(loadAgent(agent).prompt, f);

  it("a porter of a store with no design and no route list is not told their commands", () => {
    const porter = fit("porter", store);
    expect(porter).not.toContain("parity design inspect");
    expect(porter).not.toContain("parity deco port-page");
    expect(porter).not.toContain("parity routes show");
    expect(porter).not.toMatch(/<!-- (when |\/when|routes-scope)/);
    // What applies stays.
    expect(porter).toContain("## Deco v8 hard rules");
    expect(porter).toContain("With a `content_block` in the brief");
    for (const agent of ["fixer", "qa"])
      expect(fit(agent, store)).not.toContain("parity routes show");
  });

  it("each is told where it serves", () => {
    expect(fit("porter", { ...store, source: "figma" })).toContain("parity design inspect");
    expect(fit("porter", { ...store, source: "deco-fresh" })).toContain("parity deco port-page");
    expect(fit("qa", { ...store, routes: "scoped" })).toContain("parity routes show");
    const faststore = fit("fixer", { ...store, target: "faststore-v4" });
    expect(faststore).not.toContain("## Deco v8 hard rules");
    expect(fit("porter", { ...store, target: "faststore-v4" })).toContain(
      "the content step writes the Content Platform",
    );
  });
});

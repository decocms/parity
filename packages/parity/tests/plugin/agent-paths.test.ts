import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");

// A subagent starts in the target repo's cwd, not the plugin's, so a bare
// `skills/knowledge/INDEX.md` in an agent body resolves against the client's
// repo and the Read fails ("File does not exist" — measured with
// parity-specialist from a scratch target). Claude Code substitutes
// `${CLAUDE_PLUGIN_ROOT}` in agent bodies with the plugin's install path
// (docs: plugins/manifest-reference, "Where each variable resolves"), so every
// plugin path an agent is told to read carries that prefix.
//
// Same lookbehind as scripts/check-refs.ts, minus the prefix branch: a match
// here is a plugin path with nothing in front of it.
const BARE = /(?<![\w./{}$-])(?:skills|agents)\/[A-Za-z0-9._/-]+\.md/g;
const PREFIXED = /\$\{CLAUDE_PLUGIN_ROOT\}\/(?:skills|agents)\//g;

describe("agent bodies reach plugin files through ${CLAUDE_PLUGIN_ROOT}", () => {
  const agentFiles = readdirSync(resolve(root, "agents")).filter((f) => f.endsWith(".md"));
  const bodies = agentFiles.map((f) => ({
    f,
    text: readFileSync(resolve(root, "agents", f), "utf8"),
  }));

  it("has no bare skills/ or agents/ path", () => {
    // Floors first: an empty agents/ dir, or a pattern that stopped matching
    // the prefixed form, would make "no bare paths" trivially true.
    expect(agentFiles.length).toBeGreaterThanOrEqual(15);
    const prefixed = bodies.reduce((n, { text }) => n + (text.match(PREFIXED)?.length ?? 0), 0);
    expect(prefixed, "prefixed plugin paths across agents/").toBeGreaterThanOrEqual(30);

    const offences = bodies.flatMap(({ f, text }) =>
      (text.match(BARE) ?? []).map((m) => `${f}: ${m}`),
    );
    expect(offences).toEqual([]);
  });

  it("the pattern catches a bare path and lets the prefixed one through", () => {
    // Fixture in view, so the guard above is known to be able to fire.
    expect("read `skills/knowledge/INDEX.md` first".match(BARE)).toEqual([
      "skills/knowledge/INDEX.md",
    ]);
    expect("read `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/INDEX.md`".match(BARE)).toBeNull();
    // Upstream citation in vendorized headers is not a plugin path.
    expect("from `.agents/skills/x/SKILL.md`".match(BARE)).toBeNull();
  });
});

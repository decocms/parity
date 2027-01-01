import { describe, expect, it } from "vitest";
import { BY_KIND, GROUPS, apart } from "../../../cockpit/src/lib/app-groups.ts";
import type { AppRow } from "../../../cockpit/src/lib/hub.ts";
import { S } from "../../../cockpit/src/lib/strings.ts";

const row = (
  id: string,
  kind: AppRow["kind"],
  decision: AppRow["decision"],
  by: AppRow["by"],
): AppRow => ({
  id,
  vendor: "acme",
  name: id,
  kind,
  sections: [],
  pages: [],
  evidence: [],
  decision,
  by,
  why: "",
  excludes: [],
});

// The overview once listed 57 apps, nearly all "app da VTEX → refazer, sugestão do hub", and pushed the rest of the
// screen 3,000 px down. Those fold into one line per group; what a person must see stays out of the fold.
describe("the store's apps, grouped", () => {
  const apps = [
    row("acme.footer@1.x", "own", "port", "suggested"),
    row("vtex.menu@2.x", "native", "port", "suggested"),
    row("vtex.login@2.x", "native", "reuse", "suggested"), // not its kind's default
    row("tags.example", "third-party", "reuse", "suggested"),
    row("chat.example", "third-party", null, null), // needs a person
    row("vtex.search@2.x", "native", "port", "owner"), // a person decided, even the default
    row("acme.blog@0.x", "own", "leave-out", "delegated"),
  ];

  it("keeps in sight what is undecided, decided by a person, or off its kind's default; folds the rest", () => {
    const shown = apps.filter(apart).map((a) => a.id);
    expect(shown.length).toBe(4);
    expect(shown).toEqual(["vtex.login@2.x", "chat.example", "vtex.search@2.x", "acme.blog@0.x"]);
    expect(apps.filter((a) => !apart(a)).map((a) => a.id)).toEqual([
      "acme.footer@1.x",
      "vtex.menu@2.x",
      "tags.example",
    ]);
  });

  it("says each group in one line: how many, the hub's suggestion, and how many are apart", () => {
    const A = S.mig.apps;
    expect(GROUPS.length).toBe(3);
    const lines = GROUPS.map((k) => {
      const rows = apps.filter((a) => a.kind === k);
      return A.group(rows.length, k, A.decision[BY_KIND[k]] as string, rows.filter(apart).length);
    });
    expect(lines).toEqual([
      "2 apps da própria loja: o hub sugere refazer · 1 fora disso, na lista abaixo",
      "3 apps da VTEX: o hub sugere refazer · 2 fora disso, na lista abaixo",
      "2 apps de terceiros: o hub sugere reaproveitar · 1 fora disso, na lista abaixo",
    ]);
    expect(A.group(1, "third-party", "reaproveitar", 0)).toBe(
      "1 app de terceiro: o hub sugere reaproveitar",
    );
    // "the others" only when some are shown above the fold.
    expect(A.rest(57, false)).toBe("Ver os 57 apps com a sugestão do hub");
    expect(A.rest(3, true)).toBe("Ver os outros 3 apps com a sugestão do hub");
  });
});

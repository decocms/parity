import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANY_SITE_E2E_CHECKS,
  STORE_FLOWS,
  STORE_ONLY_CHECKS,
  splitStoreFindings,
  storeFindingReason,
} from "../../src/board/store-findings.ts";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { MODULES } from "../../src/checks/modules.ts";
import { plpPagination } from "../../src/checks/plp-pagination.ts";
import { STORE_PROBES } from "../../src/engine/flows/adversarial.ts";
import { turnedOn } from "../../src/scope/capabilities.ts";
import type { Issue, SiteKindRecord } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const FIXTURE = join(__dirname, "../fixtures/qa/content-portal.sweep.report.json");
const report = (): { allIssues: Issue[] } => JSON.parse(readFileSync(FIXTURE, "utf8"));

const CONTENT: SiteKindRecord = {
  kind: "content",
  source: "qa.json",
  evidence: "qa.json site: stated by the owner (--site)",
};
const COMMERCE: SiteKindRecord = {
  kind: "commerce",
  source: "detected",
  evidence: "commerce signal",
};

/** The fixture's store findings, by id: what a content portal must never get as a card. */
const STORE_IDS = [
  "pj:desktop:add-to-cart:failed",
  "cart-interactions:desktop:open-minicart:failed-cand",
  "login:desktop:submit-valid-failed",
  "plp-sorting:desktop:no-control",
  "plp-pagination:interactive:cand-broken",
  "checkout-panels:not-read:desktop",
  "sweep:adversarial:pdp-nonexistent:/p/produto-inexistente-parity",
  "sweep:adversarial:checkout-direct:/checkout",
  "sweep:account-area:orders:/account/orders",
  "sweep:menu:/especialidades:empty",
  "sweep:overlay:minicart",
];

describe("which checks are store-only: derived, with a floor", () => {
  it("every e2e-module check is store-only unless named as any-site, and the list is not empty", () => {
    // Floor first: an empty derivation would filter nothing and pass every assertion below.
    expect(MODULES.e2e.checks.length).toBeGreaterThanOrEqual(15);
    expect(STORE_ONLY_CHECKS.size).toBeGreaterThanOrEqual(10);
    for (const c of MODULES.e2e.checks)
      expect(STORE_ONLY_CHECKS.has(c), c).toBe(!ANY_SITE_E2E_CHECKS.has(c));
  });

  it("each any-site exception names a real e2e check (a rename must not leave a stale exception)", () => {
    expect(ANY_SITE_E2E_CHECKS.size).toBeGreaterThan(0);
    for (const c of ANY_SITE_E2E_CHECKS) expect(MODULES.e2e.checks, c).toContain(c);
  });

  it("every store-only check is a registered check", () => {
    for (const c of STORE_ONLY_CHECKS) expect(ALL_CHECKS_BY_NAME, c).toHaveProperty(c);
  });

  it("plp-pagination, the one store check outside e2e, really skips itself on a content site", async () => {
    const r = await plpPagination(makeContext({ rc: { profile: "content" } }));
    expect(r.status).toBe("skipped");
    expect(STORE_ONLY_CHECKS.has("plp-pagination")).toBe(true);
  });
});

describe("storeFindingReason: sweep probes are judged one by one", () => {
  it("store probes and store flows are store findings; any-site probes are not", () => {
    expect(STORE_PROBES.size).toBeGreaterThan(0);
    for (const p of STORE_PROBES)
      expect(
        storeFindingReason({ id: `sweep:adversarial:${p}:/x`, check: "sweep-flows" }),
        p,
      ).not.toBeNull();
    for (const f of ["account-area", "checkout"]) {
      expect(STORE_FLOWS.has(f as never)).toBe(true);
      expect(
        storeFindingReason({ id: `sweep:${f}:step:/x`, check: "sweep-flows" }),
        f,
      ).not.toBeNull();
    }
    for (const p of ["path-null-byte", "newsletter-invalid-email", "search-xss"])
      expect(
        storeFindingReason({ id: `sweep:adversarial:${p}:/`, check: "sweep-flows" }),
        p,
      ).toBeNull();
  });

  it("menu and overlay probes: only their store halves", () => {
    expect(storeFindingReason({ id: "sweep:menu:/c:empty", check: "menu-links" })).not.toBeNull();
    expect(storeFindingReason({ id: "sweep:menu:/c:broken", check: "menu-links" })).toBeNull();
    expect(
      storeFindingReason({ id: "sweep:overlay:minicart", check: "overlay-layout-shift" }),
    ).not.toBeNull();
    expect(
      storeFindingReason({ id: "sweep:overlay:menu", check: "overlay-layout-shift" }),
    ).toBeNull();
  });
});

describe("splitStoreFindings on a content portal's sweep report", () => {
  it("a content site keeps no store finding, and every dropped one is listed with its reason", () => {
    const issues = report().allIssues;
    expect(issues.length).toBeGreaterThanOrEqual(STORE_IDS.length + 5); // floor: the fixture has both kinds
    const { keep, skipped } = splitStoreFindings(issues, CONTENT);
    expect(skipped.map((s) => s.id).sort()).toEqual([...STORE_IDS].sort());
    for (const s of skipped) {
      expect(s.reason).toMatch(/site kind is content \(qa\.json: /);
      expect(s.reason).toMatch(/--profile commerce/);
    }
    expect(keep.filter((i) => storeFindingReason(i))).toEqual([]);
    // What a portal really has wrong still goes to the board.
    expect(keep.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        "sweep:menu:/contato:broken",
        "sweep:adversarial:path-null-byte:/%00",
        "sweep:a11y:color-contrast",
        // Search holds on a portal: a broken search box is a real card there.
        "search-results:desktop:empty",
      ]),
    );
    expect(keep.length + skipped.length).toBe(issues.length);
  });

  it("false-positive guard: a content kind that is only a READING drops nothing and says why", () => {
    const issues = report().allIssues;
    for (const source of ["detected", "golden", "default"] as const) {
      const { keep, skipped, note } = splitStoreFindings(issues, {
        kind: "content",
        source,
        evidence: "x",
      });
      // A headless store misread as content keeps its broken add-to-cart card.
      expect(skipped, source).toEqual([]);
      expect(keep).toHaveLength(issues.length);
      expect(note, source).toMatch(
        new RegExp(`${STORE_IDS.length} store finding\\(s\\) filed anyway`),
      );
    }
  });

  it("a finding of a check or flow capabilities.json turned on is filed on a content site", () => {
    const issues = [
      { id: "purchase-journey-flow:x", check: "purchase-journey-flow" },
      { id: "sweep:checkout:pay", check: "sweep-flows" },
      { id: "login-flow:x", check: "login-flow" },
    ] as Issue[];
    expect(splitStoreFindings(issues, CONTENT).skipped).toHaveLength(3);
    const on = { checks: new Set(["purchase-journey-flow"]), flows: new Set(["checkout"]) };
    const { keep, skipped } = splitStoreFindings(issues, CONTENT, "--profile", on);
    expect(keep.map((i) => i.id)).toEqual(["purchase-journey-flow:x", "sweep:checkout:pay"]);
    expect(skipped.map((s) => s.id)).toEqual(["login-flow:x"]);
  });

  it("turning browser-sweep on brings no store finding back", () => {
    const issues = report().allIssues;
    const split = (enabled?: Record<string, boolean>) => {
      const dir = makeTmpDir().path;
      if (enabled) writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ enabled }));
      const { keep, skipped } = splitStoreFindings(issues, CONTENT, "--profile", turnedOn(dir));
      return [keep.length, skipped.length];
    };
    expect(split()).toEqual([8, 11]);
    expect(split({ "browser-sweep": true })).toEqual([8, 11]);
    // The guard on the guard: a store capability still does.
    expect(split({ "purchase-journey": true })[0]).toBeGreaterThan(8);
  });

  it("search checks are any-site, whatever the kind", () => {
    for (const c of [
      "search-presence",
      "search-autocomplete",
      "search-results",
      "search-no-results",
    ])
      expect(STORE_ONLY_CHECKS.has(c), c).toBe(false);
  });

  it("false-positive guard: a store keeps every store finding, and so does an unknown kind", () => {
    const issues = report().allIssues;
    for (const site of [COMMERCE, null]) {
      const { keep, skipped } = splitStoreFindings(issues, site);
      expect(skipped).toEqual([]);
      expect(keep).toHaveLength(issues.length);
      for (const id of STORE_IDS) expect(keep.map((i) => i.id)).toContain(id);
    }
  });
});

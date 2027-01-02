import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openingShot, openingsView } from "../../src/hub/openings-view.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir();
afterEach(() => tmp.cleanup());

const put = (rel: string, v: unknown) => {
  const f = join(tmp.path, rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v));
};

describe("openingsView", () => {
  it("an old recording is 'not recorded', never zero openings", () => {
    put("golden/context.json", { recordedAt: "t" });
    const v = openingsView(tmp.path);
    expect(v).toMatchObject({ recorded: false, hasRecording: true, openings: [] });
  });

  it("counts openings, recorded, ported and compared, and joins each to its row and comparison", () => {
    put("golden/context.json", { recordedAt: "t" });
    put("golden/open-states/menu-abrir-menu.mobile.png", "png");
    put("golden/open-states.json", {
      version: 1,
      recordedAt: "t",
      truncated: false,
      states: [
        {
          id: "menu-abrir-menu",
          kind: "menu",
          label: "Abrir menu",
          pages: ["/"],
          global: true,
          views: {
            mobile: {
              status: "open",
              shot: "open-states/menu-abrir-menu.mobile.png",
              links: [
                { href: "/a", text: "A", level: 1 },
                { href: "/a/1", text: "A1", level: 2 },
              ],
              levels: [{ label: "Mais", links: [] }],
              facts: {
                escapeCloses: true,
                outsideCloses: null,
                focusInside: false,
                focusOpens: null,
              },
            },
          },
        },
        {
          id: "modal-x",
          kind: "modal",
          label: "x",
          pages: ["/"],
          global: false,
          views: { desktop: { status: "did-not-open", why: "nothing" } },
        },
      ],
    });
    put("migration-plan.json", {
      url: "https://acme.example.com/",
      pages: [],
      components: [
        {
          name: "side-drawer",
          status: "done",
          opens: [{ id: "menu-abrir-menu", as: "panel" }],
          closedEmpty: true,
        },
        { name: "promo-shell", status: "pending", closedEmpty: true },
      ],
    });
    put("open-states-compare.json", {
      results: [
        {
          id: "menu-abrir-menu",
          viewport: "mobile",
          verdict: "differs",
          links: { missing: ["a → /a"] },
        },
      ],
    });
    const v = openingsView(tmp.path);
    expect(v.openings).toHaveLength(2);
    expect(v.counts).toEqual({
      exist: 2,
      recorded: 1,
      ported: 1,
      compared: 1,
      same: 0,
      differs: 1,
      inconclusive: 0,
    });
    expect(v.openings[0]?.row).toEqual({
      name: "side-drawer",
      as: "panel",
      status: "done",
      closedEmpty: true,
    });
    expect(v.openings[0]?.viewports[0]).toMatchObject({
      links: 1,
      levels: 1,
      secondLevelLinks: 1,
      shot: true,
      candShot: false,
    });
    expect(v.emptyRows).toEqual(["promo-shell"]);
    expect(openingShot(tmp.path, "menu-abrir-menu", "mobile", "prod")?.toString()).toBe("png");
    // Nothing outside the two folders is reachable.
    expect(openingShot(tmp.path, "../migration-plan", "mobile", "prod")).toBeNull();
    expect(openingShot(tmp.path, "menu-abrir-menu", "../x", "prod")).toBeNull();
  });
});

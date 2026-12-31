import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  HeatmapReport,
  HeatmapSide,
  HeatmapViewportResult,
} from "../../src/commands/heatmap.ts";
import {
  QA_COMMENT_MARKER,
  buildQaComment,
  imagePathsToUpload,
  uploadAttachment,
} from "../../src/report/qa-comment.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function side(over: Partial<HeatmapSide> = {}): HeatmapSide {
  return {
    selector: null,
    matches: null,
    rect: null,
    screenshot: null,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "loaded",
    ...over,
  };
}

function viewport(over: Partial<HeatmapViewportResult>): HeatmapViewportResult {
  return {
    label: "desktop",
    width: null,
    height: null,
    verdict: "identical",
    prod: side(),
    cand: side(),
    size: { prod: [10, 10], cand: [10, 10], matched: true },
    diffPixels: 0,
    pctDiff: 0,
    noiseFloorPixels: 0,
    maskedCoverage: 0,
    boundingBox: null,
    hotspots: [],
    findings: [],
    heatmapPath: null,
    ...over,
  };
}

function report(over: Partial<HeatmapReport> = {}): HeatmapReport {
  return {
    verdict: "differs",
    reason: "1/2 viewports diferem",
    mode: "section",
    prodUrl: "https://prod.example.com",
    candUrl: "https://cand.example.com",
    viewports: [
      viewport({ label: "mobile" }),
      viewport({
        label: "1920x1080",
        verdict: "differs",
        diffPixels: 1234,
        heatmapPath: "/tmp/run/1920x1080-diff.png",
        hotspots: [{ x: 24, y: 18, width: 96, height: 32, pixelCount: 900 }],
      }),
    ],
    ...over,
  };
}

describe("buildQaComment", () => {
  it("is written in English — it is an output artifact, not chat", () => {
    const body = buildQaComment(report(), new Map());
    expect(body).toContain("Parity QA");
    expect(body).toContain("differing pixels");
    expect(body).toContain("To approve, every viewport must reach 0 differing pixels");
  });

  it("does not call a viewport clean when it was judged against the base and never held to prod", () => {
    const reason = "cand and base are the same picture, and neither could be compared with prod";
    const body = (r: string) =>
      buildQaComment(
        report({ verdict: "identical", reason: undefined, viewports: [viewport({ reason: r })] }),
        new Map(),
      );
    expect(body(reason)).toContain(reason);
    expect(body(reason)).toContain("not a match with prod");
    expect(body(reason)).not.toContain("— clean");
    // A real match stays clean, with or without a base to compare with.
    expect(body("cand matches prod")).toContain("### desktop — clean");
    expect(body("cand matches prod")).not.toContain("judged against the base");
  });

  it("carries the marker so the next round edits instead of stacking", () => {
    expect(buildQaComment(report(), new Map())).toContain(QA_COMMENT_MARKER);
  });

  it("embeds the uploaded image when there is one", () => {
    const uploads = new Map([
      ["/tmp/run/1920x1080-diff.png", "https://github.com/user-attachments/assets/abc-123"],
    ]);
    const body = buildQaComment(report(), uploads);
    expect(body).toContain("![diff](https://github.com/user-attachments/assets/abc-123)");
  });

  it("degrades to the local path rather than emitting a broken image", () => {
    const body = buildQaComment(report(), new Map());
    expect(body).not.toContain("![diff]");
    expect(body).toContain("/tmp/run/1920x1080-diff.png");
  });

  it("states the numbers and hotspots whether or not the upload worked", () => {
    for (const uploads of [new Map(), new Map([["/tmp/run/1920x1080-diff.png", "https://x/y"]])]) {
      const body = buildQaComment(report(), uploads);
      expect(body).toContain("1,234 differing pixels");
      expect(body).toContain("Hotspot at 24,18 — 96×32");
    }
  });

  it("names a different image provider as the reason zero is unreachable", () => {
    const r = report({
      viewports: [
        viewport({
          label: "desktop",
          verdict: "differs",
          diffPixels: 50,
          prod: side({ imageHosts: ["images.prod.io"] }),
          cand: side({ imageHosts: ["cdn.cand.dev"] }),
        }),
      ],
    });
    const body = buildQaComment(r, new Map());
    expect(body).toContain("images.prod.io");
    expect(body).toContain("cdn.cand.dev");
    expect(body).toMatch(/same image provider/);
  });

  it("says an inconclusive viewport is not a pass", () => {
    const r = report({
      verdict: "inconclusive",
      viewports: [viewport({ verdict: "inconclusive", reason: "fonts still loading" })],
    });
    const body = buildQaComment(r, new Map());
    expect(body).toContain("not compared");
    expect(body).toContain("An `inconclusive` viewport is not a pass");
  });

  it("an approved report carries no demand to fix anything", () => {
    const r = report({ verdict: "identical", reason: undefined, viewports: [viewport({})] });
    const body = buildQaComment(r, new Map());
    expect(body).toContain("✓ approved");
    expect(body).not.toContain("To approve");
  });
});

describe("imagePathsToUpload", () => {
  it("uploads only the diffs of the viewports that failed", () => {
    expect(imagePathsToUpload(report())).toEqual(["/tmp/run/1920x1080-diff.png"]);
  });

  it("uploads nothing for a clean report", () => {
    expect(imagePathsToUpload(report({ verdict: "identical", viewports: [viewport({})] }))).toEqual(
      [],
    );
  });
});

describe("uploadAttachment", () => {
  let dir: { path: string; cleanup: () => void };
  let png: string;
  let restore: (() => void) | null = null;

  let prevToken: string | undefined;

  beforeEach(() => {
    dir = makeTmpDir();
    png = join(dir.path, "diff.png");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // Pin the token so these assert the upload contract, not whether the
    // machine running them happens to have an authenticated `gh`.
    prevToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "test-token";
  });
  afterEach(() => {
    restore?.();
    restore = null;
    if (prevToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevToken;
    dir.cleanup();
  });

  const UPLOAD = "https://uploads.github.com/user-attachments/assets";
  const ASSET = "https://github.com/user-attachments/assets/abc-123";

  it("returns the URL when the upload succeeds AND the URL resolves", async () => {
    const m = mockFetch((url) =>
      url.startsWith(UPLOAD)
        ? { status: 200, body: JSON.stringify({ href: ASSET }) }
        : url === ASSET
          ? { status: 200, body: "" }
          : undefined,
    );
    restore = m.restore;
    await expect(uploadAttachment(png, 42)).resolves.toBe(ASSET);
  });

  it("returns null when the upload succeeds but the URL 404s", async () => {
    // GitHub did exactly this on 2026-09-23: accepted the upload, handed back a
    // URL that was not readable yet. Trusting the 200 would post a wall of
    // broken image icons from a step that reported success.
    const m = mockFetch((url) =>
      url.startsWith(UPLOAD)
        ? { status: 200, body: JSON.stringify({ href: ASSET }) }
        : url === ASSET
          ? { status: 404, body: "" }
          : undefined,
    );
    restore = m.restore;
    await expect(uploadAttachment(png, 42)).resolves.toBeNull();
  });

  it("returns null when the upload itself is rejected", async () => {
    const m = mockFetch(() => ({ status: 401, body: "" }));
    restore = m.restore;
    await expect(uploadAttachment(png, 42)).resolves.toBeNull();
  });

  it("verifies the URL with credentials, not anonymously", async () => {
    // A private repo's attachment is served against the caller. Verifying it
    // without the token checks whether an anonymous stranger can see the image,
    // which is not the question and answers 404 every time.
    let authOnHead: string | null = null;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(UPLOAD)) {
        return new Response(JSON.stringify({ href: ASSET }), { status: 200 });
      }
      authOnHead = new Headers(init?.headers).get("authorization");
      return new Response("", { status: 200 });
    }) as typeof globalThis.fetch;
    restore = () => {
      globalThis.fetch = orig;
    };
    await uploadAttachment(png, 42);
    expect(authOnHead).toBe("Bearer test-token");
  });

  it("does not follow a redirect into calling a login page a success", async () => {
    // `redirect: "manual"` surfaces the 302 as a non-ok response instead of
    // chasing it to a 200 on a sign-in form.
    const m = mockFetch((url) =>
      url.startsWith(UPLOAD)
        ? { status: 200, body: JSON.stringify({ href: ASSET }) }
        : { status: 302, body: "", headers: { location: "https://github.com/login" } },
    );
    restore = m.restore;
    await expect(uploadAttachment(png, 42)).resolves.toBeNull();
  });

  it("returns null when the network throws, instead of propagating", async () => {
    // A throw here would abort the comment, and with it the reasons the fixer
    // needs. Reporting degrades; it never takes the verdict down with it.
    const m = mockFetch(() => ({ error: "ENETUNREACH" }));
    restore = m.restore;
    await expect(uploadAttachment(png, 42)).resolves.toBeNull();
  });
});

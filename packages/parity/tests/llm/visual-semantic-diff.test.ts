import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(() => ({
    messages: { create: mockCreate },
  })),
}));

import { visualSemanticDiff } from "../../src/llm/visual-semantic-diff.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function tinyPng(path: string): void {
  const png = new PNG({ width: 10, height: 10 });
  for (let i = 0; i < png.data.length; i++) png.data[i] = 100;
  writeFileSync(path, PNG.sync.write(png));
}

describe("visualSemanticDiff", () => {
  let dir: { path: string; cleanup: () => void };

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    mockCreate.mockReset();
    dir = makeTmpDir();
  });
  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    dir.cleanup();
  });

  it("returns an error outcome (not null) when PNGs cannot be loaded", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const out = await visualSemanticDiff({
      prodPath: join(dir.path, "missing-1.png"),
      candPath: join(dir.path, "missing-2.png"),
    });
    expect(out).not.toBeNull();
    expect("error" in out).toBe(true);
    if ("error" in out) expect(out.error).toMatch(/failed to load/);
    spy.mockRestore();
  });

  it("returns parsed differences on LLM success", async () => {
    const prodPath = join(dir.path, "p.png");
    const candPath = join(dir.path, "c.png");
    tinyPng(prodPath);
    tinyPng(candPath);
    mockCreate.mockResolvedValue({
      content: [
        {
          type: "tool_use",
          name: "report_visual_differences",
          input: {
            differences: [
              {
                type: "missing-component",
                region: "hero",
                severity: "critical",
                description: "hero missing in cand",
              },
            ],
          },
        },
      ],
    });
    const out = await visualSemanticDiff({ prodPath, candPath });
    expect("differences" in out).toBe(true);
    if (!("differences" in out)) throw new Error("expected differences outcome");
    expect(out.differences).toHaveLength(1);
    expect(out.differences[0]).toMatchObject({
      type: "missing-component",
      region: "hero",
      severity: "critical",
    });
  });

  it("filters out malformed differences (missing fields)", async () => {
    const prodPath = join(dir.path, "p.png");
    const candPath = join(dir.path, "c.png");
    tinyPng(prodPath);
    tinyPng(candPath);
    mockCreate.mockResolvedValue({
      content: [
        {
          type: "tool_use",
          name: "report_visual_differences",
          input: {
            differences: [
              { type: "cosmetic", region: "footer", severity: "low", description: "ok" },
              { type: "cosmetic", region: "footer" /* no severity */ },
              { region: "footer", severity: "low", description: "no type" },
            ],
          },
        },
      ],
    });
    const out = await visualSemanticDiff({ prodPath, candPath });
    if (!("differences" in out)) throw new Error("expected differences outcome");
    expect(out.differences).toHaveLength(1);
    expect(out.differences[0]?.description).toBe("ok");
  });

  it("returns an error outcome (not null) when the LLM call returns null", async () => {
    const prodPath = join(dir.path, "p.png");
    const candPath = join(dir.path, "c.png");
    tinyPng(prodPath);
    tinyPng(candPath);
    mockCreate.mockResolvedValue({ content: [{ type: "text", text: "no tool" }] });
    const out = await visualSemanticDiff({ prodPath, candPath });
    expect("error" in out).toBe(true);
  });

  it("injects sectionsOnlyInProd into the user prompt for LLM context", async () => {
    const prodPath = join(dir.path, "p.png");
    const candPath = join(dir.path, "c.png");
    tinyPng(prodPath);
    tinyPng(candPath);
    mockCreate.mockResolvedValue({
      content: [
        {
          type: "tool_use",
          name: "report_visual_differences",
          input: { differences: [] },
        },
      ],
    });
    await visualSemanticDiff({
      prodPath,
      candPath,
      sectionsOnlyInProd: ["HeroBanner", "ProductShelf"],
      prodSections: ["HeroBanner", "ProductShelf", "Footer"],
      candSections: ["Footer"],
    });
    const userText = mockCreate.mock.calls[0]?.[0]?.messages?.[0]?.content?.[0]?.text;
    expect(userText).toMatch(/HeroBanner/);
    expect(userText).toMatch(/ProductShelf/);
    expect(userText).toMatch(/AUSENTES em cand/);
  });

  it("includes both images as image content blocks", async () => {
    const prodPath = join(dir.path, "p.png");
    const candPath = join(dir.path, "c.png");
    tinyPng(prodPath);
    tinyPng(candPath);
    mockCreate.mockResolvedValue({
      content: [
        {
          type: "tool_use",
          name: "report_visual_differences",
          input: { differences: [] },
        },
      ],
    });
    await visualSemanticDiff({ prodPath, candPath });
    const content = mockCreate.mock.calls[0]?.[0]?.messages?.[0]?.content;
    const imgs = content.filter((c: { type: string }) => c.type === "image");
    expect(imgs).toHaveLength(2);
  });

  it("downscales a wide screenshot so the encoded payload stays under the size budget (#410)", async () => {
    // High-entropy pixels so PNG's zlib deflate can't shrink this away —
    // a stand-in for a real screenshot, which is what actually triggers the
    // provider's 30MB HTTP 413 in the wild. Without the width downscale this
    // image is sent at full resolution and blows way past any reasonable
    // per-image budget.
    const w = 1600;
    const h = 1600;
    const png = new PNG({ width: w, height: h });
    for (let i = 0; i < png.data.length; i++) png.data[i] = Math.floor(Math.random() * 256);
    const prodPath = join(dir.path, "big.png");
    writeFileSync(prodPath, PNG.sync.write(png));
    const candPath = join(dir.path, "small.png");
    tinyPng(candPath);
    mockCreate.mockResolvedValue({
      content: [
        { type: "tool_use", name: "report_visual_differences", input: { differences: [] } },
      ],
    });
    await visualSemanticDiff({ prodPath, candPath });
    const content = mockCreate.mock.calls[0]?.[0]?.messages?.[0]?.content;
    const prodImage = content.find((c: { type: string }) => c.type === "image");
    const base64Len: number = prodImage.source.data.length;
    // 4MB raw-PNG-per-image budget inflates to ~5.5MB in base64; give the
    // integer-factor downscale loop headroom without being tautological.
    expect(base64Len).toBeLessThan(8 * 1024 * 1024);
  });

  it("applies the SAME downscale factor to prod and cand even when only one side exceeds the budget (#422 review of #410)", async () => {
    // Same original dimensions on both sides (as real prod/cand screenshots of the same
    // page/viewport would be) but very different compressibility: prod is high-entropy
    // (incompressible, lands over budget), cand is a flat solid color (compresses to almost
    // nothing on its own). A per-image budget check — the bug this test pins — would leave
    // cand untouched at full resolution while prod gets decimated, so the model would be
    // asked to compare two different resolutions and "find" a difference that isn't there.
    const size = 1600;
    const prodPng = new PNG({ width: size, height: size });
    for (let i = 0; i < prodPng.data.length; i++) prodPng.data[i] = Math.floor(Math.random() * 256);
    const prodPath = join(dir.path, "prod-big.png");
    writeFileSync(prodPath, PNG.sync.write(prodPng));

    const candPng = new PNG({ width: size, height: size });
    for (let i = 0; i < candPng.data.length; i += 4) {
      candPng.data[i] = 10;
      candPng.data[i + 1] = 20;
      candPng.data[i + 2] = 30;
      candPng.data[i + 3] = 255;
    }
    const candPath = join(dir.path, "cand-solid.png");
    writeFileSync(candPath, PNG.sync.write(candPng));

    mockCreate.mockResolvedValue({
      content: [
        { type: "tool_use", name: "report_visual_differences", input: { differences: [] } },
      ],
    });
    await visualSemanticDiff({ prodPath, candPath });
    const content = mockCreate.mock.calls[0]?.[0]?.messages?.[0]?.content;
    const imgs = content.filter((c: { type: string }) => c.type === "image");
    const prodDecoded = PNG.sync.read(Buffer.from(imgs[0].source.data, "base64"));
    const candDecoded = PNG.sync.read(Buffer.from(imgs[1].source.data, "base64"));

    // Same factor applied to both, so both must come out at the same dimensions...
    expect(candDecoded.width).toBe(prodDecoded.width);
    expect(candDecoded.height).toBe(prodDecoded.height);
    // ...which only happens if cand — cheap to encode on its own — got scaled down anyway
    // to match prod's shared factor, instead of being exempted for already fitting the budget.
    expect(candDecoded.width).toBeLessThan(size);
    // Aspect ratio preserved: both dimensions scaled by the same factor, not width-only.
    expect(prodDecoded.width).toBe(prodDecoded.height);
    expect(candDecoded.width).toBe(candDecoded.height);
  });
});

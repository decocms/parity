import { describe, expect, it, vi } from "vitest";
import {
  CAROUSEL_STABILIZER_INIT_SCRIPT,
  stabilizeCarousels,
} from "../../src/engine/carousel-stabilizer.ts";

// We can't run the real init script outside a browser, but we CAN evaluate
// it inside Node's vm by mocking the window/document just enough to confirm
// it sets up the global without crashing. The actual carousel API hits are
// covered by the integration smoke against store-a in the PR description.

function makeMockPage(evalResult: unknown): {
  evaluate: ReturnType<typeof vi.fn>;
  waitForTimeout: ReturnType<typeof vi.fn>;
} {
  return {
    evaluate: vi.fn().mockResolvedValue(evalResult),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  };
}

describe("stabilizeCarousels", () => {
  it("returns all-zero when the in-page hook is missing (script not injected yet)", async () => {
    const page = makeMockPage(null);
    const r = await stabilizeCarousels(page as never);
    expect(r).toEqual({
      swiper: 0,
      splide: 0,
      slick: 0,
      keenSlider: 0,
      generic: 0,
      animations: 0,
      media: 0,
      total: 0,
    });
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("sums per-library counts and waits 150ms for repaint when total > 0", async () => {
    const page = makeMockPage({ swiper: 2, splide: 1, slick: 0, keenSlider: 0, generic: 3 });
    const r = await stabilizeCarousels(page as never);
    expect(r).toEqual({
      swiper: 2,
      splide: 1,
      slick: 0,
      keenSlider: 0,
      generic: 3,
      animations: 0,
      media: 0,
      total: 6,
    });
    expect(page.waitForTimeout).toHaveBeenCalledWith(150);
  });

  it("skips the repaint wait when total is 0", async () => {
    const page = makeMockPage({ swiper: 0, splide: 0, slick: 0, keenSlider: 0, generic: 0 });
    const r = await stabilizeCarousels(page as never);
    expect(r.total).toBe(0);
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("swallows evaluate errors and returns the empty result (never blocks screenshot)", async () => {
    const page = {
      evaluate: vi.fn().mockRejectedValue(new Error("page closed")),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    };
    const r = await stabilizeCarousels(page as never);
    expect(r.total).toBe(0);
  });

  it("tolerates partial counts (missing keys treated as zero)", async () => {
    const page = makeMockPage({ swiper: 1 });
    const r = await stabilizeCarousels(page as never);
    expect(r).toEqual({
      swiper: 1,
      splide: 0,
      slick: 0,
      keenSlider: 0,
      generic: 0,
      animations: 0,
      media: 0,
      total: 1,
    });
  });
});

describe("CAROUSEL_STABILIZER_INIT_SCRIPT", () => {
  it("declares the install guard and global hook", () => {
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/window\.__parityCarouselInstalled/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/window\.__parityStabilizeCarousels/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/window\.__parityCarouselStop/);
  });

  it("targets the four supported carousel libraries by selector", () => {
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/\.swiper/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/\.splide/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/\.slick/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/\.keen-slider/);
  });

  it("has a generic [data-section] fallback that scrolls horizontal scrollers to 0", () => {
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/data-section/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/carousel\|slider\|banner\|hero/);
    expect(CAROUSEL_STABILIZER_INIT_SCRIPT).toMatch(/scrollLeft\s*=\s*0/);
  });

  it("evaluates as syntactically valid JS in an isolated context", () => {
    // Provide minimal browser globals so the IIFE doesn't throw on parse.
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = {
      querySelectorAll: () => [] as unknown[],
    };
    const fn = new Function("window", "document", "jQuery", CAROUSEL_STABILIZER_INIT_SCRIPT);
    expect(() => fn(fakeWindow, fakeDocument, undefined)).not.toThrow();
    // After running, the global hook should be defined.
    expect(typeof fakeWindow.__parityStabilizeCarousels).toBe("function");
    expect(fakeWindow.__parityCarouselInstalled).toBe(true);
  });

  it("the in-page hook is idempotent (second eval is a no-op)", () => {
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = { querySelectorAll: () => [] as unknown[] };
    const fn = new Function("window", "document", "jQuery", CAROUSEL_STABILIZER_INIT_SCRIPT);
    fn(fakeWindow, fakeDocument, undefined);
    const firstHook = fakeWindow.__parityStabilizeCarousels;
    fn(fakeWindow, fakeDocument, undefined);
    // Second eval bails on the install guard — the hook reference should be
    // the SAME function instance, not a fresh one.
    expect(fakeWindow.__parityStabilizeCarousels).toBe(firstHook);
  });
});

describe("the hook also freezes what the library pokes cannot reach", () => {
  /**
   * Layers 1-5 are library-specific or `setInterval`-driven, and neither
   * reaches an animation started with `element.animate()`. That is most modern
   * scroll effects and a fair share of hand-rolled carousels, and they land on
   * a different frame in each capture — which a zero-tolerance comparison then
   * reports as the candidate's fault.
   */
  function runHook(over: {
    animations?: { currentTime: number | null; pause: () => void }[];
    media?: { paused: boolean; currentTime: number; autoplay: boolean; pause: () => void }[];
  }) {
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = {
      querySelectorAll: (sel: string) =>
        sel === "video, audio" ? (over.media ?? []) : ([] as unknown[]),
      getAnimations: () => over.animations ?? [],
    };
    const fn = new Function("window", "document", "jQuery", CAROUSEL_STABILIZER_INIT_SCRIPT);
    fn(fakeWindow, fakeDocument, undefined);
    const hook = fakeWindow.__parityStabilizeCarousels as () => Record<string, number>;
    return hook();
  }

  it("pins every Web Animations entry to frame 0 and pauses it", () => {
    // Pinned, not merely paused: two captures have to agree on WHICH frame,
    // not just that the motion stopped.
    let paused = 0;
    const anims = [
      { currentTime: 1200, pause: () => paused++ },
      { currentTime: 40, pause: () => paused++ },
    ];
    const counts = runHook({ animations: anims });
    expect(counts.animations).toBe(2);
    expect(anims.map((a) => a.currentTime)).toEqual([0, 0]);
    expect(paused).toBe(2);
  });

  it("finishes a CSS transition instead of rewinding it (a drawer sliding in stays open)", () => {
    // store-d: the minicart drawer's slide-in was pinned at frame 0 by the
    // step-6 screenshot, so it sat off-screen and checkout was unreachable.
    let finished = 0;
    let paused = 0;
    const drawer = {
      transitionProperty: "transform",
      currentTime: 120,
      finish: () => finished++,
      pause: () => paused++,
    };
    const loop = { currentTime: 900, pause: () => paused++ };
    const counts = runHook({ animations: [drawer, loop] });
    expect(counts.animations).toBe(2);
    expect(finished).toBe(1);
    expect(drawer.currentTime).toBe(120);
    // False positive guard: a keyframe/scripted animation is still pinned.
    expect(loop.currentTime).toBe(0);
    expect(paused).toBe(1);
  });

  it("release hook lets paused animations run again: finite ones finish, loops resume", () => {
    const calls: string[] = [];
    const anim = (name: string, endTime: number) => ({
      currentTime: 300,
      effect: { getComputedTiming: () => ({ endTime }) },
      pause: () => calls.push(`${name}:pause`),
      finish: () => calls.push(`${name}:finish`),
      play: () => calls.push(`${name}:play`),
    });
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = {
      querySelectorAll: () => [] as unknown[],
      getAnimations: () => [anim("drawer", 400), anim("marquee", Number.POSITIVE_INFINITY)],
    };
    const fn = new Function("window", "document", "jQuery", CAROUSEL_STABILIZER_INIT_SCRIPT);
    fn(fakeWindow, fakeDocument, undefined);
    (fakeWindow.__parityStabilizeCarousels as () => unknown)();
    const released = (fakeWindow.__parityReleaseAnimations as () => number)();
    expect(released).toBe(2);
    expect(calls).toEqual(["drawer:pause", "marquee:pause", "drawer:finish", "marquee:play"]);
    // Released once: a second call has nothing left to touch.
    expect((fakeWindow.__parityReleaseAnimations as () => number)()).toBe(0);
  });

  it("pauses and rewinds media — an autoplaying video is a slideshow", () => {
    const media = [
      {
        paused: false,
        currentTime: 8,
        autoplay: true,
        pause() {
          this.paused = true;
        },
      },
    ];
    const counts = runHook({ media });
    expect(counts.media).toBe(1);
    expect(media[0]?.paused).toBe(true);
    expect(media[0]?.currentTime).toBe(0);
    expect(media[0]?.autoplay).toBe(false);
  });

  it("one animation that throws does not stop the others", () => {
    const anims = [
      {
        get currentTime() {
          return 0;
        },
        set currentTime(_v: number) {
          throw new Error("read-only");
        },
        pause: () => undefined,
      },
      { currentTime: 500, pause: () => undefined },
    ];
    const counts = runHook({ animations: anims as never });
    expect(counts.animations).toBe(1);
    expect(anims[1]?.currentTime).toBe(0);
  });

  it("survives a browser with no getAnimations", () => {
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = { querySelectorAll: () => [] as unknown[] };
    const fn = new Function("window", "document", "jQuery", CAROUSEL_STABILIZER_INIT_SCRIPT);
    fn(fakeWindow, fakeDocument, undefined);
    const hook = fakeWindow.__parityStabilizeCarousels as () => Record<string, number>;
    expect(() => hook()).not.toThrow();
    expect(hook().animations).toBe(0);
  });

  it("counts the frozen animations into the total, or the caller cannot see them", () => {
    const page = {
      evaluate: vi.fn().mockResolvedValue({
        swiper: 0,
        splide: 0,
        slick: 0,
        keenSlider: 0,
        generic: 0,
        animations: 3,
        media: 1,
      }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    };
    return stabilizeCarousels(page as never).then((r) => {
      expect(r.animations).toBe(3);
      expect(r.media).toBe(1);
      expect(r.total).toBe(4);
    });
  });
});

describe("hand-rolled transform tracks", () => {
  // A shelf whose JS writes `transform: translateX(-62px)` on its <ul>, and a
  // different value on the next load of the same code (-58, -51.5): every slide
  // then reads as moved between prod and cand. Pinned to translate 0 — slide 0.
  type Parent = { clientWidth: number; overflowX: string };
  type El = {
    children: unknown[];
    parentElement: Parent | null;
    scrollWidth: number;
    transform: string;
    style: { transform?: string; transition?: string };
  };
  function run(elements: El[]) {
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = {
      querySelectorAll: (sel: string) => (sel === '[style*="translate"]' ? elements : []),
    };
    const getComputedStyle = (el: El | Parent) =>
      "transform" in el ? { transform: el.transform } : { overflowX: el.overflowX };
    const fn = new Function(
      "window",
      "document",
      "jQuery",
      "getComputedStyle",
      CAROUSEL_STABILIZER_INIT_SCRIPT,
    );
    fn(fakeWindow, fakeDocument, undefined, getComputedStyle);
    return (fakeWindow.__parityStabilizeCarousels as () => Record<string, number>)();
  }
  const track = (over: Partial<El> = {}): El => ({
    children: [1, 2, 3],
    parentElement: { clientWidth: 1440, overflowX: "hidden" },
    scrollWidth: 2321,
    transform: "matrix(1, 0, 0, 1, -62, 0)",
    style: { transform: "translateX(-62px)" },
    ...over,
  });

  it("resets a translated track inside a clipping parent to translate 0", () => {
    const t = track();
    expect(run([t]).generic).toBe(1);
    expect(t.style.transform).toBe("none");
    expect(t.style.transition).toBe("none");
  });

  it("an endless track rests at its first real slide, not at the copy before it", () => {
    const slide = (offsetLeft: number, said: string | null) => ({ offsetLeft, getAttribute: () => said });
    const children = [slide(0, null), slide(1410, "slide"), slide(2820, "slide"), slide(4230, null)];
    const t = track({ children, transform: "matrix(1, 0, 0, 1, -2820, 0)" });
    expect(run([t]).generic).toBe(1);
    expect(t.style.transform).toBe("translateX(-1410px)");
    // Already there, and a track with no copy before its first slide.
    const there = track({ children, transform: "matrix(1, 0, 0, 1, -1410.4, 0)" });
    expect(run([there]).generic).toBe(0);
    const plain = track({ children: children.slice(1, 3) });
    run([plain]);
    expect(plain.style.transform).toBe("none");
  });

  it("false positive: an off-screen drawer, an unclipped or a vertical move keep their transform", () => {
    const drawer = track({
      children: [1],
      scrollWidth: 400,
      transform: "matrix(1, 0, 0, 1, 1440, 0)",
      style: { transform: "translateX(100%)" },
    });
    const unclipped = track({ parentElement: { clientWidth: 1440, overflowX: "visible" } });
    const vertical = track({ transform: "matrix(1, 0, 0, 1, 0, -40)" });
    expect(run([drawer, unclipped, vertical]).generic).toBe(0);
    expect(drawer.style.transform).toBe("translateX(100%)");
    expect(unclipped.style.transform).toBe("translateX(-62px)");
    expect(vertical.style.transform).toBe("translateX(-62px)");
  });
});

describe("an autoplay cannot move a carousel between the pin and the shot", () => {
  // Recorded at 02:00 and read live at 04:00, one store's home was "different" from itself: a React slick carousel and
  // a shelf, each on the slide its timer had reached.
  function page(elements: Record<string, unknown[]> = {}) {
    const slow: Array<() => void> = [];
    const w: Record<string, unknown> = {
      setInterval: (fn: () => void) => slow.push(fn),
      setTimeout: (fn: () => void) => slow.push(fn),
    };
    const doc = { querySelectorAll: (sel: string) => elements[sel] ?? [] };
    const style = (el: { css: unknown }) => el.css;
    new Function("window", "document", "jQuery", "getComputedStyle", CAROUSEL_STABILIZER_INIT_SCRIPT)(w, doc, undefined, style);
    return {
      every: w.setInterval as (fn: () => void, ms: number) => void,
      after: w.setTimeout as (fn: () => void, ms: number) => void,
      pin: w.__parityStabilizeCarousels as () => Record<string, number>,
      release: w.__parityReleaseAnimations as () => void,
      tick: () => {
        for (const f of slow.splice(0)) f();
      },
    };
  }

  it("holds slow timers from the pin to the release, and runs a held one-shot then", () => {
    const p = page();
    const ran: string[] = [];
    p.every(() => ran.push("autoplay"), 3000);
    p.pin();
    p.after(() => ran.push("next slide"), 3000);
    p.tick();
    expect(ran).toEqual([]);
    p.release();
    expect(ran).toEqual(["next slide"]);
    p.every(() => ran.push("autoplay"), 3000);
    p.tick();
    expect(ran).toEqual(["next slide", "autoplay"]);
  });

  it("false positive: a fast timer, and a one-shot started before the pin, still load what they load", () => {
    const p = page();
    const ran: string[] = [];
    p.after(() => ran.push("lazy content"), 3000);
    p.pin();
    p.every(() => ran.push("poll"), 200);
    p.after(() => ran.push("debounce"), 300);
    // The scroll's own wait at the bottom of the page, before it goes back to the top.
    p.after(() => ran.push("scroll"), 1500);
    p.tick();
    expect(ran).toEqual(["lazy content", "poll", "debounce", "scroll"]);
  });

  it("sends slick's React build to its first slide, through the component that holds it", () => {
    const went: unknown[][] = [];
    const slider = {
      stateNode: {
        state: { animating: true },
        setState: (next: object) => went.push([next]),
        slickGoTo: (...a: unknown[]) => went.push(a),
      },
    };
    const el = { __reactInternalInstance$x1: { stateNode: {}, return: { stateNode: null, return: slider } } };
    expect(page({ ".slick-slider": [el, {}] }).pin().slick).toBe(1);
    // While a slide moves it drops the order: a strip that never rests stayed wherever it was.
    expect(went).toEqual([[{ animating: false }], [0, true]]);
  });

  it("a moved track with dots goes back by its first dot; dots that are links are left alone", () => {
    const shelf = (links: boolean) => {
      const clicks: string[] = [];
      const dot = { click: () => clicks.push("first"), querySelector: () => null };
      const dots = { children: [dot, dot], querySelector: () => (links ? {} : null) };
      const parent = { css: { overflowX: "hidden" }, clientWidth: 400, parentElement: { querySelector: () => dots } };
      const style: Record<string, string> = {};
      const track = { css: { transform: "matrix(1, 0, 0, 1, -62, 0)" }, children: [1, 2], scrollWidth: 900, parentElement: parent, style };
      page({ '[style*="translate"]': [track] }).pin();
      return { clicks, transform: style.transform };
    };
    expect(shelf(false)).toEqual({ clicks: ["first"], transform: undefined });
    expect(shelf(true)).toEqual({ clicks: [], transform: "none" });
  });
});

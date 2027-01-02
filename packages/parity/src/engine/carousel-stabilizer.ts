import type { Page } from "playwright";

/**
 * Carousel stabilization — issue #22.
 *
 * Why: `page.screenshot({ animations: "disabled" })` + the CSS animation
 * killer in `browser.ts` defeats CSS-driven animations, but most Deco hero
 * carousels are JS-driven (Swiper, Splide, KeenSlider, custom logic) that
 * advance slides via `setInterval` / `requestAnimationFrame`. Prod and cand
 * end up screenshot at different frames → "Hero banner completamente
 * diferente" critical false positive (issue #22).
 *
 * Strategy in two layers (and see the in-page hook for what each one reaches —
 * layer 1 misses `element.animate()` entirely, which is why the hook also pins
 * the Web Animations API and media elements):
 *  1. INIT SCRIPT (loaded once per BrowserContext): runs before any page JS,
 *     sets the `__parityCarouselStop` flag and provides a global `window.__parityStabilizeCarousels()` hook.
 *  2. PRE-SCREENSHOT call (per shot): the test harness invokes the hook
 *     right before `page.screenshot`, forcing every known carousel back to
 *     slide 0 via the library's API (Swiper, Splide, slick) or a generic
 *     fallback (scroll the slide container to scrollLeft=0).
 *
 * The downgrade-in-the-check from the old PR #28 is preserved in
 * `visual-regression.ts` as last-line safety net — that catches exotic
 * carousels without a public API, where stabilization can't reach.
 */

/**
 * Script injected once per BrowserContext via `addInitScript`. Runs in the
 * page context BEFORE any user JS. Sets up:
 *  - `window.__parityCarouselStop` — while true, slow repeating timers (autoplay) do nothing.
 *  - `window.__parityStabilizeCarousels()` — sync function the harness calls
 *    right before a screenshot. Walks known carousel libraries + generic
 *    fallback, returns a small diagnostic object.
 *
 * Implemented inline as a string so it doesn't accidentally pull Node-only
 * symbols (this file is bundled but the init-script runs in the browser).
 */
export const CAROUSEL_STABILIZER_INIT_SCRIPT = `
(function () {
  if (window.__parityCarouselInstalled) return;
  window.__parityCarouselInstalled = true;
  window.__parityCarouselStop = false;

  // An autoplay is a repeating timer, and no library reads our flag: without this, the next tick moved a carousel
  // again between the pin below and the shot. Ticks are dropped while the flag is up, never the timer itself, so an
  // autoplay goes on after the release. Only slow ones: a fast timer is a page waiting for something to load.
  // 2 s, above every wait parity itself does inside the page: the scroll waits 1.5 s at the bottom with the flag up,
  // and holding that one left the page there, with its header photographed at the bottom.
  var repeat = window.setInterval;
  if (typeof repeat === 'function') {
    window.setInterval = function (fn, ms) {
      if (typeof fn !== 'function' || !(ms >= 2000)) return repeat.apply(window, arguments);
      var args = Array.prototype.slice.call(arguments);
      args[0] = function () {
        if (!window.__parityCarouselStop) return fn.apply(this, arguments);
      };
      return repeat.apply(window, args);
    };
  }
  // The same for an autoplay made of one-shot timers that start the next one. One started before the pin still runs:
  // it may be what loads the content, and the second pin comes after it. One started after waits for the release.
  var once = window.setTimeout;
  var held = [];
  if (typeof once === 'function') {
    window.setTimeout = function (fn, ms) {
      if (typeof fn !== 'function' || !(ms >= 2000) || !window.__parityCarouselStop) return once.apply(window, arguments);
      var args = Array.prototype.slice.call(arguments);
      args[0] = function () {
        var self = this, given = arguments;
        var run = function () { return fn.apply(self, given); };
        if (window.__parityCarouselStop) held.push(run);
        else run();
      };
      return once.apply(window, args);
    };
  }

  /**
   * Walks the page for known carousel libraries and pins them to slide 0.
   * Idempotent — safe to call multiple times. Returns a counters object
   * so the harness can log how many were stabilized.
   */
  window.__parityStabilizeCarousels = function () {
    var counts = { swiper: 0, splide: 0, slick: 0, keenSlider: 0, generic: 0, animations: 0, media: 0 };

    // 1. Swiper — most common in Deco sites. Two ways to find instances:
    //    - element.swiper (newer versions)
    //    - window.Swiper.instances (older)
    try {
      var swiperEls = document.querySelectorAll('.swiper, .swiper-container');
      swiperEls.forEach(function (el) {
        var inst = el.swiper;
        if (inst && typeof inst.slideTo === 'function') {
          try { inst.autoplay && inst.autoplay.stop && inst.autoplay.stop(); } catch (_) {}
          try { inst.slideTo(0, 0, false); counts.swiper++; } catch (_) {}
        }
      });
    } catch (_) {}

    // 2. Splide
    try {
      var splideEls = document.querySelectorAll('.splide');
      splideEls.forEach(function (el) {
        var inst = el.splide || (el.__splide);
        if (inst && typeof inst.go === 'function') {
          try { inst.go(0); counts.splide++; } catch (_) {}
        }
      });
    } catch (_) {}

    // 3. Slick
    try {
      if (window.jQuery) {
        var $slick = window.jQuery('.slick-slider, .slick-initialized');
        if ($slick.length) {
          try { $slick.slick('slickGoTo', 0, true); counts.slick += $slick.length; } catch (_) {}
        }
      }
    } catch (_) {}

    // 3b. Slick's React build: no jQuery, and no instance on the element. It is the component a few levels up.
    //     It ignores the order while a slide moves, which for a strip that never rests is most of the time.
    var sent = [];
    try {
      if (!counts.slick) {
        document.querySelectorAll('.slick-slider').forEach(function (el) {
          var k = Object.keys(el).find(function (n) { return /^__react(Fiber|InternalInstance)\\$/.test(n); });
          var node = k && el[k];
          for (var up = 0; node && up < 12; up++, node = node.return) {
            var inst = node.stateNode;
            if (inst && typeof inst.slickGoTo === 'function') {
              try {
                var inner = inst.innerSlider || inst;
                if (inner.state && inner.state.animating) inner.setState({ animating: false });
                inst.slickGoTo(0, true);
                sent.push(el);
                counts.slick++;
              } catch (_) {}
              break;
            }
          }
        });
      }
    } catch (_) {}

    // 4. KeenSlider
    try {
      var keenEls = document.querySelectorAll('.keen-slider');
      keenEls.forEach(function (el) {
        var inst = el.__keenSlider || el.keenSlider;
        if (inst && typeof inst.moveToIdx === 'function') {
          try { inst.moveToIdx(0, true, { duration: 0 }); counts.keenSlider++; } catch (_) {}
        }
      });
    } catch (_) {}

    // 5. Generic fallback — any element inside a [data-section] matching
    //    carousel|slider|banner|hero, reset scrollLeft to 0 on any
    //    scrolled descendant. Catches CSS-only scroll-snap carousels
    //    and custom Deco implementations.
    //
    //    Cubic flagged that the previous version did
    //    querySelectorAll('*') + getComputedStyle per node — O(N) layout
    //    flushes on every screenshot. Now we only touch elements with
    //    non-zero scrollLeft (a DOM-level read, no layout flush) which
    //    are the only ones we'd mutate anyway. Skips the entire
    //    getComputedStyle scan.
    try {
      var BANNER_RE = /(carousel|slider|banner|hero)/i;
      var sections = document.querySelectorAll('[data-section]');
      for (var s = 0; s < sections.length; s++) {
        var sec = sections[s];
        var name = sec.getAttribute('data-section') || '';
        if (!BANNER_RE.test(name)) continue;
        try { if (sec.scrollLeft > 0) { sec.scrollLeft = 0; counts.generic++; } } catch (_) {}
        var scrollers = sec.querySelectorAll('*');
        for (var i = 0; i < scrollers.length; i++) {
          var el = scrollers[i];
          if (el && el.scrollLeft > 0) {
            try { el.scrollLeft = 0; counts.generic++; } catch (_) {}
          }
        }
      }
    } catch (_) {}

    // 5b. Hand-rolled transform tracks — a list moved by an inline
    //     translateX inside a clipping parent, no library, no scrollLeft, no
    //     data-section name. Seen live on a shelf ("home-slider") whose track
    //     rested at -62px on one load and -58 or -51.5 on the next, same host:
    //     the offset is computed during layout, so two captures of identical
    //     code disagree by a few px and every slide reads as moved. Slide 0
    //     for this kind of slider is translate 0, the same pin layers 1-5 apply.
    //
    //     Narrow on purpose: inline style only (where JS sliders write it, and
    //     a cheap selector instead of a computed-style scan), a pure
    //     horizontal translation, at least two children, content wider than
    //     a parent that clips it. A drawer parked off-screen is one panel no
    //     wider than its container, and must keep its transform.
    try {
      var moved = document.querySelectorAll('[style*="translate"]');
      for (var t = 0; t < moved.length; t++) {
        var track = moved[t];
        var parent = track.parentElement;
        if (!parent || track.children.length < 2) continue;
        if (sent.some(function (el) { return el.contains(track); })) continue;
        var m = /^matrix\\(1, 0, 0, 1, (-?[\\d.]+), 0\\)$/.exec(getComputedStyle(track).transform);
        if (!m) continue;
        var ox = getComputedStyle(parent).overflowX;
        if (ox !== 'hidden' && ox !== 'clip') continue;
        if (track.scrollWidth <= parent.clientWidth) continue;
        // An endless track opens with copies of its last slides, and one that fills a slide only once it was seen has
        // them empty until a whole turn went by: at translate 0 two captures of one page then disagree. Where the slides
        // say they are slides (ARIA's carousel pattern) and the copies do not, slide 0 is the first that says it.
        var first = Array.prototype.find.call(track.children, function (c) {
          return c.getAttribute && c.getAttribute('aria-roledescription') === 'slide';
        });
        var rest = first ? track.children[0].offsetLeft - first.offsetLeft : 0;
        if (Math.abs(Number(m[1]) - rest) < 1) continue; // offsetLeft is whole pixels
        // With dots beside it, its own first dot: the pin alone left the dots on the slide the page was at.
        var dots = parent.parentElement && parent.parentElement.querySelector('[class*="Dots"], [class*="dots"]');
        if (dots && dots.children.length > 1 && !dots.querySelector('a[href]')) {
          (dots.children[0].querySelector('button') || dots.children[0]).click();
          counts.generic++;
          continue;
        }
        track.style.transition = 'none';
        track.style.transform = rest ? 'translateX(' + rest + 'px)' : 'none';
        counts.generic++;
      }
    } catch (_) {}

    // 6. Web Animations API — everything above is library-specific or
    //    setInterval-driven, and neither reaches an animation started with
    //    element.animate() or a CSS animation whose currentTime the page
    //    drives. That is most modern scroll effects and a good share of
    //    hand-rolled carousels: they slip through 1-5 entirely and land in a
    //    different frame on each capture.
    //
    //    Pinning to 0 rather than just pausing, so two captures of the same
    //    page agree on WHICH frame, not merely that it stopped moving.
    //    Infinite animations report a null/Infinity duration, so currentTime
    //    is set before the pause and failures are per-animation.
    try {
      if (typeof document.getAnimations === 'function') {
        var anims = document.getAnimations();
        for (var a = 0; a < anims.length; a++) {
          try {
            // A CSS transition is a one-shot move to a state the DOM already
            // committed (a class/attribute flipped). Rewinding it to frame 0
            // freezes the UI in the state it is LEAVING: the purchase journey
            // screenshots right after add-to-cart, and store-d's minicart
            // drawer stayed parked off-screen for every later step. Finishing
            // is just as deterministic and shows the state the page is in.
            if (anims[a].transitionProperty !== undefined && typeof anims[a].finish === 'function') {
              anims[a].finish();
              counts.animations++;
              continue;
            }
            anims[a].currentTime = 0;
            anims[a].pause();
            (window.__parityPausedAnims = window.__parityPausedAnims || []).push(anims[a]);
            counts.animations++;
          } catch (_) {}
        }
      }
    } catch (_) {}

    // 7. Media elements. A <video> with autoplay is a slideshow by another
    //    name, and the screenshot's animations:disabled does not touch it.
    //    Seek to 0 for the same reason as above.
    try {
      var media = document.querySelectorAll('video, audio');
      for (var m = 0; m < media.length; m++) {
        try {
          media[m].pause();
          if (media[m].currentTime > 0) media[m].currentTime = 0;
          media[m].autoplay = false;
          counts.media++;
        } catch (_) {}
      }
    } catch (_) {}

    // 8. From here on the slow repeating timers wait (see the top).
    window.__parityCarouselStop = true;
    return counts;
  };

  // Undo layer 6 once the screenshot is taken. A flow keeps using the page
  // after its screenshot, and an animation left paused at frame 0 is UI that
  // never arrives: store-d's minicart drawer, caught sliding in by the
  // add-to-cart shot, stayed parked off-screen and checkout was unreachable.
  // Finite animations jump to their end state; looping ones resume.
  window.__parityReleaseAnimations = function () {
    window.__parityCarouselStop = false;
    held.splice(0).forEach(function (run) { try { run(); } catch (_) {} });
    var list = window.__parityPausedAnims || [];
    window.__parityPausedAnims = [];
    for (var i = 0; i < list.length; i++) {
      try {
        var t = list[i].effect && list[i].effect.getComputedTiming ? list[i].effect.getComputedTiming() : null;
        if (t && isFinite(t.endTime)) list[i].finish();
        else list[i].play();
      } catch (_) {}
    }
    return list.length;
  };
})();
`.trim();

export interface StabilizeResult {
  swiper: number;
  splide: number;
  slick: number;
  keenSlider: number;
  generic: number;
  /** Web Animations API entries pinned to frame 0 and paused. */
  animations: number;
  /** `<video>`/`<audio>` elements paused and seeked to 0. */
  media: number;
  total: number;
}

/**
 * Invoke the in-page stabilizer right before a screenshot.
 *
 * Safe to call even when no carousel exists on the page — returns
 * `{total: 0, ...}`. Errors are swallowed so a buggy carousel never blocks
 * the screenshot pipeline (we'd rather have a slightly mis-framed shot than
 * a missing one).
 *
 * After the API call lands, waits 150ms for the browser to repaint the
 * pinned slide before the screenshot fires.
 */
export async function stabilizeCarousels(page: Page): Promise<StabilizeResult> {
  const empty: StabilizeResult = {
    swiper: 0,
    splide: 0,
    slick: 0,
    keenSlider: 0,
    generic: 0,
    animations: 0,
    media: 0,
    total: 0,
  };
  try {
    const counts = await page.evaluate(() => {
      const fn = (
        window as unknown as {
          __parityStabilizeCarousels?: () => Record<string, number>;
        }
      ).__parityStabilizeCarousels;
      return fn ? fn() : null;
    });
    if (!counts) return empty;
    const total =
      (counts.swiper ?? 0) +
      (counts.splide ?? 0) +
      (counts.slick ?? 0) +
      (counts.keenSlider ?? 0) +
      (counts.generic ?? 0) +
      (counts.animations ?? 0) +
      (counts.media ?? 0);
    if (total > 0) {
      // Repaint settle — the slide-pin may animate to 0 over 1-2 frames
      // even when we passed { duration: 0 }, since libraries often queue
      // a microtask for the transform reset.
      await page.waitForTimeout(150);
    }
    return {
      swiper: counts.swiper ?? 0,
      splide: counts.splide ?? 0,
      slick: counts.slick ?? 0,
      keenSlider: counts.keenSlider ?? 0,
      generic: counts.generic ?? 0,
      animations: counts.animations ?? 0,
      media: counts.media ?? 0,
      total,
    };
  } catch {
    return empty;
  }
}

/**
 * Let the animations the last {@link stabilizeCarousels} call paused run again.
 * Call it after the screenshot whenever the page stays in use — see the
 * in-page `__parityReleaseAnimations` for why. Never throws.
 */
export async function releaseAnimations(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const fn = (window as unknown as { __parityReleaseAnimations?: () => number })
        .__parityReleaseAnimations;
      return fn ? fn() : 0;
    })
    .catch(() => 0);
}

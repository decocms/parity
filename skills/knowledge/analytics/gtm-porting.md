# Porting analytics, GTM and consent

Load when a migration has to carry a tag container, pixels or a cookie banner
across to the new stack, when `parity`'s third-party-scripts or analytics-beacon
check reports a gap, or when tracking volume drops after a cutover.

`parity` measures **presence** — which third-party origins fire, which well-known
beacon URLs are hit. It does not measure whether the events are correct, whether
consent is honoured, or whether the container is costing the shopper a second of
main thread. This file is that half.

## The cutover risk is asymmetric

Losing tracking is invisible from the storefront and expensive to the business.
One migration deferred its tag container without an exit beacon and lost **36% of
organic sessions** in the reporting tool while actual pageviews held flat — the
site was fine, the measurement was not, and it took weeks to notice.

So: before the cutover, list the tags that must fire and on which events; after
it, verify each one **in the vendor's own reporting**, not only in a network
panel. `parity`'s beacon check tells you a request happened. It does not tell you
the payload was right.

## The storefront's job vs the container's job

A large share of what looks like storefront work is container work and cannot be
fixed in the repo. Inventory both sides before writing code:

- Duplicated tags each pulling their own copy of a vendor library — one container
  had four tags loading four separate ~150 KB copies of the same script, **851 KB
  uncompressed and ~1.6 s of evaluation**. That is a data-stream configuration
  change, not a code change.
- Tags on "All Pages" that only one page needs.
- A Custom HTML tag doing `document.querySelectorAll` on every add-to-cart
  because of a one-word bug in the tag, while the storefront already pushes the
  fields it is scraping for.
- A tag pulling a second copy of a library the site already ships.

Produce this as a list with expected savings and hand it to whoever owns the
container. Do not try to compensate in the storefront.

## Two kinds of tracking, two seams

This distinction decides where every gate goes:

- **Things that LOAD a script** (the container, a pixel's base code, a chat
  widget) gate at the component that renders the script tag.
- **Things that only SEND** (a `dataLayer` push, a server-side conversions relay,
  a search vendor's beacon, a module-level ping interval) gate at their own call
  site.

Mixing them is how a "gated" implementation still ships a tag, or how a gated
component still fires events from a module-level timer nobody noticed.

## `dataLayer` is a queue, and a push is synchronous

Two consequences that ports get wrong in opposite directions:

- **Pushing before consent means the container delivers the whole backlog the
  moment consent is granted.** If the rule is opt-in, the correct behaviour is to
  **drop** events pre-consent, not queue them.
- **A push runs the container's tags inside the task that pushed.** One
  `add_to_cart` can fire four tags inside the click handler — that is INP,
  directly. Deliver past paint: `requestAnimationFrame` plus a nested
  `setTimeout`, one FIFO queue (order is load-bearing — analytics attributes
  events to the last `page_view` it saw), per-job `try`/`catch` so one broken
  vendor payload cannot swallow what is queued behind it. A microtask does not
  work; microtasks drain inside the task that queued them.

## Consent, if the destination market needs it

Opt-in means **"no choice yet" is a no**, exactly like a refusal. The mechanics
that are easy to get wrong:

- **Consent-mode defaults must be a plain inline script in `<head>`**, not a
  framework's script component. They have to run at parse time — a `default` that
  arrives after an `update` is ignored. For the same reason, the replay for a
  returning acceptor cannot live in a client-only chunk that may land after the
  container has booted.
- **Unmounting a script component does not unload an already-executed script.**
  A React gate going dark is not a revocation; revocation has to signal denial to
  each vendor explicitly.
- **Migrate an existing binary consent choice** to the new granular shape on
  first read, so a visitor who already answered is never re-prompted.
- **Per-tag checks live in the container**, not in the repo. If the storefront
  stops withholding the container itself (for performance) and relies on each tag
  self-gating, then the frontend **must not reach production before the matching
  container import**. Deploy in the wrong order and the entire container fires
  ungated for every visitor — the opposite failure direction from under-tracking,
  and the one with legal exposure.
- **Enforce it with a test, not with prose.** An inventory test that requires
  every script in the app to call a gate hook or be allowlisted with a written
  reason is what holds this. The commit that introduced one such gate had already
  missed four loaders with CI green.

## Performance gating is not consent gating

They are different reasons that happen to use similar code, and conflating them
produces both a privacy bug and a perf bug.

A performance gate releases on **first engagement** — pointerdown, pointermove,
touchstart, keydown, scroll — with a long fallback. That is legitimate: a real
shopper releases it before anything they can perceive, and a session that never
gestures is a bot or a bounce. But the fallback must not be a short timer chosen
to duck a lab run, and the data an input-less session owes has to be delivered
another way (send it on `visibilitychange`/`pagehide`).

And do not write lab-agent detection — but know which lab you are in, because
the two that matter disagree:

- **A launcher-driven Lighthouse run** (local, `chrome-launcher`): no
  `Chrome-Lighthouse` token in the UA, and `navigator.webdriver` is `false`
  because the launcher does not pass `--enable-automation`. Verified against a
  probe page reporting its own runtime. Nothing there separates an audit from a
  human who has not moved yet.
- **Real PageSpeed Insights DOES send `Chrome-Lighthouse`** in its User-Agent.
  Measured on a FastStore v4 → TanStack/Nuvemshop migration: `@decocms/blocks`
  lists `lighthouse` in `BOT_UA_SUBSTRINGS`, so PSI was served the **bot
  variant** — every Lazy section rendered eagerly, a 9.26 MB PDP, and a cold
  `__bot=1` cache bucket. The PSI score measured a page no shopper gets.
  Upstream fix: decocms/blocks#660. Until it ships on your version, a local
  Lighthouse score and a PSI score are not the same page; compare PSI only
  against PSI.

The rule stands either way: do not branch the storefront on a lab UA. The
second bullet is the framework doing exactly that, and it costs the score it
was meant to protect.

## Measure the event SHAPE on prod before porting

Presence is not shape. A GTM ecommerce store pushes `{event, ecommerce: {…}}`,
each preceded by an `{ecommerce: null}` reset, and fires `view_item_list` per
visible row or slide — not once per list. A dispatch helper that pushes flat
params (`{event, item_id, …}`) satisfies the beacon check and breaks every
ecommerce report. Record a few real pushes from prod's `dataLayer` (home shelf
scroll, PLP, PDP, add-to-cart) and port to that shape. `parity` does not diff
`dataLayer` payloads today.

## View triggers need a sentinel, not the wrapper

`data-event` view triggers built on `IntersectionObserver` with
`threshold: 0.5` never fire on a wrapper taller than twice the viewport — half
of it is never visible at once. That is most product lists and every PLP grid.
Observe a zero-height sentinel per product or per list instead (one element at
the top edge, `threshold: 0`), so "seen" means "entered the viewport".

## Porting checklist

- [ ] Tag inventory taken from the source **and** from the container export —
      the repo grep is not the inventory, because a tag added in the container's
      UI cannot appear in it.
- [ ] Each tag mapped to the event that fires it in the target, including events
      the source emitted from a framework hook the target does not have.
- [ ] Load-gates and send-gates placed at the right seams.
- [ ] `dataLayer` delivery deferred past paint.
- [ ] Event shape matches prod (`ecommerce` envelope + `null` reset, per-row
      `view_item_list`), checked against recorded prod pushes.
- [ ] View triggers observe a sentinel, not a tall wrapper.
- [ ] Consent: defaults inline in `<head>`, granular state migrated from any
      legacy key, revocation signals vendors explicitly, deploy order agreed with
      whoever owns the container.
- [ ] A boundaries test that lists every script and its gate.
- [ ] Post-cutover verification **in each vendor's reporting**, not just in the
      network panel — and a named date to check session volume against the
      pre-cutover baseline.

## Related

`skills/knowledge/faststore/seo-metadata.md`, `agents/perf-optimizer.md` (the
TBT/INP rows), `agents/triager.md` check 13 (eager third-party embeds).

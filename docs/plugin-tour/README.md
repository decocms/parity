# parity Plugin Tour

An onboarding deck that covers how to start a migration with the plugin, what the
orchestrator asks you, what you can have ready beforehand, and how the plugin, its
agents and the CLI fit together. It ends with the cockpit's click-to-annotate QA flow.
The deck is PT/EN with a toggle; `?lang=en` forces English.

The look follows the public decocms.com/migrations deck. The loop, the timelines and the
diff triptych are ported to plain CSS, and the icons are Untitled UI (MIT), inlined.

## The URL is public

All examples come from the public template
`https://storefront-tanstack.deco-cx.workers.dev/`, and the cockpit shots were taken
on localhost against that template. Do not add client names, client screenshots,
internal hosts or tokens. The one exception is the real case on the landing (`#caso`,
assets in `public/case/`): portaldavinci.com.br is a deco-owned site and was shown with
the owner's approval. The same rules as the repo's `AGENTS.md` apply, plus one more:
the deck is served to anyone who has the link.

## Layout

| path | what |
|---|---|
| `public/index.html` | The landing: a replayed `/parity:migrate` session, the real case, the board lanes, stacks, features and FAQ (install lives in the tour). One file, inline CSS and JS, no build step. |
| `public/tour.html` | The full onboarding deck, linked from the landing. Side rail + progress bar, clickable phases (detail lives in `PHASES` in its `<script>`, sourced from `skills/migration-orchestrator/phases/*.md`), tabbed CLI section. Same constraints. |
| `public/img/*.webp` | Screenshots, about 300 KB in total. |
| `public/case/*` | The Portal da Vinci migration: three short MP4s (H.264, no audio, autoplay muted only while on screen), their posters, the PageSpeed strips and the menu before/after. About 1.4 MB. |
| `wrangler.jsonc` | A Worker with static assets only and no script. |

## Deploy (manual)

```bash
cd docs/plugin-tour
bunx wrangler login     # once, into the account that should own it
bunx wrangler deploy    # prints the workers.dev URL
```

To preview locally, run `bunx wrangler dev`, or open `public/index.html` directly. The terminal replay on the landing is scripted (`SCRIPT` in its `<script>`); its numbers are illustrative and the page says so.

## Regenerating the screenshots

1. `parity capture --url https://storefront-tanstack.deco-cx.workers.dev --viewports mobile,desktop`
   gives you the capture report.
2. `parity run --prod <sf> --cand <sf>` gives you the run report.
3. The heatmap triptych (landing and tour) uses the staged `img/demo-*.webp` images; see below.
4. For the cockpit, run `parity plan merge parity-migrate/<host> --dir <scratch>/.parity`, then start
   `bash packages/cockpit/scripts/demo-real-up.sh <scratch> <sf> <sf>` and drive
   `localhost:5599` (Page, then Annotate, then click an element). **Don't press "Fix with agents"
   for a screenshot.** It starts a headless `claude` that opens PRs.
5. Crop, then export as WebP at quality ~0.72 and at most 1600px wide.

## The landing's diff demo (`img/demo-*.webp`)

The "different" panel is a staged regression, and the page says so. To regenerate:
capture the template home at 1440×1500 with animations disabled (`demo-prod`). On the same load, inject `transform: translateY(18px)` on the hero CTA, `color: #fde68a`
on the hero title and `padding-left: 24px` on the "Discover Our Featured Picks" heading,
capture again (`demo-cand`) and diff it against prod (`demo-diff`). Scale everything to 720×750
WebP. If you change the regressions, update the three findings in `index.html`.


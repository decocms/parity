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
internal hosts or tokens. The same rules as the repo's `AGENTS.md` apply, plus one more:
the deck is served to anyone who has the link.

## Layout

| path | what |
|---|---|
| `public/index.html` | The deck. One file with inline CSS and JS, no build step. |
| `public/img/*.webp` | Screenshots, about 300 KB in total. |
| `wrangler.jsonc` | A Worker with static assets only and no script. |

## Deploy (manual)

```bash
cd docs/plugin-tour
bunx wrangler login     # once, into the account that should own it
bunx wrangler deploy    # prints the workers.dev URL
```

To preview locally, run `bunx wrangler dev`, or open `public/index.html` directly.

## Regenerating the screenshots

1. `parity capture --url https://storefront-tanstack.deco-cx.workers.dev --viewports mobile,desktop`
   gives you the capture report.
2. `parity run --prod <sf> --cand <sf>` gives you the run report.
3. `parity heatmap --prod <sf> --cand <sf> --viewports desktop` gives you the triptych images in
   `parity-output/heatmap/`.
4. For the cockpit, run `parity plan merge parity-migrate/<host> --dir <scratch>/.parity`, then start
   `bash packages/cockpit/scripts/demo-real-up.sh <scratch> <sf> <sf>` and drive
   `localhost:5599` (Page, then Annotate, then click an element). **Don't press "Fix with agents"
   for a screenshot.** It starts a headless `claude` that opens PRs.
5. Crop, then export as WebP at quality ~0.72 and at most 1600px wide.

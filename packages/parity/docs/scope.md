# Route scope — a fixed list of routes nothing may leave

A migration can cover only some routes of a production domain (a blog under one path, while the
rest of the domain is another stack's storefront). `<dir>/.parity/routes.json` is the one place
that says which. Without it nothing changes; with it, **every command, check and agent follows only
the list**.

```json
{ "allow": ["/lookbook", "/lookbook/**"], "deny": [], "updatedBy": "cli", "updatedAt": "…" }
```

## Rules

- **Opt-in.** File absent → unscoped, as before. File present → enforced.
- **Invalid or empty is an error, never a default.** Corrupt JSON, a pattern without a leading `/`,
  or an empty `allow` makes the command exit 2 with the reason. It is never read as "no scope"
  (that would crawl the whole domain) nor as "nothing allowed" (that would report an empty run clean).
- **Production paths.** The list is how the owner thinks about the site. A `prod->cand` pair is in
  scope when its prod path is; the cand side follows the pair. Outside a pair, each side's own path
  is tested.
- **Patterns.** `/x` is exactly `/x`; `/x/**` is `/x` and everything under it; `*` is one segment;
  `deny` beats `allow`. Query, hash and trailing slash are ignored.
- **Out of scope** means not discovered, not crawled, not measured, not a finding, not a plan row.
  Whatever the scope leaves with nothing to judge is reported as *nothing compared* (exit 2 or
  `skipped`), never as a pass.

## Where it applies

| Point | Behaviour under a scope |
| --- | --- |
| `resolveSitemapUrls` (every sitemap consumer) | URLs outside the list are dropped at the source |
| `run` visual sample / vitals pages / `--pages` | sampled and pinned pages are filtered; none left → exit 2 |
| `run`, `e2e`, `sweep` flows | with a narrow list only `homepage` can be bounded (and only when `/` is allowed) and the click-driven flows are dropped, loudly; with `/**` allowed (a list that only fences areas off) all flows run and the final-URL guard withholds any step that ended outside |
| `sweep`/`e2e` crawl, menu audit | an out-of-scope link is never queued or navigated |
| `capture`, `extract` | `category-auto`/`pdp-auto` are dropped; pages and sitemap/link samples are gated; the allow-list's literal entries are the default pages |
| `plan audit`, `site index` | the scan set is filtered |
| `vitals`, `cache`, `cache-gap`, `loadtest` | sitemap and `--urls` paths are filtered; none left → exit 2 |
| checks (`runAllChecks`) | captures outside the list are never judged (both sides); a page requested inside that ended outside is withheld as inconclusive; nav/footer/link-target probes only follow links inside the list; sitemap-based checks (`url-compat-sweep`, `seo-deep-audit`) read the scoped sitemap; `robots.txt`/`llms.txt` are judged only when the list allows them; PLP checks skip a PLP outside the list. Nothing left to judge → `skipped`, never `pass` |
| `benchmark` | only pinned in-scope pages, content journey (the commerce journey finds pages by clicking) |

Pass `--routes <file|dir>` to use a list from elsewhere. The default is `<plan-dir|--dir|.parity>/routes.json`.

## `parity routes`

```
parity routes show [--preview] [--json] --dir <target>/.parity
parity routes set --allow /lookbook,/lookbook/** [--deny /lookbook/draft/**]
parity routes add /lookbook/blog/** [--deny]
parity routes remove /lookbook/blog/**
```

`remove` refuses an unknown pattern and the last `allow` entry (delete the file to run unscoped).
Each write is validated, atomic, and appends `routes-changed {by, from, to}` to `events.jsonl`.

## Known gaps in the browser guard

The `routes-scope-guard` hook gates the Playwright MCP (`mcp__playwright__browser_*`, or the
plugin-shipped `mcp__plugin_parity_playwright__browser_*`): `navigate`, `tabs`, and scripts that
navigate. It does **not** gate `WebFetch` (the `scout` agent) or `curl` through Bash: for those the
agents' route-scope block is the only rule. Click-driven wandering inside a page is bounded by the
final-URL guard in the checks, not by the hook.

## Source: Wake storefront theme (Scriban)
Wake renders this theme server-side. `Pages/<route>.html` is a Scriban template
fed by `Queries/<route>.graphql` (Wake Storefront API); the target keeps the same
commerce backend through its Wake integration (`@decocms/apps-wake` on
tanstack-deco), so port the FIELDS each query selects, not the query plumbing.
Components are called by file basename (`{{ spot product: p }}` →
`Components/**/spot.html`); `source-project.json` lists each one's callees as
`imports`. Scriban → JSX: `{{ if }}…{{ end }}` → conditionals, `{{ for }}` →
`.map`, pipes (`| string.upcase`, `| array.size`) → plain expressions.
**Site editor:** `Configs/settings.json` `components_registry` is the CMS schema
(each entry's `props`, with Wake's `{value, style, class}` field shape) and its
`layout` is a development copy of the per-route content — production reads the
copy saved in the Wake admin, so values come from the live capture.
**Client side:** `Assets/JS/*.js` are vanilla scripts bound to the server markup,
and `Snippets/*.html` are partials those scripts fetch via
`client.snippet.render` (with `Queries/SnippetQueries/*.graphql`). Each pair is
one interactive component on the target.
**Checkout, account, login** (`Pages/checkout|account|login`,
`Components/ssr-components`) are Wake-hosted flows. Do not port them by default:
ask whether the target proxies them to Wake or rebuilds them, and say which.
Tailwind classes in the templates are real — reuse them (`tailwind.config.js` is
v3; the target may be v4).

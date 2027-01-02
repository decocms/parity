# The bench harness route

`parity bench` compares one component in isolation. It needs one route in the
target (and, for a two-sided comparison, one in the source) that mounts a single
component by name. That route is the entire contract.

## Contract

```
GET /__parity/bench?component=<name>&props=<base64 json>
```

- Resolve `component` through the registry the target already has — the sections
  map, the CMS component map, whatever `index.tsx` exports. **Do not build a
  second registry.** A per-component registration list is the part of a component
  explorer that rots: it drifts from the real one and then the bench measures a
  component nobody ships.
- `props` is base64-encoded JSON, absent when the caller has none. Decode it and
  pass it straight through. It is base64 because real props carry `&`, `#`, `+`
  and `=` — URLs, query strings, hex colors — and a raw query string eats them.
- Render **only** that component, wrapped in one element carrying
  `data-parity-bench`. No header, no footer, no page chrome: the whole point is
  that the page stops being a confounder.
- Load the site's real global CSS and fonts. A component measured without its
  token layer converges on the wrong numbers.
- Unknown component or undecodable props → HTTP 404/400 with a plain-text
  reason. `parity bench` reports the status, and a silent empty render looks
  exactly like a component that renders nothing.

## Guard it

The route mounts arbitrary components from a query string. Gate it:

```ts
if (import.meta.env.PROD && !process.env.PARITY_BENCH) return notFound();
```

Dev and preview only, or behind an env var. It is a development instrument, not
a feature.

## Reference shape

**TanStack Start / deco** — a route file that reads the sections registry:

```tsx
// src/routes/[__parity].bench.tsx: escaped, since a leading `_` makes a file route pathless
export const Route = createFileRoute("/__parity/bench")({
  validateSearch: (s: Record<string, unknown>) => ({
    component: String(s.component ?? ""),
    props: typeof s.props === "string" ? s.props : undefined,
  }),
  component: Bench,
});

function Bench() {
  const { component, props } = Route.useSearch();
  const Section = SECTIONS[component];
  if (!Section) throw notFound();
  const parsed = props ? JSON.parse(atob(props)) : {};
  return (
    <div data-parity-bench>
      <Section {...parsed} />
    </div>
  );
}
```

**FastStore / Next App Router** — the same, resolving through
`CUSTOM_COMPONENTS`:

```tsx
// app/%5F%5Fparity/bench/page.tsx: escaped, since a folder that starts with `_` is private, never a route
export default function Bench({ searchParams }: { searchParams: Record<string, string> }) {
  const Component = CUSTOM_COMPONENTS[searchParams.component ?? ""];
  if (!Component) notFound();
  const props = searchParams.props
    ? JSON.parse(Buffer.from(searchParams.props, "base64").toString("utf8"))
    : {};
  return (
    <div data-parity-bench>
      <Component {...props} />
    </div>
  );
}
```

**deco on Fresh (source side)** — a route under `routes/` doing the same through
the Fresh manifest, so the ORIGINAL component can be mounted with the same props
as the port. That is what makes the comparison two-sided, and it is the only way
to isolate the original at all: a live page cannot be asked to render one
component on its own.

## Where the props come from

Prefer the real values. `source-project.json` records each published page's
sections and their prop keys, and the source decofiles carry the values — one of
those objects, saved to a file, is the right `--props`. A component fed
placeholder content converges on placeholder layout, and the difference only
shows up once someone opens the real page.

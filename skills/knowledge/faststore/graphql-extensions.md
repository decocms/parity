# FastStore — extending the GraphQL API

Load when a port needs a field the platform's API does not expose, when codegen
fails with errors pointing at files you did not touch, or when a resolver
override behaves as if it were never registered.

Everything here fails **silently or misleadingly**. That is why it is a document.

## Layout

```
src/customizations/src/graphql/
  vtex/
    typeDefs/*.graphql      ← MUST be .graphql
    resolvers/index.ts      ← required, even if it only re-exports
  thirdParty/
    typeDefs/*.graphql
    resolvers/index.ts
```

Two rules:

- **`resolvers/index.ts` is required.** Without it the directory's resolvers are
  not picked up, and nothing says so.
- **A typedef MUST use the `.graphql` extension.** A `.ts` typedef **fails
  silently** — the type is simply absent, and the error you eventually see is a
  field that does not exist on a type you are sure you defined.

## Page-query fragments

`src/fragments/<QueryName>.ts` — the filename must match the query name. Copy an
existing file for the import shape rather than writing one from scratch.

**No `#` comments inside `src/fragments/*`.** The fragment pipeline drops the
whole file when it hits one, and the codegen errors then point at the
**consumers**, not at the fragment — so the report sends you to files that are
perfectly correct.

## Overriding a platform resolver

Schema merging is **last-wins with no `next()`**. There is no fallback chain to
call into: an override of a platform resolver replaces it entirely, so the
platform's own fallback behaviour has to be reproduced by hand inside the
override.

In one production store this is how a product-name denylist works — `name` is
rewritten only at the GraphQL layer, and both `StoreProduct.name` and
`StoreProductGroup.name` had to be overridden, each reimplementing the platform's
fallback chain. Two fields were deliberately **not** rewritten: `seo.title`
(indexing) and `breadcrumbList` (its entries are category labels, not product
names). Write down which fields you deliberately left alone, or the next person
"completes" the override and breaks indexing.

## Fail open, not closed

A resolver that enriches a product must not be able to remove it. An
inconclusive stock probe answering "unavailable" strikes a real, buyable product
through in the UI — so availability checks **fail open**, and a reviews resolver
**never throws**, resolving to `reviewCount: 0` instead.

And a component fed by a fail-open resolver still has to render its section
chrome: a reviews block that disappears entirely when the vendor is down reads as
a broken page, not as an empty state. That was explicit product direction, and it
is the kind of thing a migration drops because the happy path looks identical.

## Keep the vendor boundary server-side

Operations must never accept `apiHost`, a tracker key, an index name or a
campaign id **from the client**. If they do, the client controls where a
server-side credential is spent. All vendor calls go through resolvers; only a
public tracker key reaches the browser.

GraphQL `GET` requests are dev-only.

## Verification

After changing a `Props` type or adding a section, regenerate and restart — the
generator does **not** watch:

```bash
bun run generate        # .deco/*.gen.*, GraphQL schema + codegen
bun run build
bun run knip            # unused code/deps — merge gate
```

A shim-key test catches a renamed block key. It does **not** catch a changed prop
shape — for that, diff the generated schema artifact against the committed one.

## Related

`skills/knowledge/faststore/rendering-split.md`,
`skills/knowledge/cms/props.md` (the schema the merchant sees),
`skills/knowledge/perf/n-plus-1.md` (a resolver that fetches per item).

# CMS props — the schema is the merchant's form

A ported section that renders correctly is not a ported section a merchant can
use. The exported `Props` type **is** the admin form: the generator derives the
schema from it, the Studio builds the form from that schema. None of `parity`'s
screenshot or HTML checks can see the difference — `triager`'s editability and
CMS-legibility checks are where it gets caught, and this file is the ruler they
grade against.

Load this when porting or reviewing a section's `Props`, or when filing/fixing an
editability issue.

## The annotations

Source of truth: `NUMERIC_TAGS`, `BOOLEAN_TAGS` and the passthrough branch of
`@decocms/blocks-cli` `scripts/generate-schema.ts`, plus what the Studio form
actually dispatches on (`decocms/studio`
`apps/web/src/components/sections-editor/`).

| Tag | Effect |
|---|---|
| `@title` | Field label. Without it the Studio shows the raw camelCase identifier |
| `@description` | Help text under the label |
| `@format` | Picks the widget — table below |
| `@titleBy` | Which field labels each row of an array |
| `@default` | Default value; coerces `true`/`false`/`null`/number/JSON |
| `@options` | Inline enum (one JSON object per line), or a loader path with `@format dynamic-options` |
| `@minimum` / `@maximum` / `@minItems` / `@maxItems` / `@minLength` / `@maxLength` | Validated in the form |
| `@uniqueItems`, `@pattern`, `@placeholder`, `@examples`, `@deprecated`, `@readOnly` | Passed through |
| `@hide` | Stays in the schema, hidden from the form |
| `@ignore` | Dropped from the schema entirely |

Two coercion traps: numeric tags go through `Number(value)`; boolean tags
(`readOnly`, `writeOnly`, `deprecated`, `uniqueItems`, `ignore`) compare against
the literal string `"true"` — write `@uniqueItems true`, not a bare
`@uniqueItems`.

`@hide` vs `@ignore`: `@ignore` is skipped before the schema is written, so the
prop never existed for the Studio. `@hide` writes `hide: "true"` and the form
filters it out — the field stays in the schema and stays resolvable, which is the
legitimate form for a server-injected prop (see
`skills/knowledge/tanstack/responsive-device.md`).

## Widgets and formats

| Type alias | Emitted `format` | Widget |
|---|---|---|
| `ImageWidget` | `image-uri` | Image picker |
| `VideoWidget` | `video-uri` | Video upload / URL |
| `HTMLWidget` | `html` | Raw HTML editor |
| `RichText` | `rich-text` | Rich text with toolbar |
| `Color` | `color` | Colour picker |
| `Secret` | `password` | Masked field |
| `TextArea` | `textarea` | Multi-line plain text |
| `Code` | `code` | Code editor |
| `DateTimeWidget` | `date-time` | Date/time picker |

Formats with **no** type alias, reachable only through `@format`: `color-input`
(accepted alongside `color`), `rich-text-inline`, `markdown`, `date`, `datetime`,
`url`, `file-uri`, `icon-select`, `dynamic-options`, `location`, `map`.

Choosing a text widget, in order: `rich-text` when the editor needs bold or an
inline link — one field beats a text field plus a separate URL field; `textarea`
for plain running text; a bare `string` for one line; `html` only for markup
pasted from elsewhere.

A bare `string` where a widget exists is a defect, not a shortcut: a `videoSrc`
with no `@format` renders as a text box asking a merchant for a URL.

## `@titleBy` — one line, and the array stops being unusable

Every type used as a CMS array item needs it. Without it the Studio labels every
row `Item 1`, `Item 2`, `Item 3` and the editor opens each one to find out what
it is.

```ts
/** @titleBy label */
export interface FooterLink {
  /** @title Label */
  label: string;
  /** @title URL */
  href: string;
}
```

It also takes a mustache template with a nested path (`{{{image.desktop}}}`,
`Slide — {{{alt}}}`) for when no single field makes a good label.

This is the most common miss in a port, and the cheapest to fix.

## `@options` — a closed set instead of free text

Inline, one line per choice:

```ts
/**
 * @title Nível
 * @options { "label": "Avançado", "value": "avancado" }
 */
level: string;
```

Server-backed, so the editor picks a real catalog entity instead of typing an id:

```ts
/**
 * @title Produto
 * @format dynamic-options
 * @options site/loaders/lookProductOptions.ts
 */
product: string;
```

The loader receives `{ term }` and returns plain strings; the chosen string is
stored verbatim. Packing both halves into one string (`"<skuId> — <name>"`) and
parsing it back out is how you get a readable label and a usable id from one
field.

A plain string union (`type Align = 'left' | 'center'`) already renders as a
select — no tag needed. Prefer it over a free string whenever the values are
known; that is `triager` check 12's third bullet.

## Shapes that break the form

These are invisible to a diff and to a screenshot. They are the reason this file
exists.

**Two sibling fields with the same anonymous inline type share one Studio form
state.** Both emit an identical inline schema, so typing into the first mirrors
into the second. This shipped on live published content.

```ts
// BAD
collection?:  { collectionId: string } | { skuId: string };
collection2?: { collectionId: string } | { skuId: string };

// GOOD — a real array; each slot gets its own schema node, indexed by position
/** @titleBy label */
export interface Companion { /* … */ }
products?: Companion[];
```

Demote the old fields to `@hide @deprecated` rather than deleting them, so
existing decofiles keep resolving.

**Nest a one-to-many relation; never link it by a typed key.** If an item belongs
to exactly one group, the items array lives inside the group object. Two sibling
arrays joined by a key the editor types from memory fails three ways: no
autocomplete, a mismatched key makes the item vanish with no visible error, and
two arrays now need manual syncing.

**A resolved CMS array is `Array<T | null>`, not `T[]`.** A resolvable wrapped
around one element (a multivariate flag, typically) that matches no variant
leaves that slot `null` **without shrinking the array**; an editor can also save
an empty row. The generated type says `T[]`, it compiles clean, and it breaks in
production on the first `.map`. Compact once where the data enters the component,
before any `.map`/`.filter`/`.find`, with a helper that narrows the type — not
`.filter(Boolean)`, which leaves you casting and also eats authored `0`, `''` and
`false`. This matters most in a section that renders on every page: one hole in a
header takes down the whole site.

**The section must render sensibly with empty `Props`.** The Studio opens a new
block empty and immediately shows a preview. Declare `DEFAULT_*` constants for
what optional fields fall back to, rather than scattering `?? x` through the JSX.

**Variants: a discriminated union, not an enum plus dead fields.** The Studio
renders a variant selector and shows only the chosen variant's fields, instead of
an inert control sitting under every other choice. Tell variants apart
structurally at runtime (`'aspectRatio' in layout`) — no saved discriminant field
needed — give each member a `@title` in the editor's language, and keep the prop
optional so decofiles authored before the union keep rendering.

**Treat every free-text CMS field as untrusted input.** A text field inside a
variant is the one place TypeScript cannot help. Wrap parsing in `try`/`catch` at
the consumer: on a layout-level section or the home page, a bad value takes down
the whole page.

## Fields that should not exist

- **Dead fields** — a prop that reaches no DOM attribute is worse than a missing
  one: the editor sets it, nothing happens, and they conclude the CMS is broken.
  They accumulate when a shared type is reused for a narrower purpose (a `Cta`
  carrying `buttonStyle`/`hoverColor`/`showArrowIcon` on a section that only
  reads `url` and `text`). Verify a removal against the **generated schema**, not
  the `.tsx` diff.
- **Layout controls disguised as content.** A CMS field carries an editorial
  decision — which image, which text, which colour, how many items — not a card
  width in pixels. Test: remove it, fix one value in the component; does the
  editor lose a decision they actually need? If a dev-only escape hatch has to
  stay, suffix its `@title` with "(avançado)".
- **Scaffolding residue** — placeholder blocks with `visible: false`, lorem ipsum
  and `fakeimg.pl` URLs render nothing and clutter the form with sections the
  editor cannot tell apart from the real ones.

## Structure

- Past ~30–40 lines of `Props`, or two or more nested types, move types to a
  sibling `types.ts` — types only, no logic.
- More than ~8 top-level fields with no grouping reads as a wall of inputs.
- `@description` is help for the editor. Engineering notes, measurements and
  production URLs go in a `//` comment, which the generator never reads. One real
  section shipped twenty lines of typography measurements as a field's help text.
- Declaration order is form order: content before configuration.

## `@default` is the form's rule, not the stored value's

`@default` only pre-fills the editor. An entry saved without touching the field
is stored **without the key**, while the form still shows the toggle on. A
component that reads the prop as `if (item.display && …)` treats `undefined` as
off — so the editor sees "Mostrar" on, the page hides the item, and nothing in
the form explains why. A common shape: a few entries in a list lack the key while
the rest of the list has it, so the bug looks like one bad item, not a rule.
It is not a migration regression when the source reads it the same way; the
source simply never met an entry saved that way, or no one reported it.

- For a boolean declared `@default true`, only an explicit `false` turns it off:
  `display !== false`, not `display`. For `@default false` the mirror holds:
  `=== true`. Apply the rule at **every** read of the prop — the item filter, the
  "has children" test and any prefetch/derived list built from the same items. A
  fix at one read leaves the others disagreeing.
- Symptom to recognise: items saved in the CMS that do not show up, or a parent
  that renders as a plain link because its children all filtered out, while the
  admin shows them enabled. Likely: the same `x.flag &&` pattern repeats in
  sibling components (including ones no longer rendered); fix the live one and
  note the rest.
- Fix it in the component, not by editing the saved JSON: the next sync of the
  decofile restores the missing key.
- **Validate:** grep the saved blocks for entries of that type missing the key
  (`jq` for objects where `has("display") | not`); then fetch the page HTML and
  count the links/labels of exactly those entries — 0 before, ≥1 after. Keep one
  such entry as a test fixture; a fixture where every item sets the flag cannot
  catch this.

## Applies to every target, not just decofiles

The tags and the decofile plumbing are deco-specific. The **shapes** are not — a
FastStore CMS schema and a Zod-based section schema fail the same way on sibling
fields with one shared inline type, on a key-linked array, on a section that
renders blank with no content, and on a free string where a closed set belongs.
Grade a FastStore or TanStack target against the shapes even where the tag table
does not apply.

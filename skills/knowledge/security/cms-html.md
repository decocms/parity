# CMS-authored HTML is untrusted input

Load when a port converts `innerHTML` to `dangerouslySetInnerHTML`, when a
section renders a CMS `html` / `HTMLWidget` / rich-text field, or when building
JSON-LD from authored strings.

## The migration-shaped hole

`skills/knowledge/tanstack/jsx-migration.md` teaches `innerHTML` →
`dangerouslySetInnerHTML` as part of the Preact→React conversion. That conversion
is correct and unavoidable. What makes it dangerous here is that **the diff reads
like a rename**, so the one moment someone would have asked "where does this
string come from?" passes without the question being asked.

On a storefront the answer is usually: from a CMS field, typed by whoever has
admin access — not necessarily the person who wrote the section.

## Rules

1. **Allowlist, never blocklist.** Allow specific tags and specific attributes;
   reject everything else. A blocklist loses to the next encoding trick; an
   allowlist fails closed. Reject `href`/`src` values beginning `javascript:`.
2. **One sanitizer module, every sink.** If the source repo has one, port it
   before porting the components that use it. If it does not, the port is the
   moment to add one — a migration that carries an unsanitised sink forward has
   carried the defect forward.
3. **Prefer rendering rich text through components** over handing the string to
   `dangerouslySetInnerHTML` at all. The target state on the surveyed FastStore
   storefronts is that nearly every `dangerouslySetInnerHTML` holds a
   developer-authored constant or serialized JSON-LD.
4. **JSON-LD is a sink too.** A `<script type="application/ld+json">` assembled
   by concatenating authored strings is an injection point — a closing script tag
   inside an authored FAQ answer ends the block. Serialize with
   `JSON.stringify`, never interpolate raw.
5. **Dev-only routes still ship.** A design-system or preview page rendering
   unsanitised content is a route unless it is genuinely not deployed.
6. **CMS-authored `target="_blank"` gets `rel="noopener noreferrer"`.** Modern
   browsers imply `noopener`, so this is low severity — but the href comes from a
   field an editor controls, and it is one attribute.

## Filing it

Category `security` does not exist in the triager's current taxonomy; file these
as `category: "content"` with severity `high` when a CMS-fed sink is unsanitised
in cand, and name the file:line of the sink and the field that feeds it. If prod
sanitises and cand does not, that is a regression introduced by the migration and
should be called one.

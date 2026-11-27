---
name: source-figma
description: Source-side playbook for a Figma file (.fig) as the migration source. Load when `source.kind` is `figma` (intake `source.design`), for a new site from a design or a redesign. Covers import, reading the values Figma draws, tokens, CMS-block sections, assets and per-component approval.
---

# Source: Figma

There is no source code and, for a new site, no live site. The design is the specification, and
the node is the oracle: when a screenshot, a guess and `parity design inspect` disagree,
`inspect` wins. The target is always the one chosen in the intake; this file says how to read the
design, not what to build it in.

## Steps

1. **Import.** The launcher already imported `source.design.file` into `<target>/.parity/design/`.
   Check with `parity design pages --dir .parity`. Not there: `parity design import <file.fig> --dir .parity`.
   **A page for a site that already has a `.parity/` of its own** (a landing page designed for a
   store that is mid-migration or live): import and plan into a directory of the design's own,
   `--dir .parity/<name>` on every `parity design` / `parity plan` call, and commit none of it.
   `design plan` refuses to replace another source's plan for this reason.
2. **Plan.** New site (no live URL to capture): `parity design plan --dir .parity --target <target>`
   writes `migration-plan.json` (components, frames as pages with the components they instantiate)
   and `source-project.json`. When the design is one page, `--path /the-route` names its route (the
   default is the frame's layer name, which is rarely a route). A redesign has a prod URL:
   `reconcile` runs `parity migrate` as usual with `--source <target.dir> --source-kind figma`.
   **The plan's components are the file's component definitions** (header, button, icon). The
   sections of a page are often loose layers, not components, and are then in no list: add each
   section you will build with `parity plan add-component <Name> --page <path>`, so it has a row
   for a status, a reference and an audit.
3. **Read the values Figma draws.** Per frame, `parity design inspect <node>`: layout, colours
   through variables, baked font size, per-side borders, sizing hug/fixed. Never port from a
   screenshot or from stored properties alone. Rules and traps: `skills/knowledge/design/pixel-perfect.md`.
4. **Tokens.** `parity design tokens --json` (styles and resolved variables per mode) becomes the
   target's theme: colours, type scale, spacing, radii, shadows. Do it once, before any section,
   in the place the target keeps its tokens.
5. **Sections as CMS blocks.** Each plan component becomes a section whose editable content lives
   in the target's CMS, following the target's conventions (its playbook: section contract, props,
   block registration). The frame's texts are the initial CMS content: `parity design search --type TEXT --under <node>` lists them with node names (long
   texts are cut at 200 characters: `parity design inspect <node>` has the full string). Do not hardcode
   copy in the markup. Instance names in a frame say which component it uses; variants of a
   component set are props or variants of one section, not separate sections.
6. **Assets.** `parity design assets --out <dir>`: icons as SVG, images baked to the exact size
   and position at 2x, fonts rebuilt from the file. Serve them from the target's asset pipeline.
7. **Approve per component.** Tie each plan component to its node and judge it:
   `parity plan set-reference <Component> --design-node .parity/design/source.fig#<nodeId> --selector '<css of the built element>' --note "<why>"`,
   (`--selector` is required: a plan from a design has no selector of its own, and without one the
   audit cannot find the element), then `parity plan audit --cand <url> --only <Component>`. `identical` is the only pass;
   `differs` names the real error pixels (open `approve.png`); `inconclusive` is an instrument
   problem (selector, size, capture), fix that, it is not a pass. A whole frame:
   `parity design diff --frame <node> --cand <url>`.
   A section with no node of its own (loose layers) cannot be tied with `--design-node`; it is
   judged through the frame diff below.
8. **Read a frame diff by its explanation, not its percentage.** On `differs`, `design diff`
   prints (and writes under `aligned` in `result.json`) three things, in the order to act on them:
   - `offsets`: "y 160-928 sits 24px lower". Each run is ONE defect, a height or a margin above
     that y. Fix the first one and re-run: everything under it moves with it.
   - `with offsets compensated`: the verdict once displacement is taken out
     (`approve-aligned.png`). This is what is drawn wrong.
   - `layers holding that error`: design node ids ranked by error inside their box. Inspect the
     top ones (`parity design inspect <id>`) and compare with the built element.
   Do not write your own image comparison to "compensate the shift": that is this output, with
   the judge's edge tolerance. A page shorter than the frame is judged on the rows it has, so run
   it after every section, not only when the page is complete.
   The frame's own header and footer are in the picture. On a page that lives in an existing site
   they are the site's, and will rank as layers with error: say so in the report, and treat a
   header drawn differently (transparent over the hero, another height) as a decision for the
   owner, never as noise. A layer the design draws in a state (one tile in hover, one tab
   selected) also ranks: verify it by putting the candidate in that state.

## A new version of the file

The designer hands over an updated `.fig`. Nothing read from the old one can be trusted until
you know what moved.

1. `parity design import <new.fig> --dir <dir>`: the old file is kept as
   `design/source.prev.fig` and the import says how many frames changed.
2. `parity design changes --dir <dir> --json` (exit 1 = changes, 0 = none, **2 = nothing was
   compared**, which is not "no changes"). Per frame: the nodes added, removed and changed, with
   the value that moved (`position`, `size`, `text`, `image`, `style`) and each node's y.
3. Map each change to the section that draws it (by its y and its `top` layer) and requeue only
   those: `parity plan set-status <Section> pending --note "design updated: <what>"`. A removed
   node is work too (delete what was built for it). A node added on a reference frame (copy,
   hover content, a link) is content for the CMS, not a new section.
4. Re-export what changed (`parity design assets --node <id>` for a swapped image), rebuild those
   sections, and run the frame diff again. Leave the sections the file did not touch alone.
5. Record a `decision` event naming the new file and the count of changes, and list them in the
   PR body under "Design update".

## What the design cannot tell you

States and interactions (hover, menus, carousels), responsive behaviour beyond the frames given,
and real data. Each is a question or a recorded decision, not a guess; ask which frames are mobile.
A frame may use a font the production site does not have (see the fonts rule in the knowledge file).

## References

Load via explicit path:
- `skills/knowledge/design/pixel-perfect.md` — the rules that make a coded page equal its frame
- `skills/knowledge/cms/props.md` — shaping section props and editor forms

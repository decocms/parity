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
2. **Plan.** New site (no live URL to capture): `parity design plan --dir .parity --target <target>`
   writes `migration-plan.json` (components, frames as pages with the components they instantiate)
   and `source-project.json`. A redesign has a prod URL: `reconcile` runs `parity migrate` as usual
   with `--source <target.dir> --source-kind figma`.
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

## What the design cannot tell you

States and interactions (hover, menus, carousels), responsive behaviour beyond the frames given,
and real data. Each is a question or a recorded decision, not a guess; ask which frames are mobile.
A frame may use a font the production site does not have (see the fonts rule in the knowledge file).

## References

Load via explicit path:
- `skills/knowledge/design/pixel-perfect.md` — the rules that make a coded page equal its frame
- `skills/knowledge/cms/props.md` — shaping section props and editor forms

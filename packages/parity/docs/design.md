# `parity design` — a Figma file as the source of truth

A designer exports the file once (Figma: **File > Save local copy**, web or desktop) and parity
reads the `.fig` directly. No Figma account, API token or plugin; no native modules. Everything
below reads the same data Figma itself bakes into the file (glyph outlines, path geometry,
post-layout instance data), so the numbers are the ones Figma draws.

```
parity design import <file.fig> [--dir .parity] [--remote-publish]
parity design pages                       # pages and top-level frames (id, size)
parity design inspect <node>              # resolved tree, with the values Figma draws
parity design search <query> [--type T] [--under <node>]
parity design tokens [--json]             # styles + variables, resolved
parity design render <node> [--layer <name>] [--scale 2] [--area drawn|box] [--out f.png]
parity design assets [--out dir] [--node <id>] [--only icons,images,fonts]
parity design diff --frame <node> --cand <url> [--selector css] [--viewport WxH]
parity design changes [--prev old.fig] [--frame <node>...]   # what a newer file changed
parity design plan [--path /route] [--target <name>] [--force]
```

Every read command takes `--dir` (default `.parity`), `--file <path|id>` and `--json`.
`import` copies the file to `.parity/design/source.fig` and writes `.parity/design/index.json`
(pages, frames, components; a Section is a container, so the frames inside it, nested Sections
included, are listed in its place, as `pages` lists them); the other commands read that copy unless `--file` points elsewhere.
An import with no pages or frames fails (exit 1) instead of "succeeding" empty.
Importing a **newer file over an existing one** keeps the old one as `design/source.prev.fig`,
writes `design/changes.json` and says how many frames changed; importing the same bytes again
rotates nothing (see [A new version of the file](#a-new-version-of-the-file)).
`render` draws what Figma's export draws (`--area drawn`): a child that overflows a node that
does not clip (a badge above a card) is in the picture. `diff` and `plan audit` compare the
node's own box (`box`), because the candidate's element screenshot is its box too.

## Local and remote

One interface (`DesignProvider`, `src/design/provider.ts`) fronts two providers:

| | `local` | `remote` (`--remote`) |
| --- | --- | --- |
| Reads | the `.fig` on disk | a hosted figma-file MCP |
| Needs | the file | `--file <hosted id>` (or `PARITY_FIGMA_FILE`), `PARITY_FIGMA_MCP_TOKEN` |
| `inspect`, `assets` | yes | no (the server has no resolved-tree tool; exit 1) |

Remote config: `PARITY_FIGMA_MCP_URL` (default `https://sites-figma-file.deco.site/api/mcp`),
`PARITY_FIGMA_MCP_TOKEN`, `PARITY_FIGMA_TIMEOUT_MS` (per request, default 60000: a hosted server
that never answers fails instead of hanging); the first two may also live in `~/.parity-figma.env` as `KEY=value` lines
(environment wins). `PARITY_DESIGN_REMOTE=1` is the same as `--remote`. The client is a minimal
MCP JSON-RPC over Streamable HTTP (initialize, then `tools/call`; JSON and SSE replies). `import
--remote-publish` uploads the file with the server's own chunked protocol and prints the hosted
file id; the id is a hash of the document, so publishing twice is idempotent.

## What `inspect` shows, and why it exists

`inspect` prints the tree with instances expanded and overrides applied, using what Figma
**draws**, not what a stale property cache says:

- colours bound to a variable resolve through the variable; a variable's alpha replaces the
  paint's opacity (the cache mirrors it, so multiplying would apply it twice)
- the baked glyph size, flagged `(!prop=18)` when the node property disagrees
- borders per side (`T0/R0/B1/L0`), stroke alignment, radius per corner
- `U+2028` (shift+enter) shown as a line break; hug / fixed sizing; auto-layout gap and padding
- hidden layers are skipped

`render` rasterises with `@resvg/resvg-wasm` (initialised once per process). Frame strokes are
drawn before the children, INSIDE/OUTSIDE strokes are clipped to the shape (or its complement),
drop shadows are knocked out under the shape, and text is drawn from the glyph outlines in the
file, so no fonts are needed. `--layer` renders one named visible layer inside the node, for
icons inside instances, which have no id of their own.

## Assets

`assets` exports what a developer would otherwise export by hand:

- **icons**: vector layers and small vector-only frames as SVG (`icons/<name>.svg`). Two different
  glyphs with one name in a run get `<name>-2.svg`; a rerun overwrites the same files instead of
  numbering past the previous run's. `icons/manifest.json` records what each run wrote, per scope
  (`--node` id, or `*` for the whole file). A rerun deletes only icons the previous run of the same
  scope wrote and this one did not (a glyph removed from the design), unless another scope still
  lists them; with no manifest nothing is deleted. Files parity never wrote (`--out public`'s own
  icons) are never touched, and a `--node` run never removes another node's icons
- **images**: every image fill baked onto the element's device-pixel grid (`img/<name>.png`), so
  the browser draws it 1:1 and never resamples. One pass, exact-area box average when shrinking,
  nearest neighbour when enlarging, with the fractional position kept (resize-then-shift blurs).
  PNG and JPEG fills; tiled or rotated fills are reported as skipped
- **fonts**: one OTF per PostScript name (`fonts/<name>.otf`), built from the glyph outlines,
  advances, cap height and ascent in the file, with kerning measured from the glyph positions and
  written as a legacy `kern` table. For when the family you have is a different cut from the
  designer's (the file can hold several fonts under one name; `fontDigest` tells them apart and
  the most used wins). Each font is a subset: only the characters the design's text uses are in
  it, so other copy falls back to another face. It is for matching widths while porting, not for
  production, which must use the licensed font files. The real fix is still to ask for the designer's font file

Exit 2 when nothing was exported, so an empty run never reads as a pass.

## `diff` and the approval judge

`diff` renders the frame at `--scale` (default 2) and opens the candidate at a screen's viewport,
not the frame's full height: the frame's width when it is a screen width (a phone or desktop screen
height; the mobile device preset, UA and `isMobile`, below 768 px), 1440x900 otherwise; `--viewport`
overrides it. It screenshots the full page clipped to the frame's size (or `--selector`), at the same
device pixel ratio, composes the design render over the colour behind the candidate (the first
ancestor with a background colour, white when none), and runs the judge. A component frame that is
not a screen is compared with `--selector`. A render that lacks something the file does not carry
(an image fill not in the zip, text with no baked glyph data) is `inconclusive` and names it; it
is never judged. `plan audit` does the same for design nodes. `render`, `DESIGN_RENDER` and the
hub lower the scale so the longest side stays within 8000 px (4096 in the hub) and say the scale used.

| Exit | Verdict | Meaning |
| --- | --- | --- |
| 0 | `identical` | no real error pixel |
| 1 | `differs` | at least one real error pixel |
| 2 | `inconclusive` | nothing was compared: capture failed, sizes differ by more than 2 device px, an image is empty, the render is incomplete |

Artifacts go to `parity-output/design/<frame>/`: `design.png`, `cand.png`, `approve.png`
(design | candidate | heatmap, red = real error, yellow = accepted edge) and `result.json`.

### Why it differs: offsets and layers

A page is a stack of sections, and one section a few px taller pushes everything under it down.
The strict compare then paints the rest of the page red: a 26% error that localises nothing. So
when the verdict is `differs` (or `inconclusive` for a size mismatch), `diff` also explains it
(`src/design/align.ts`), in `result.json` under `aligned` and in the text output:

```
differs — 9332844 real error px of 35450880 compared (26.326%)
offsets: y 160-928 sits 24px lower; y 928-2176 sits 22px lower; …
with offsets compensated: differs — 9.987% real error over the first 6834px (approve-aligned.png)
layers holding that error:
  12:228  INSTANCE "header"  y=36  95.2% of its box
  12:174  FRAME "Group 87"  y=1673  78.4% of its box
```

- **offsets**: per 64 device px band, the vertical offset at which the candidate matches the
  design. Each run is ONE defect to fix (a height, a margin), not N million pixels. A band only
  takes a new offset when that removes most of the disagreement, and a flat band (a solid colour
  matches anywhere) inherits: a real error is never explained away as an offset.
- **with offsets compensated**: the judge again, the candidate re-rowed by those offsets
  (`approve-aligned.png`). What is still red is drawn wrong, not merely displaced. A candidate
  shorter than the frame is judged on the rows it has (`rowsCompared`), so a page built section
  by section gets a signal before its last section exists.
- **layers**: the judged node's direct children, ranked by the real error inside each one's box
  (a child covering most of the node is its background and is left out). A layer the design
  draws in a state (a hover tile, a selected tab) shows up here by design; so do the frame's
  header and footer when the page lives in an existing site that has its own.

None of it changes the verdict or the exit code: a displaced page still `differs`.

## A new version of the file

```
parity design import updated.fig        # keeps the old one as design/source.prev.fig
parity design changes [--json]          # exit 0 no changes · 1 changes · 2 nothing compared
```

Node ids survive a save, so the two files are joined by id and compared on the values Figma
draws, plus the image fill's content hash: a photo replaced by another of the same layer name and
size changes nothing else. Per frame, top to bottom:

```
12:150  Landing  21 changed, 0 added, 5 removed (of 110 nodes)
  changed image           12:192  ROUNDED_RECTANGLE "look-1"  y=3896
  changed position+image  12:208  ROUNDED_RECTANGLE "look-16"  y=5034
  removed                 12:222  TEXT "Corner bar"  y=4215
```

`fields` is any of `name`, `position`, `size`, `text`, `image`, `style`; `--json` carries the
before/after line of every node and its frame-relative box. Exit 2 when there is no earlier
version or the two files share no frame: "no changes" is only ever said about frames read on
both sides. A float that moves in its last digits on a re-save is not a change (values are
compared to a tenth of a px). Local only: the hosted server holds one version.

## Planning from a design

`parity design plan` writes `migration-plan.json` from the import. Its components are the file's
**component definitions** (header, button, icon), and its pages are the screen frames, with the
route read off the frame's name; `--path /route` sets it when the design is one page. A page drawn
as loose layers has sections that are in no component list: add each one with
`parity plan add-component <Name> --page <path> [--design-node <file>#<node> --selector <css>]`.
It refuses to replace the plan of another source (a landing page designed for a site that is
mid-migration): import and plan into a directory of its own, `--dir .parity/<name>`.

The judge (`src/design/approve.ts`) is edge-tolerant on purpose. Two rasterisers draw the same
outline with different antialiasing, so a byte-exact compare fails forever on text and curves;
what must never pass is a moved element, a wrong colour or a missing glyph. A differing pixel is:

- **real** in a flat area (no contrast around it in either image) when it differs by more than 6/255
- an **edge** when its colour lies between the colours found within 1 device px around the same
  spot in the other image (per channel, ±24; ±64 for 1px strokes where both sides are high
  contrast). That is what the same outline shifted by a fraction of a pixel produces
- **real** otherwise, when it differs by more than 24/255

At 2x, 1 device px is half a CSS px, so a 1 CSS px shift is real. A transparent design background
is composited on white before comparing. `src/design/shift.ts` explains a `differs`: it shifts
each element's box by up to ±2 device px and reports which elements a shift would fix, and which
way, without changing the verdict.

## Programmatic use

`src/design/` is the API for the rest of parity: `openDesign({local} | {remote})` returns a
`DesignProvider`; `approve(designPng, candPng, {texts?})` and `shiftCheck(...)` judge two PNGs;
`collectIcons`, `collectImages` + `bakeImage`, `buildFont` back `assets`.

## In a migration

A design is also a migration source (`kind: figma`, `src/migrate/sources/figma.ts`). `parity design
import` writes, beside `source.fig`, an `index.json` with the pages and frames, the components (a
variant `Prop=Value` is folded into its component set), the instance layer names used by each
frame, and token counts. The source adapter reads only that file, so it needs no decode:

- **detect**: `<dir>/design/source.fig`, i.e. only when `--source` is the `.parity` dir itself. A repo
  holding `.parity/design/source.fig` is a migration target staging its design, so the source hunt
  does not score it as a figma source; `--source <target> --source-kind figma` still reads it
  (inventory and readProject look in `<target>/.parity/design/` too)
- **inventory**: component sets and plain components; `scope: global` for header/footer/nav-like names
- **readProject**: frames become pages. Which frames: those listed in the intake's
  `source.design.frames` when it lists any (ids or names; a name picks every frame so named); otherwise only viewport-wide frames (320–1920 px common
  widths) on pages that are not working pages (drafts, QA, archive, prototype, cover… by name). A real
  file holds far more top-level frames than screens, and over-inclusion floods the plan with pages
  nobody builds. Frames of the same route at different viewports merge into one page: the viewport
  prefix of the name is dropped (`desktop/products/all` and `mobile/products/all` → `/products/all`);
  `Home` is `/`. Library components and component-set frames are never pages. Each page's sections
  are the instances it contains; the node id is in its `file` field. The notes say how many frames
  were read, how many pages they became and how many were left out, so an empty or short plan
  explains itself.

`parity design plan [--dir .parity] [--target <name>]` writes `migration-plan.json` from that read
(components, frames as pages with the components they instantiate) for a site with no live URL to
capture; decisions in an existing plan are kept.

`parity plan set-reference <component> --design-node <file.fig>#<nodeId> --note ...` ties a plan
component to a node, and `parity plan audit` judges the candidate's element against it with the
judge above (`against: "design"` in the recorded verification). The intake side is
`source.design` ([`cli.md`](./cli.md#parity-intake--the-answers-up-front)).

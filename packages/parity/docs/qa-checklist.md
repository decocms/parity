# `parity qa checklist` — what a person checks, in one place

A site's QA has two halves. Runs measure what a browser can (`parity run`, `sweep`,
`--scenario`). People check the rest:
- the features a client cares about;
- the third parties;
- where a form's data lands;
- what VoiceOver says;
- whether a link opened from WhatsApp lands on the product.

Until now that second half lived in spreadsheets and in a QA page hand-built per project. The
checklist puts it next to the first half, in `.parity/qa/checklist.json`. It works with or without
a migration, from the CLI or the cockpit.

```bash
parity qa checklist init --dir .parity --cand https://cand.example.com --prod https://www.example.com \
  --plp /roupas/camisetas --pdp /camiseta-x/p --search "/s?q=camiseta"
parity qa checklist list --dir .parity                  # by section, with the automated suggestion
parity qa checklist record page-pdp --dir .parity --status partial \
  --note "simulador de frete sem a aba retirar na loja" --evidence frete.png --side cand
parity qa checklist record feature-checkout --dir .parity --status done \
  --by "QA" --note "compra até o Pix em produção, pedido cancelado"
```

## Sections and items

| Section | Starting items |
| --- | --- |
| Páginas | home, PLP, PDP, busca, carrinho, 404 |
| Features | header, footer, minicart, login, regionalização, compra completa |
| Terceiros | tracking e tags, scripts de terceiros |
| Formulários | newsletter, fale conosco |
| Rotas e SEO | meta/canonical, redirects, sitemap e robots |
| Performance | Core Web Vitals, cache na borda |
| Segurança | revisão de segurança |
| Na virada (`cutover`) | none: added with `parity qa checklist add` |
| No aparelho | VoiceOver (PDP, menu), Modo Pouca Energia, 3G no iPhone, link no WhatsApp/Instagram/Facebook, Safari anônimo |

Each item can carry:
- the detail to look at, and a list;
- products to test it with;
- for a form, where the data lands in prod and in the candidate;
- the path it opens;
- photos or videos marked as prod, candidate or device.

`--sections device` starts with only some sections; a later `init` adds the rest.

## Rules

- **A person's verdict is never overwritten.** `init` adds the items a checklist lacks and leaves
  every existing one as it was. An invalid file is refused, never replaced.
- **Anything short of `done` says why.** `partial`, `fail` and `blocked` need `--note`.
- **An automated check only suggests.** An item `backedBy` checks (`page-404` ← `not-found-parity`,
  `seo-redirects` ← `redirects-parity` …) shows what the newest run of those checks said:
  - `ok` only when they all ran and passed;
  - `com achados` on any fail or warn;
  - `não medido` when none ran.
  The status stays what a person recorded.
- **One human record for go-live.** `feature-checkout` attests the `checkout` readiness item. When
  a QA profile ([qa-profiles.md](./qa-profiles.md)) marks `checkout` as needing a human
  attestation, a `done` on that item (with `--by` and `--note`) is that attestation, same as
  `parity qa attest checkout`.
- **Evidence** (png, jpg, webp, heic, mp4, mov; up to 20 MB) goes to `.parity/qa/evidence/`. Only
  files an item lists are ever served.
- **The device checklist of the previous version** (`qa/manual.json`) is read as the "No aparelho"
  section with every verdict kept, and written to `checklist.json` on the next change. The old
  file is never deleted.

## Go-live item `qa-checklist`

- **Opt-in:** absent until a checklist exists, so no migration or QA gains a blocker it never asked
  for.
- **Once started:**
  - `unknown` while anything is `todo`, `partial` or `blocked`;
  - `fail` on any failed item;
  - `pass` only when every item is `done`.
- **An empty checklist** is `unknown`.
- **Modes:** it appears in both the migration and the standalone (`qa.json`) readiness.

## Cutover items

Some things can only be verified while the site switches over: third-party tags on the real domain,
a health probe path, the canonical prefix. Note each one in the `cutover` section:

```bash
parity qa checklist add canonical-prefix --section cutover \
  --label "canonical and og:url use the public domain" --dir .parity
```

- They do **not** count for `parity readiness`, which shows them as a note. Counting them would keep a
  migration from ever reaching go-live.
- `parity readiness --cutover` judges them: exit 0 needs every one `done`. It is the gate for calling
  the migration done.
- `--cutover` also looks for go-live notes left in `migration.json` (`goLiveNotes` and similar keys),
  whatever the checklist holds. If there are any, or if the file cannot be read, the `cutover` item
  does not pass (`unknown`, or `fail` when a checklist item failed). Move every note here, then delete
  the key: moving some of them does not open the gate.
- With no cutover item and no such notes, the exit code does not change, and the text and `cutoverNote`
  in `--json` say that nothing was noted.
- A checklist with only cutover items does not start the `qa-checklist` item.
- An item with `"holds": false` only warns: `--cutover` names it while it is open, and it never holds the gate. With
  nothing left that holds, the `cutover` item is `unknown`, never a pass. An item with no `holds` holds, as before.

### The go-live list (hub)

In a run the hub conducts, the run loop writes the go-live list into this section by itself, before each of its
decisions (`src/hub/go-live-list.ts`). It adds one item for each of tag manager, purchase, forms, redirects, indexing,
speed, chat and small pixels that production has, as `inventory.json` read it, plus Deco Analytics in every migration, each with who does it (`who`) and what
proves it (`proof`). Production not read, or read in part, is "could not tell" (`known: false`): the item is there and
says so, never dropped as "has none". A migration already running gets the list at its next step: its plan is not
redone, and the hub changes only the fields it wrote (label, detail, `holds`, `who`, `proof`, `known`), never a status,
note or evidence. An item it no longer wants is dropped only while nobody touched it.

- **Which items hold go-live** is `GO_LIVE_HOLDS` in `src/qa/go-live-list.ts`: tag manager, purchase, forms, redirects,
  indexing, small pixels and Deco Analytics hold; speed and chat only warn. A change there applies at the run's next
  step.
- **Deco Analytics** is asked of every migration, whatever production has. A person registers the store in Studio, which
  gives the tag with its key; the proof is on the real address, because a preview's events are dropped.
- **The tag manager** is also a card of the run from its start (`golive-tag-manager`, `from: "go-live-list"`, on the
  plan's home page): install the container so that it loads only on the store's real address, never on localhost or a
  preview, so no test reaches the store's analytics. Before the switch, its proof is the host check in the code and no
  request to the tag manager on a deployed preview (the card's `verify`); after it, the tag seen loading. It is a task,
  not a reading, and changes no page's score.
- The go-live step is never `done` with no cutover item: an empty list is not ready.

## Cockpit

Cenários › **Checklist**:
- items by section, each with its progress and a filter by status;
- the automated suggestion beside each item;
- each item shows:
  - steps and expected result;
  - products to test;
  - where a form saves;
  - its evidence, labelled prod / candidate / device;
  - links to the candidate and the same page on prod.
- **Device items** add a QR code and "copy link to send in the app".
- **Record form:** result, a note when required, photos straight from the camera with the side
  they show. It is a cockpit write (`POST /api/qa/checklist/record`); on the hub the tab is
  read-only.

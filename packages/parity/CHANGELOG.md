# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

* **Porters and fixers can get typed tools in place of the command lines they repeat, as a pilot (#1225).** Off unless
  `"agentTools": true` in `migration.json`. On, every second dispatch has `PROBE`, `HEATMAP` and `DELIVER` (check, push,
  pull request), and `parity tools` and the hub show both halves side by side: calls, refusals, time and cost per
  dispatch, or "not enough data". An agent names a page of its task, an element and a viewport; addresses, folders and
  branch are the hub's, and nothing it set in its repository runs outside its shell. `parity preview up` and the commit
  stay in the shell. On a joined computer there is no `DELIVER`.
* **The store's own noise, on the screen.** "Loja atual" says how many pictures were equal when each page was opened
  twice, which parts change by themselves, which could not be compared, and the errors the store already has: what does
  not cost the new site points, and why.
* **A finding production has against itself no longer costs the new site points (#1264).** The recording holds two loads
  of production; now the checks other than the visual one are also run over them, offline, and what they find is kept
  in the recording's `prod-varies.json` (`findings`). A run against the recording sets the same finding on the same page
  aside and lists it with the reason (`report.json` `prodVaries.findings`). A worse one still counts: another console
  error, a larger layout shift, one more missing host, anything critical. A recording from before this sets nothing
  aside until the recording step measures it again.
* **The events a page pushes to `dataLayer` on load are recorded, compared and told to who ports (#1265).** A new site
  that pushed none of the names the store's container listens for scored 100. Each page capture of `run` now carries
  them (names and keys, never values), so a recording does too. The new check `datalayer-on-load` compares them page by
  page with the tags blocked and counts in the behaviour group: a missing event, missing keys, or a page view pushed
  twice. An event in only one of production's two recorded loads is not held against the candidate. The porter's brief
  lists them. A recording made before this has none: the check says so and is skipped; record production again.
* **The events a page pushes when a visitor acts on it are recorded, compared and told to who ports (#1265).** A page whose
  buy button pushed nothing was at 100. While production is recorded with the tags blocked, each page, already loaded and
  measured, is also acted on: a product clicked in a list; on a product page a variant chosen, the buy button pressed and
  the cart opened (15 s a page at most, and no other document is loaded: neither the checkout nor the product page). The
  measurement against that recording does the same on the candidate, only where production has an event, and the new check
  `datalayer-on-action` counts in the behaviour group. An action that could not be made on the candidate is inconclusive
  with the reason. The porter's brief names the action of each event. A recording made before this has none: record again.
* **Captures without the tag manager, and with the consent already given: `--block-tags`, `--consent`.** On `run`,
  `heatmap` and `section`, off by default. The new site loads the tag manager only on the real address, so production
  was measured with ads and widgets the candidate does not have. `--block-tags` aborts the container script on both
  sides; the checks of vendor requests then say "not measured", and `datalayer-diff` still compares what the store's own
  code pushes. `--consent cookie:<name>=<value>` or `storage:<name>=<value>` is set before any page script, and the
  banner is not clicked. `parity consent-detect --url <url>` finds that entry and proves it on fresh visitors.
* **The hub records production that way.** With the proven consent, or clicking the banner as before when none was
  found; what was found is `golden/consent.json`.
* **A comparison with `--golden` takes the recording's capture rules.** Before, a recording made with `--block-writes` or
  `--keep-consent` was refused unless they were repeated. An option the recording was not made with is still refused.
* **What 1% of a subscription's week is worth, measured and kept week by week.** Each agent credits its list price to the
  organization's account that ran it, and each reading of Anthropic says how far that account's week moved. "Uso de LLM"
  shows the US$ per 1%, each earlier week beside it, how much of a week this migration used, and R$ when the account's
  monthly price is filled in. Under 3 points measured it says so. Kept in `.week-values.json` of the account store.
* **Components are measured when their page is.** Only the verification of a whole round compared them, so many rounds in
  nearly every ported component still read "sem medição". After each measurement of a page, the hub now runs
  `parity plan audit` on that page's components that were never measured or changed since, beside the next step, for
  about 3 minutes at most. It gives facts only: a difference opens no round and holds no page. Skipped, stopped or
  failed, it is a `page-components` event with the reason (see `docs/hub.md`).
* **`parity plan audit --page <path>`, and production from `--golden`.** `--page` measures on one page and reads no other
  page of production. `--golden` now gives each component's production side, not only pages to scan. The command writes
  each verdict on the plan as it is at that moment, so it no longer undoes what page loops and people wrote meanwhile.
* **See any page of the new site, and the heatmap wherever two sides are shown.** Lado a lado starts a disposable server
  of the migration's branch when none is up ("Subir o site novo para ver"), opens the migration's site before a task's
  preview, no longer keeps a stopped one selected, and says when the page was not ported yet. "Ver e testar" and the
  photos on a card and at the end of a session have a Heatmap. Whoever opened "Ver e testar" is not refused by their own
  earlier look when the branch moves.
* **The scores of each page on the hub's home.** A migration whose pages were not all measured together showed only "—".
  Its card now lists the measured pages with Visual, Funcionamento and SEO beside their targets, the pages in hand first,
  and the overview draws the same instead of a line of text. A score of the previous recording says so. Páginas shows
  them in the list and on the page, and says when a page was not ported yet.
* **deco.chat works with a run the hub drives (#1256).** `retomar` starts the run as the overview's button does, with the
  same refusals, and says why when it does not. Free text says that nobody reads it there yet, and where to ask, instead
  of promising an answer that never came.
* **deco.chat is connected step by step (from #891).** Settings has a **deco.chat** tab: paste the room's link (the hub
  derives the address and the room), install the bot with the address shown, paste what deco.chat answered, test, and
  say who is mentioned in each migration. One line on top says *Conectado*, *Não testado*, *Incompleto* (which step),
  *Com erro* (in words) or *Desligado* (several organizations on one hub). With sign-in, steps 1 to 4 are the
  operator's and an admin of the organization sets the mentions of its own migrations. Changing the room starts new
  threads there and asks the open questions again. New values are tried at once, even when a post with the old ones was
  still on its way, and one question always fits in a post (see `docs/hub.md`).
* **Captures that do not write to the store: `--block-writes`, `--keep-consent`, `--browser-path` (#1242).** On `run`
  (and so `run --record`), `heatmap` and `section`, off by default. `--block-writes` stops requests that write before they
  leave the browser, on both sides, including a beacon sent when the page closes and a service worker's own requests;
  reads by POST (GraphQL queries, deco loader invokes, a VTEX shipping simulation) pass, and a POST it cannot tell is
  stopped, named, and makes a match inconclusive. It refuses the flows that exist to write, and `run` leaves the vitals
  out. `--keep-consent` never clicks the cookie banner. `--browser-path` uses that Chromium or gives `inconclusive`. The
  report's `captureOptions` lists the options and the requests stopped, by host and path; it is absent without them.
* **A heatmap over the side-by-side comparison (#1244, after #857).** The *Heatmap* toggle lays the newest measured
  diff of the page and device over the new site's pane, with a transparency slider; it follows the scroll and lets
  clicks through. It always says which measurement it is (when, the run, the percentage, the commit when the hub
  recorded it), says when the pane serves another commit, and says "Nada foi medido" rather than show an empty
  overlay. Behind it, `GET /api/heatmap?page=&viewport=`, which reads the file only by its basename inside that run's
  `screenshots/`. A reading taken with *Medir agora* now records the candidate's commit for every kind, not only
  scenarios (see `docs/hub.md`).
* **Record production again, from the hub.** When the recording in use is wrong (a cookie banner over the page) or the
  store changed, an admin clicks **Gravar a loja atual de novo**. Before the click it says what happens: a new recording
  is made beside the one in use, which is replaced only when the new one ends with at least the same pages; every page
  is measured again; no component is ported again and no decision is lost. It also says how long the last recording
  took. With a run going it is taken at the round's end, where no agent is at work. A recording that fails or has fewer
  pages leaves the old one, with the reason on the screen. Until a page is measured again its score says it is from the
  previous recording, and a page already ready becomes work again only if its new reading is below target.
  While it records, the screen says how many of its pictures it already has.
* **`parity deco field <file> <path>` reads or changes one field of a content block.** Agents wrote a script for it each
  time. A field the block does not have is refused with the fields it has, and only that value's bytes change: the file
  keeps its indentation, key order and escapes. Exit 2 writes nothing.
* **`parity css-trace` says which rule wins each property.** The rules are numbered in the order the cascade applies
  them, and `Wins:` (`winners` in `--json`) names, per property, the declaration that wins it. The element's `style`
  attribute is now read, after its rules. An ancestor's rule no longer wins a property the element itself declares,
  in `css-trace` and in `parity section`'s CSS source.
* **`parity open-states show <id>`: one recorded opening, as a port needs it.** A porter of a side menu read the
  recording's box tree and HTML with its own scripts and grepped every stylesheet for the classes it saw. This prints it
  once, from the recording alone: what opens and closes it, the panel against the viewport, an outline with sizes and
  only the styles that matter (equal siblings once, with a count), the links by level, and the recording's CSS for its
  classes, most-used first. Bounded, and it says what it left out. A porter's facts hold it for each opening of its row.

### Changed

* **Two equal error pages no longer pass a heatmap.** A viewport whose page answered 5xx on a side is never `identical`:
  the verdict is `inconclusive` with the side and the status, and the exit is 2 (it was 0). The hub's page loop and
  `parity plan audit` read those two, so equal HTTP 500 pages passed the gate. A difference on another viewport still
  exits 1, and a 404 page is compared as before.
* **`parity probe`, `parity preview up` and `parity heatmap` answer in one shape (#1225).** The first word is `same`,
  `different`, `could not judge` or `error`; then the command, its exit code and why, what differs, what was left out of
  the comparison, and (`probe`, `heatmap`) the file with the full result. `error` is a page or a tool that failed: two
  equal HTTP 500 pages are no longer called equal. One side only is `could not judge`. `preview up` compares nothing:
  it answers `serving`, `error` (the build or the call failed) or `could not judge` (nothing is served). Exit codes and
  the JSON fields stay; the JSON gains `answer`, and `failed` on a heatmap's side or viewport. The text of a heatmap has
  no colours and is bounded, and a refused `probe` is JSON only with `--json`.
* **The hub answers while it prepares a port, and sends far less with it.** A component's facts are made in a process
  of their own, a task for a joined computer carries its component's part of the capture and not all of it, and
  applying a plan redo reuses what its preview read while nothing it read from changed.
* **A run the hub conducts has a go-live list, with the tag manager a task from its start.** On a local candidate a
  missing tag manager could not be judged, so no card opened and a run could reach go-live with no analytics. The hub now
  writes into the QA checklist's cutover section the items production has (tag manager, purchase, forms, redirects,
  indexing, speed, chat, small pixels) and, in every migration, Deco Analytics, each with who does it and what proves it; production not read is "could not
  tell". The tag manager is a card, installed to load only on the store's real address. Speed and chat
  only warn; every other item holds go-live. The
  go-live screen shows the list apart from the scores, and an empty list is never ready. A running migration gets it at
  its next step.
* **An organization's Claude accounts stop before their real limit.** The safety margin of the plugin's hub, which only the
  machine's own pool had: with 10, an account passes the work on at 90% of its week or of its 5-hour session, by Anthropic's
  own reading. Set on the accounts screen, off (0) by default as before. An account's own share and the margin combine, the
  lower one applies; with every account inside it the run waits for the first one back.
* **The board says how much each card matters, on its face.** As the plugin's board did: a finding shows its severity
  ("Gravidade alta") and an owner's task its priority, in an icon and words, and the worst findings come first. A card
  nobody rated, a component to port included, shows nothing: an unrated finding no longer reads "Média".
* **Critical findings and tasks open "A fazer".** On a large plan they were after every component, behind "mais N".
  They now have their own group at the top; the rest keeps the run's order.
* **A cookie banner is out of the recording of production.** The pictures of `parity run` never accepted one, only
  `parity heatmap` did. They now do, after the first-visit probes, on both sides. "Aceitar e fechar" and its like in
  Portuguese, Spanish and English are found in a link or an input too, and in a notice that names only the privacy policy;
  "Fechar pedido", "Aceitar oferta" and a cart's "Fechar" are not clicked. A recording made before keeps its banner, and so
  does the candidate measured against it.
* **The sitemap waits for the pages not migrated yet.** Production's addresses missing on the candidate do not count while
  their page is `pending`, by the rule of the links: they are named with their number, never as a pass. One that belongs to
  no such page counts, and the final verification counts them all.
* **A page production has and the plan lacks is added to the plan.** A header or footer link that answers 404 on the
  candidate became a card, and nobody built the page. The run now adds it as `pending`, inside `routes.json`, and works it;
  rows already there, `skipped` included, are not touched.
* **Every Claude account shows its own limits.** Only the one in use did. Each subscription of the organization now shows its
  week and its 5-hour session as Anthropic measures them, with when each resets, read when the screen opens.
* **The hub lends its Claude account to the computers that work for it, again.** As the plugin's hub did: a joined computer
  needs no Claude login. Each agent task carries the account the hub chose for it, and a limit met there takes that
  account out for every machine. Only for the operator's own organization and the machines registered for it.
* **An organization's Claude accounts take turns, each within its own rules.** What the plugin's hub had for its pool works
  for the accounts that run migrations: a share of the 5-hour session and of the week, the hours it may work, pause, and
  the agents and models it is kept for. The share is judged by Anthropic's own reading of the account. At a usage limit
  the work goes on with the next account after a minute instead of waiting for the reset.
* **A page's score is three: visual, behaviour and SEO, each with its own target.** One average held a broken link to the
  same 95 as a font, and did not say where to act. `parity.target` is now the visual target; behaviour and SEO need 100. A
  page is ready when every group reaches its own, in the page loop, milestones, the closing verification and readiness, all
  by one function; a group nothing judged is "não medido" and never ready. Analytics, third parties, web vitals, cache and
  network volume are in no page's score. The screens show the average with the three beside it, and the triager is told each
  finding's group. Old reports and states are read as they are. Pages closed by the old average can come back to work.
* **`parity preview up` waits for its place by itself.** With the machine full it waits up to `--wait` seconds (60 by
  default), says so on one line and, with no place at the end, exits 2 with what to do. Agents wrote that loop by hand in
  some 150 commands of one run. `--no-wait` answers at once.
* **A page's score counts only its own links.** A link that fails because its page is still `pending` in the plan waits for
  that page: it is out of the score, gets no card, and is named in the report, the hub and the triager's brief. It counts as
  soon as the page is built, and in the final verification nothing waits. Dead header and footer links now cost the home,
  which they never did, and one that leads to a page the plan lacks is named as missing from the plan.
* **New check `link-destination`: a link that opens the wrong page.** Links are paired by name with production's, and a
  different destination is a defect whatever the state of the page. It also files header and footer links that are gone.

* **"Onde a migração está" says where the migration is.** Its ten bars were the ceiling of fix rounds and read as "3 of 10
  done". It now shows the big step, each group of pages with how many are ready, what is being done on every page in hand
  (score, problems solved) and what comes next; with nothing in hand, why, or that no record says. `GET /api/hub` and
  `RUN_OVERVIEW` carry it as `where`.
* **The hub works up to three pages side by side.** One page at a time left most of the run's agents idle while a single
  fix went on. The next page now starts while the run has an agent free. The limit of agents holds over every page,
  merges and measurements go one at a time, no merge changes the candidate another page is being read on, and a phase, a
  verification or a question waits until no page is in hand. The overview names every page being worked.

### Fixed

* **The `dataLayer` events of a visitor's actions: the review of #1277.** A slow page gets twice the wait before "pushes
  nothing" is said, and an action ends when the pushes stop, so the next one does not get them. An event pushed once on
  load and again by the action (a product view by a variant) is judged; only one that repeats by itself is not. A click
  whose events cannot be told from the next page's says so. `--block-writes` keeps every action but buying.
* **A page is measured again after production was recorded again, before anyone triages it.** The page loop did not
  count a new recording as a change: it sent the triager with the measurement made against the old one, and when nothing
  new was filed it stopped the page and asked a person.
* **What a triage leaves for a person to decide is the question on the screen.** It was only in the record, and the
  screen said "não achou o que corrigir". What production shows and the new site lacks is now a finding, not a question.

* **`plp-pagination` and `plp-sorting` read the same listing on both sides.** Each side looked for its own, so with none
  found on production the new site was judged alone: a store that ignores `?page=N` itself read as two criticals.
* **The hub answers while it compares a new recording with itself.** That comparison ran in the hub's own process, and
  each screen waited seconds for its data. It is now `parity golden measure <recording>`, in a process of its own.
* **The overview of a migration shows the scores of every page measured.** They were drawn only for a page an agent was
  working on, so a paused run read as never measured.
* **An endless carousel is photographed on its first real slide.** The pin went to translate 0, which is a copy of the
  last slide, and a store that fills a slide only once it was seen has that copy empty until a whole turn went by: one
  page differed from itself. Where the slides carry ARIA's `aria-roledescription="slide"` and the copies do not, the pin
  is the first that does.
* **The purchase journey reaches a category in a closed menu, and products of a store with no `<main>`.** With no visible
  category link, it reads the hidden ones of the header's menu (it only navigates to the address), those with
  sub-categories first. Product links ending in `/p` count anywhere outside header, nav and footer.
* **Two readings of one store agree on the slide of every carousel.** A store compared with itself two hours later was
  "different" because of its carousels. The pin to the first slide now reaches slick's React build, also while a strip
  that never rests is moving, and a shelf with dots goes back by its own first dot. An autoplay no longer runs between
  the pin and the photo. A recording made before this keeps the slides it had: record it again.
* **The side by side no longer changes a site that decides by its path.** In the hub's panes `location.pathname` was the
  hub's prefix, so a header that is transparent on the home only turned white after hydration and looked like a
  difference of the migration. With a `*.` compare address (the default on this machine) each site now has a host of
  its own and is served at its own paths, with its own cookies. With one fixed `--compare-url` host, and without any
  sign-in, the prefix stays (see `docs/hub.md`).
* **A component is "idêntico" or "difere" only when it was measured.** `plan verify` recorded the QA's verdict on a pull
  request as the component's: a header was "difere" for findings about another page, and a footer that still differed
  counted as identical. `plan verify` takes `--page`, the page the component was compared on; without it the verdict is
  a judgement, out of the progress numbers and of the `components` go-live item. Componentes and Páginas show the
  difference in % when there is one and the reason, and "Pronto" only for what was measured identical.
* **A component with a fractional height gets a verdict from the recording.** Production's cut rounded the height
  where the live side takes every pixel the box touches: one pixel apart, which was always `inconclusive`.
* **A porter's stylesheet facts follow the page's order**, not the order the downloads ended.
* **The hub's list of migrations says "Esperando você" or "Pausado" like the other screens**, not "Rodando" from the
  log's last event.
* **A visual fix is not refused for what its page already had.** Its heatmap now also reads the PR's base: what the PR
  added, or moved further from production, still refuses it; a 1px edge the base had too does not, and QA then says
  whether the card's own finding is gone. Before, a correct reorder came back twice for such an edge.
* **A commit that was refused is judged once.** When the fixer sent back changes nothing, the build, review and QA ran again
  on the same commit, four times on one PR. The hub now asks you once, with why it was refused and why nothing changed.
* **The deterministic check answers for a component the plan does not have.** A card often names an element, which is no row
  of the plan. The check now uses the selector in the card's finding, else compares the whole page with the PR's base. It
  refuses what the PR added there; a page left as it was is no pass: QA looks.
* **A task you send becomes work in a run the hub conducts.** It was only recorded. At the end of the round it is now a
  high-priority card on its page, with your text, selector, viewport and screenshot; an agent does it, and the reviewer and
  QA hold it to what you asked. One with no page the run can work comes back `deferred`, with what to do.
* **Raising the fix-round budget takes effect at once.** In such a run nobody applied it. It now lets go of the pages and of
  the round's verification that stopped for want of rounds.
* **A paused run with questions open can be resumed.** The overview only offered the answers, though the questions were of
  some pages and the rest could go on.
* **The hub signs in with a Claude account for the organization's migrations again.** The list that runs the migrations
  only took a pasted token; signing in and taking this computer's login had stayed with the machine's accounts, which run
  none. Both are in "Adicionar credencial" for the operator's own organization. Other organizations still use API keys.
* **`heatmap --selector --golden` no longer charges a component for what floated over it.** A cookie notice or a buy bar
  fixed to the screen is in production's recorded frame, drawn over the component, and no fix could reproduce it: a card
  came back twice and stopped for a person. Those areas are left out, named in the reason, and the candidate is photographed
  without its own. A difference beside them still fails; a clean rest is `inconclusive` when much was hidden.
* **Five findings that were the check's own, not the page's, cost nothing now.** They held good pages under 100. More links or
  buttons than production is recorded, and only what is missing counts; on a local candidate, widgets that scripts add to
  `<body>` after load (accessibility bar, cookie notice) are set apart and named; a banner count of 0 on a page too long to
  read to the end is not a count; a sort option we guessed that changes nothing is not judged without production; a console
  error production logs too, or a message of the browser itself, is reported only.
* **`parity heatmap` says its verdict and what differs first**, and the verdict again last: the text was cut with `head`
  or `tail`, and the verdict was only at the end. Nothing left the output; `--json` is the same.
* **`parity tools` no longer counts an answer as a failure.** `probe`, `heatmap` and the other comparisons exit 1 when they
  find a difference and 2 when they cannot judge: both have their own count now (`differs`, `inconclusive`), and failures
  that share nothing but the exit code are not grouped as one cause.
* **The command policy reads `cd "$TMPDIR"` and a loop over literal words.** Every value is checked as if it were written
  out; what cannot be proven is refused as before, now with the accepted form. A command that gives `$TMPDIR` another
  value, or goes through a link that leads out of it, was let through and is refused.
* **`out=$(parity preview up …)` is no longer refused as a server.**
* **A task's own preview no longer needs room twice.** One that runs is refreshed on a full machine (its old server goes
  first), and one that is slow to answer under load is reused, not built again.
* **QA answers when only the heights differ.** Two images of different sizes never compare, so a PR whose findings were
  all measured as fixed got `inconclusive` twice and the run asked a person. QA now measures the positions on prod, on the
  base and on the PR, and refuses only what moved further from prod.
* **One unknown word no longer loses a whole triage.** An agent that named an evidence's kind its own way ("log") had its
  file refused, every finding in it lost, and the run stopped with a question. The kind is now read from the path.

* **Checks no longer charge the candidate for what they could not read.** Each of these is now said as inconclusive, and the
  real defect beside it is still found. `html-structural-diff`: more `<script>` tags (they count the bundler, not the page).
  `banner-aspect-ratio`: no banner recognised on a side that plainly has large images. `meta-seo-parity`: a JSON-LD type
  that only prod's tag manager writes. `plp-pagination`: a candidate judged against a prod that did not answer.
* **`html-structural-diff` names the inputs, buttons and forms behind its count**, with the container each one is in.
* **A listing missing on the candidate is one finding**, not one per `?page=N` and one more from the header link.
* **`link-target-content` no longer counts the shapes of an inlined SVG sprite as cards.**
* **`picture-missing-dims` compares with every `<img>` of prod that has no dimensions**, not only those in a `<picture>`,
  and files under the `path::viewport` page like the other checks (the ids are the same).
* **A page is triaged on the measurement in hand.** A triage that had started before it still counted, and its drafts were
  held as already fixed: a real page kept its score for three rounds while fixes merged. The triage, its review and the
  filing now each start after what they answer for.
* **A merged card no longer hides what it did not fix.** `migration.json` says `todo` of every card, so the triager left
  new findings to cards that had merged. It and its reviewer are now told where each card stands, and file them again.
* **A check's count with no names becomes a card.** "3 of 8 missing" was held because it names no element; the card is
  now to find which ones and restore them.
* **What the triager leaves out is said.** Nobody read its `deferred` and `blocked`. Each filing now emits
  `findings-left-out` with what is new, and a linked page that answers 404 and is not in the plan becomes a card.
* **The hub runs the review its own merge asks for.** A content card's route has none, so the merge was refused ("there is no
  review verdict") and a person was asked to do it. What the merge requires is now part of every route it will merge.
* **The fix rounds are each page's.** The number was compared with the run's round, which grows with every page: on a
  site of 42 pages and 10 rounds, the first pages spent it and the others stopped with defects found and nobody to fix them.
* **A page that waits for an older question no longer asks a second one.** Run again for another page's answer, it ended on
  questions asked before, and the run read that as "stopped with no question" and asked a person to look at the log.
* **A step a person did by hand no longer stops the hub's merge.** Its verdict named no commit, so the merge was refused and
  asked for again. The question now records the commit it is about.
* **The overview no longer says "Nada precisa de você agora" before it has read the questions.** While the page loaded,
  a run with eight open ones read as quiet, and one deep in its pages as still being prepared.
* **A fix of a label or a head tag is not refused for how the section already looked.** One content card in the PR held
  all of it to production pixel by pixel, so three SEO fixes were sent back for a font the base branch had too.
* **A card's PR that conflicts goes back to its writer, not to a person.** Two fixes beside each other touch the same
  file, and the second asked somebody to resolve it. Now the fixer takes in what was merged and every gate judges again.
* **A merged batch's branches are deleted in one push.** They went one by one, some 40 of them at two seconds each, and
  nothing else of the run moved meanwhile.
* **A step that ended hours ago no longer reads "na fila".** The screens hold the newest 3000 events; in a long run the
  records of the first steps had left that window, and the overview listed the whole setup as still to come.
* **A joined computer keeps being given ports as a migration goes on.** Every port measured into one folder, which went
  along with each task: some dozens of components later it was over what a task may carry.
* **The pages of a store with no repository are composed from the components that were ported.** On a real run 26 of 42
  pages had no file, and two ports of one page both wrote it: 7 of 9 conflicts. Now a porter saves only its section's
  content, and the content step puts the sections on each page in the plan's order. It never changes what a page
  already has; what it cannot place is an open item.
* **A joined computer's agent gets every file its brief names.** One named in a list (`- <path>: what it holds`) was
  left behind with nothing said, so a porter there rebuilt by hand the facts the hub had made for it.
* **A component that conflicted no longer stops the others while it waits.** Its own checkout was another agent's, and
  until that one ended nothing landed and no agent started: on a real run, two to four at work with room for seven.
* **A migration with a total in dollars is not stopped by a second limit nobody set.** Porting had its own (US$ 80, 2400
  turns, 60 agents) and asked at it with the contract's total half spent. Now it applies only where there is no total,
  or where `budget.porting` says so.
* **An agent a pause stopped reads "interrompido", not "falhou".** Its task runs again by itself, and the sessions list
  showed it in red like one that broke.
* **A fix the reviewer asked for lands when it is in another of the component's files.** The landing wanted the
  component's own file in every port's commits, so a one-line fix beside it was refused and the porter paid again.
* **A page is done at 95 when nobody recorded another score.** No form and no contract ever wrote `parity.target`, so a
  run stopped at its first page to ask for it. The contract now shows the number.
* **A migration whose contract keeps its cards off Studio files them without it.** `parity qa file` always asked for a
  Studio login, so the navigation step, the round's verification and the hunt failed on a hub with none, with the
  findings in hand. They now go to the migration's own queue, and the JSON says `board: "queue"`.
* **A route no page links to asks nobody how it navigates.** On a real run 13 of 42 routes had no link on the pages
  opened, and the run waited for a person who had nothing to answer from. They load as any address does, with that
  reason on their row. An answer to the question that is left also resumes the run.
* **The navigation step serves the candidate it needs.** It runs before the first page, and nothing had served the
  migration branch yet: with no deploy of its own, a run stopped there with a question nobody could answer.
* **Agents start while a finished component lands.** The checks of one landing held every new agent, and with a joined
  computer busy they first waited for it: 5 minutes on a real run with two slots empty. A run
  with a ceiling of one still goes strictly in turn.
* **The hub answers while agents run.** Each screen read started `ps` and `git`, and every start stopped the whole hub:
  43% of its time on a real run, with pages that took up to 9 s. What they answer is now kept while it cannot change.
* **An agent on a joined computer is on the screen while it works.** Its events come back with its result, so the
  sessions and "Agentes agora" left it out until it ended. It is now listed with the computer it runs on.
* **The machine's limit and the forecast count the agents that run.** With six of six running, the settings said "6 de
  1 tarefa" and the overview forecast the rest "1 agente por vez", up to 27 hours.
* **An agent that reported is not held by a command it forgot.** Its session stayed open until the last background
  command ended, up to 30 minutes, and the component waited to land. The hub now closes it 30 s after the report.
* **Side menus, the minicart and filters are ported side by side.** What only opens on a click was held to the rule of
  the header and the footer, one at a time with nothing beside it, so a computer with room for five agents ran one.
* **Uncommitted files are the newest agent's, not every agent's.** The sessions screen repeated "19 arquivos não
  commitados" on each finished agent of a shared worktree while the next one worked there, and counted the empty files
  the agent's sandbox leaves.
* **On a Linux machine the porter tests its work again.** Claude Code's isolation there leaves `.git/worktrees` and
  `node_modules/.bin` read-only and ends every server with its command, so `parity preview up` failed and each port was
  handed over unmeasured. The hub now installs the packages before the agent starts, and `parity preview up` asks the
  hub to build and serve the commit. The empty files that isolation leaves (`package-lock.json`, `.yarnrc`) no longer
  reach a commit, and a file lock held on one side of it is no longer taken by the other.

### Added

* **The hub tests the buy button of a PR itself.** Every PR that touched a shelf or a product page waited for a person
  to click through it. The `checkout-test` step now runs the new `parity buy` on the PR's preview and on the candidate
  without it, on mobile and desktop, up to the cart: a PR that still adds the product passes, one that stopped goes
  back to its writer with the button's name, and what it cannot judge (out of stock, no button, both fail) is still
  asked, with what was seen. It never opens the checkout, and its answer says so.
* **A card says when its author did not test it, and shows a side menu open.** A component handed over without a
  measurement has a warning on its card and in its history. What only shows after a click (a side menu, the minicart)
  is photographed open on both sides: production's picture from the recording, the new site's from the same click.

* **What is recorded of the current store, while it is recorded.** The overview shows "Loja atual: N de M páginas
  gravadas" (the recording's row in the setup links to it): a small picture per page, desktop or phone, in the order
  they arrive, and the pages not recorded yet. A click opens the page with its picture and the sections the plan found
  on it, in order, each with its capture and "aparece em 12 páginas": what will be migrated. It reads the installed
  recording afterwards, and says when there is nothing yet and why. File names only, no capture JSON parsed; pictures
  are made small by a streaming PNG reader, one at a time, never a whole 20,000 px page decoded or sent
  (`GET /m/<id>/api/recorded`, `/page`, `/shot`, `/section`; see "Production, recorded once" in docs/hub.md).
* **What opens on a click is captured open, ported and compared.** A side menu, the minicart, the search panel, a
  mega menu, filters on a phone, a size guide and a modal were captured closed: an empty shell with no text and no
  link, and two closed shells compared as identical, so a ported side menu very different from the store's passed
  every check. `parity open-states record` opens each one in production once per viewport (found from what the
  markup declares and the store's own words; never a buy, a submit, a login or a link that leaves) and writes its
  HTML, box tree, picture, links in order, second levels and how it closes into the recording; the hub's golden
  step does it, and adds only that to a recording made before. The plan places each opening by a stated rule (the
  row that is the panel; a row of its own when it covers 40% of the viewport or holds 20 links; else part of the
  row that holds its trigger) and marks a row empty at load; the porter's capture carries the open state beside the
  closed one. `parity open-states compare` opens the same trigger on the candidate and compares contents, order,
  levels, box tree and close behaviour: inconclusive naming the side when it does not open on one, never equal when
  nothing was compared. The self check, QA and the page's gate use it (the gate blocks only an opening that was the
  same at its baseline), and the overview shows "O que abre com um clique" with the counts, the pictures closed and
  open, and what differs in plain words.
* **"Ferramentas dos agentes" opens on what the agents actually ran.** Each line of the panel (a parity command, a
  kind of hand work, a source of the text they read) opens on its newest calls: which agent, on which component, when,
  the first lines of the command (secrets redacted), and a link to that call in Sessões. Hand work is now named by what
  the script did: reading production (HTML, CSS, JS, images), measuring, or a script whose code was not read; writing
  the target's own file with `cat > src/…` is no longer counted as a hand-made script, and a `--help` read is not a use
  of the command. "Tarefa" replaces "despacho", and the count of commands nobody called is shown only once enough runs
  back it. `parity tools` and its `--json` still print no command text. The pane that opens a call in Sessões is
  titled "O passo deste link", true from Aprovações and from this panel.

* **A porter starts with the facts it used to rebuild by hand.** Two porters of one store spent about half of their
  turns on throwaway scripts that rebuilt the same things. The hub now makes them by code before the porter starts and
  names them in its brief under "Read these first": the component's markup at mobile AND desktop as a readable tree,
  production's CSS cut to its classes per media query with its `@font-face`, its links and labels as data, its images'
  intrinsic sizes, and where the store's published JS handles its form. From the recording when it holds the page,
  otherwise from the capture, and each file says which; stylesheets and scripts are downloaded once per migration and
  shared by every component. Bounded in bytes, count and time; a fact that could not be made says why (an unreachable
  stylesheet is named). On a large VTEX IO store, a carousel's 22,761 linked rules come down to 108 (11 KB), made in
  one second. See "Facts made before the porter starts" in
  docs/migrate.md.

* **The hub shows the spend against the run's ceiling, and an admin changes it there.** The overview and Uso de LLM
  say what the migration spent of `budget.maxUsd` at list price, a floor as a floor, running agents apart, an
  unreadable log as unreadable. "Mudar o teto" writes a new one before the run stops at it, and closes the question
  when it already had. Uso de LLM also names the organization's Claude credential that runs the migration, instead of
  saying the hub has no account.
* **The plan of a VTEX IO store is made of the sections it declares.** A large store was planned from the HTML of
  its pages: 23 rows, nine of them one header menu under other names, the product page with no gallery, price or buy
  button, while the inventory had read the store's own block tree. The capture now reads each page's declared
  sections and finds each one's element (the render runtime's wrapper, the block's `blockClass`, the header and
  footer by order); the plan gets one row per port (same component, and for a layout block the same structure of
  what it holds, whatever the store named it), the header and footer one row each with their declared pieces, and
  every section listed on its page with what it is (visual, hidden, head tag, tracker, unmatched). On the real store:
  75 rows from 146 declared sections, every one matched on both viewports. A deco page and a store with no declared
  sections are planned as before.
* **The plan is judged before anyone ports.** Each page records how much of it the rows hold (declared sections, and
  the share of its height per viewport). A page under 80% of its sections or 75% of its height stops the plan step
  with a question that names the pages and what is missing: redo the plan, continue as it is, or stop. The hub's
  overview shows the same judgement under "O plano".
* **`parity plan redo` and "Refazer o plano".** The rows of a running migration's plan are rebuilt from what is on
  disk (the recording of production, or a capture that read the declared sections), merged into the plan on record:
  what was ported or decided stays, pages keep their status and navigation, a guessed row nobody ported is folded
  into its section's row or left as `vanished` with its reason. What it would change is shown first; the hub's
  control is admin only and refused while agents work. Written from the recording, each row's capture is recorded at
  every viewport there, desktop included.
* **"Ver e testar": a finished component alive on the new site.** On Componentes and the board's card, a component
  with something built opens a full-screen view of the new site running at its commit (its own port branch before it
  lands, the batch's, then the migration's), interactive, beside the current store's through the hub's proxy or its
  recorded picture, at 390, 768, 1440 or any width, alone, side by side or overlaid. It is mounted by the target's
  bench route when it answers, fed the CMS block the port wrote, else shown on its page, walked to and outlined, and
  said so. One preview per migration: the build's step and time are shown, two people on one commit share it, it stops
  five minutes after the last look, asks `parity capacity`, waits for room when asked, and an agent that needs the room
  takes it back, said on screen. "Tem um problema" becomes the card's comment in the inbox with width and commit;
  "Está certo" approves nothing. Framed sandboxed on the panes' own origin only; its doors are admin-only.
* **The board shows the whole plan.** The browser hub's Quadro listed only the one component an agent was on, so a
  plan that mapped 200 tasks read as one. It now lists every step the run will take, in its order, from the routers'
  own code: setup, each component, the batch's review and merge, install and build, each page's measurement, QA, fixes
  and close, and go-live. "A fazer" is in the run's order with "próximo" on what the router runs next; a waiting card
  says what it waits for, a landed component what it misses, and each says which agent will do it. Grouped by page or
  by kind, filtered by kind of task, a count per lane and the tail collapsed. While porting runs, the overview says
  how many components are written and which one is being written now. The MCP App keeps its board. See "Board" in
  docs/hub.md.
* **The picture of each agent task's component, on its card.** When a porter or a fixer ends with a commit, the hub
  photographs the component on the new site at that commit (mobile and desktop) beside production's from the
  recording, keeps every attempt under `.parity/hub-shots/` with a `component-shot` event, and says why when there is
  no picture. The agent names its root in `PARITY_RESULT` (`component: {selector, page}`); without it the hub looks
  for it by name, then photographs the whole page and says so. The board's card shows the pair with a mobile/desktop
  switch, when, which agent and attempt, click to enlarge and the earlier attempts; the agent's session shows it too;
  "Fotografar agora" (admin) takes it for a component that landed before. The card's history now reads in plain
  Portuguese (raw lines under "Detalhes técnicos"), its status is "Em andamento" while an agent works, and Páginas /
  Tipo are left out when nothing is recorded.
* **A measurement asked again answers from what did not change.** Inside a migration, `.parity/measure-cache/` keeps
  production's cut of a component from the recording (`heatmap --golden --selector`: the recorded frame was decoded
  twice each call, half of the command's time), a whole `heatmap` viewport when the candidate is a hub preview at the
  same commit (only for the author's own run: QA, the reviewer and the hub's gate always measure the new site), and a
  clean `parity html` read of live production for 15 minutes. Keys name the recording, the commit, the page, viewport,
  selector, the options that change the answer and parity's build. A failed, incomplete or inconclusive measurement is
  never kept. Every reused answer says so and from when, on stderr and in `reused`; `--fresh` measures again. On a
  made-up 2.2 MB page, second call: the component heatmap 12.4 s → 4.8 s (0.9 s for a porter at the same preview
  commit), the whole page 62 s → 1.3 s for that porter, `html` 3.7 s → 0.8 s, the same findings byte for byte.
* **`parity heatmap` no longer reads an identical page's diff again.** Nothing differed, yet the diff image was
  decoded to find no region: 4 s on a long page, on the answer every fix loop waits for.
* **`parity probe` answers several questions in one call.** `--select` and `--page` repeat: every selector is read
  on the same load, and several pages share one browser. Agents looped the command over selectors, paying a process,
  a browser and a page load each (five selectors: 21.6 s in a loop, 4.2 s in one call, the same findings).
* **Pages are ported while production is still being recorded.** Porting and the green build no longer wait for the
  recording: a porter builds from the plan's capture. They start beside it where a computer has room (the hub's own,
  or a joined one); otherwise they wait, and the wait says so. What judges a page against production waits for the
  recording: a porter's self check says "not yet: production is being recorded", and leaving the green build waits for
  the recording's end (or the answer to its parked question), so no page gate runs on live production. The overview
  says both things at once.
* **A joined computer keeps one copy of production's recording.** A joined worker used to get the recording inside
  each task, held in memory on both ends and capped at 512 MB: a large store's recording passed it, and the agents on
  that computer read live production instead, which changes between two reads. The worker now downloads the recording
  once, when the hub's is another one, through a new door (`POST /m/<id>/api/worker/golden`) that streams it from disk,
  and gives each task a read-only view of its copy. A download that was cut is never used; a task without the
  recording reads live production as before, and `worker-golden-missing` says so in the migration's log. The copy goes
  when the worker leaves. Byte-equal images of one recording are stored once (hard links). Containers on the hub's
  own machine are unchanged. See "Workers that join" in docs/hub.md.
* **A question the run asks reads like a person wrote it.** The hub says what stopped (the step by its screen name),
  why in one sentence, what to do or that it is nothing of yours, and each answer by what it does ("Tentar de novo",
  "Parar a migração", which asks to confirm); one click answers a fixed option. A cause that is parity's own (out of
  memory, a crash with no message) is said so, with an update of parity as what usually solves it. The English
  question stays under "Detalhes técnicos". The same words on the overview, the chat bot, the alert webhook and the
  browser notification; a failed setup step says whether it will be tried again. Each park line carries `code` and
  `cause` (additive), and `QUESTIONS` returns `words`. See docs/hub.md.
* **Each computer has a mode and a maximum, changed while a migration runs (#1071).** Configurações → Máquinas shows
  every computer: what it has and has free, how many tasks it runs, how many more fit and what holds the number. "Uso
  compartilhado" (the default for the hub's own) keeps memory and processor for the person who works on it and takes
  no new work while they use more; "Só para migrações" (the default for a joined one) uses nearly all. A maximum is
  optional: with none the number follows the computer's size and what is free, no longer a fixed five, and the form no
  longer writes 3. `budget.maxParallel` still holds the hub's own computer until a person sets its mode. The header is
  the sum of the computers that serve the hub, names one that stopped answering, and says "sem folga" at any width when
  none has room. Registering a computer gives the two commands that join it. See "Workers that join" in docs/hub.md.
* **Each computer of a migration is a sandbox of its own (#1071).** With a second computer joined (`parity worker
  join`), one more agent starts when any computer that can take it has room, not only the hub's own, and goes to the
  one with more; the most at once is the sum of their ceilings, and the run's spending limits stay one for all. A
  worker says what it has free with every poll, and joins again by
  itself after the hub restarts or a tunnel drops. `--own-account` is accepted for the migrations of the hub's
  `--subscription-org` too, and for no other organization. A writer on a joined computer builds its preview there; a
  judge of a page the hub serves on its own loopback stays on the hub, where it used to be sent to a computer that
  could not open it. See "Workers that join" in docs/hub.md.
* **Configurações says which Claude account runs the organization's migrations.** Signed in, "Contas do Claude"
  opens with the credential in use now (and the next one if it is refused or expires), read the way the server
  picks it; for a subscription, its week and 5-hour session as Anthropic measured them, or "Ler agora", never an
  estimate. The machine's own accounts are apart, for who operates the hub, with what they serve. Credenciais says
  what its credentials are for first (they were said to be unused, which stopped being true), and its "not yet" last.
  The settings page no longer runs past a phone's edge. See docs/hub.md.
* **The header's machine says free or used, and of how much.** "RAM 7.7 GB livres", "CPU 40% de 12 núcleos",
  "disco 49 GB livres"; swap, when it alerts, "7.5 GB de 8.0 GB em uso". "RAM 2.3 GB" did not say which. At
  1280 px the three fit beside the menu; the route text gives way before the store's name.
* **The overview answers first, and no longer hides what a person uses.** Three questions on top ("Está rodando?",
  "O que me bloqueia?", "Quando termina?"), then the card with the setup steps (or the rounds' bar once they run),
  the numbers as tiles, the milestones and "Pronto para ir ao ar?", then "Quanto já foi feito" and the score and
  components over time. They were all behind "Detalhes". A tile or panel with nothing measured yet is left out; the
  go-live list is one closed line during the setup. The coverage item with no run read carries `code: "no-runs"`
  (additive), so its sentence with the paths stays behind "Ver o motivo técnico". See docs/hub.md.
* **The first screen, read as a person reads it.** While the store is prepared, the card says first whether it needs
  you, what runs now and what comes next. A setup step that ran more than once says so, with why the try before
  stopped and the time of every try ("2ª tentativa; a 1ª parou após 30 min porque passou do tempo · 38 min no
  total"), and a running count says how long is left at its own pace ("faltam cerca de 12 min"), never before 3
  items and a minute. **Apps da loja** opens with one line per group (own, platform, third parties: how many, what
  the hub suggests); only what differs from that, what a person decided and what needs a person stay in sight, the
  rest behind a closed "Ver os N apps". See docs/hub.md.
* **A setup step says what it does now, and what it found.** On a migration's first screen each step has a second
  line: "página 3 de 24 · /smartphones" while the plan captures, the page or sitemap the inventory reads, the capture
  the recording is at, the command an install or a build runs; once done, what it found ("733 rotas, 42 modelos de
  página, 140 seções"). A count is shown only when its total is known. See "What a setup step does now" in docs/hub.md.
* **Scenarios, tested from the hub and before go-live.** The Cenários screen has **Testar agora**: an admin picks the
  scenarios (every automated one by default, or one from its own row) and the page (the current milestone's, five at
  most), and the hub runs `parity run --only scenarios` into `.parity/readings/`, production live and both URLs from
  the record; ids are checked against the registry, and it is refused as any measure-now is. The screen reads those
  readings, newest first, with when, who and the commit when known, and shows each scenario as production and the new
  site side by side: igual, diferente (the findings), não deu para julgar (why) or não rodado. The hub also runs the
  automated scenarios once before go-live, as a go-live source whose findings become cards. A device-only scenario,
  `inapp-instagram-app`, is the real Instagram app on a phone: the emulated in-app scenarios reproduce the user agent
  and tracking parameters, not the app's webview. See "Cenários" in docs/hub.md.
* **Measure now, from the hub (#907).** An admin asks, on the migration's first screen, for a parity run of one page
  or of the current milestone (the page loop's own measurement) or for the cache probe of the candidate. It is a
  reading: its run goes to `.parity/readings/`, where nothing that scores looks, it writes two events with who asked
  and nothing else, it is refused with the reason while a page loop holds a page or the machine has no room, and it
  can be stopped. The result shows when, the score, the findings and the report; a run that could not judge says so.
  See "Measuring on demand" in docs/hub.md.
* **The source's changes, on demand, mid-run (#907).** An admin asks in the hub (**Trazer mudanças da origem**, beside
  "Medir agora") for what the source repository shipped since the cut. The go-live's drift reading turns each changed
  component into a card on its page, and the next round works those pages, a page already done included. The ask is
  an event, read once: at once with no run going, at the round's end while one goes (the run stays the one writer of
  cards and state), and again after a restart. The pre-go-live reading files none of it twice. Exit 2 reads as "could
  not tell", a live-only source is not offered the control, and `source.snapshot` is never written. See "Bringing the
  source's changes in mid-run" in docs/hub.md.
* **A guide from the 0.x plugin to 1.0 (#907).** `docs/moving-to-1.0.md`: where each `/parity:*` command went,
  how to continue a migration the plugin started in the hub, installing the hub from npm, and what was dropped. The
  message a 1.x CLI gives a 0.x plugin links it.
* **A joined worker's times are in the run's record (#1071, #1072).** The hub writes each task's wait in the queue for a
  worker (`wait:worker`, from the offer to its start, with what held it when it knows: `busy`, `no-browser`,
  `no-role`, `no-account`), and keeps the checkout, install and command spans the worker sends back, under its task
  and worker. Those come from another machine: only known kinds with a duration, at most 16, never free text, placed
  inside the task's own span by the hub's clock, cut to the time the hub saw; what was not kept is counted
  (`worker-task {spans, spansRefused}`). `parity cost` and the migration's "Custo e tempo" panel say the wait apart
  from the work, per worker; a log without it reads "not recorded", never zero. See docs/hub.md, "Adding a container".
* **The hub operator's own organization may work on a Claude subscription, with sign-in (#908).** `--subscription-org
  <id>` names it; every other organization still needs an API key. Checked when the credential is added and at each use.
* **`parity lesson repeats`: what finished migrations repeat, read together (#1073).** Groups the failures and the
  review/QA defects of several `.parity/` folders by signature or gate rule, says in how many migrations, cards and
  dispatches with pointers to the record, links each to the card whose change carried it when the record does, and
  says which gap it is from recorded facts only (`no-knowledge`, `not-loaded`, `loaded`, or `unknown`; reads come
  from steps ledgers, lesson deliveries and the plugin's `ref-read` inside the failing dispatch's window, and coverage
  from knowledge files, `INDEX.md`'s quoted cues and earlier lessons), and for a defect the one earlier card whose PR
  changed its file, else "not known". `--drafts` writes a scrubbed draft lesson per group for a person. Read-only, no model call.
  See docs/lessons.md.

### Changed

* **The checks of a recording run in a sixth of the time, with the same result (#908).** On a store whose pages are
  some ten million characters, mostly inline scripts, the checks of 42 pages × 2 viewports took 23.5 minutes and now
  take under 4, at a lower memory peak. The HTML parser no longer reads a large inline script one character at a time
  (the same tree, checked against the old parse), a page's DOM snapshot and JSON-LD are read once and shared by the
  checks that ask for them, and the guard that skips pages with no HTML no longer unpacks every page to ask.
* **Production is recorded beside the rest of the setup (#908).** The recording (`golden`), 20 minutes or more on a
  large store, no longer holds up the template, the conventions, the workflows, the transpiler and the scaffold: none
  of them reads it, and porting, the green build and everything after still wait for its end. The transpiler's install
  and the scaffold's build start beside it only when the machine has room, else after it, and say so. See "Production,
  recorded once" in docs/hub.md.

### Fixed

* **A paused step is no failure.** A pause by a person, or the hub stopping, ended the running step as failed ("exit
  null"): after one real failure and one pause the run asked "failed 2 times in a row", and the step said "o processo
  do parity caiu". The run loop now writes `run-step-paused` after such a try's end, for every step it starts; the
  router does not count it toward two in a row, and the setup says "a 1ª foi pausada após 10 min".
* **Joining a second computer, said for a person.** The join commands name the migration that is running, not the
  first of the list; a computer's "visto" is "há 3 min", not a UTC date; a refused `parity worker join` adds the usual
  causes and the way out under the hub's unchanged refusal; and a joined computer with no task says when the reason is
  that the current steps run on the hub's computer ("a preparação roda no computador do hub"), read from the log, not
  the phase, while the hub's own says what it works on.

* **What the first resume of a large store showed.** A header or footer only one page has is that page's row: it was
  planned as the store's shell, ported alone before everything else, and named like the real one on the board (a
  second one now reads "Cabeçalho 2"). The overview's "N of M written" line no longer stays behind after the last
  event before a long wait. A gate that cannot run because the machine lacks a program (`yarn`) says so in the
  question, instead of only under the technical details.
* **The recording says when it is checking.** Its screen stood at "captura 167 de 168" for the minutes the checks took,
  which read as stuck. The step now turns to "conferindo as fotos: 12 de 57 verificações" at once.
* **A joined computer's late answer is always on record.** One that woke after its lease ended, and answered while it
  was joining again, sent the answer with no id: the hub refused it unread and the migration's log did not say so.
* **Resuming a migration in the hub, said for a person.** "Tentar de novo" (and "Já fiz", "Já fiz o merge",
  "Entendi", "Aceitar a rodada e seguir") on the question a run stopped on now starts the run again, by the same route
  and checks as "Retomar", for someone who may start it; a refused start is said on the card, and no start happens
  for a stop or while another question still holds the run (`ANSWER_QUESTION` returns `goOn`, additive). A paused run
  no longer shows a green dot, "Retomar é com você" has its button, and "Esperando você" no longer says "nada precisa
  de você" over it. The migration list says the phase and the silence in Portuguese, hides a round that does not
  exist, and reads a migration with an open question as waiting for you. A step's total, and "tempo corrido" against
  "trabalhando", no longer count the time the run stood waiting for an answer (`parity time` paints the gap between
  a `run-loop-end` and the next start as a stop). A site opened from the hub says in its tab's title which one it is
  ("Site atual ·", "Site novo ·"), and "Ver site" says when there is no new site yet. The recording of the store says
  which of its five parts it is in, and counts photos.

* **The preview of a deco Next target whose build generates its content first.** The template's build script is
  `yarn generate && next build --webpack`, and the hub only accepted a script that starts with `next build`. Every
  preview was refused, so the agents that port and fix never saw, measured or photographed their own component.
* **A joined computer gets the work of a large store (#1071).** A page's brief carries the store's capture, which is
  80 MB on a store with 42 templates, over the 64 MB a task could take: every task stayed on the hub's own computer. The
  cap is 256 MB. And its copy of the recording is no longer thrown away, about once in six, for the padding that Linux's
  `tar` leaves unread.
* **The recording of a large store is no longer killed at 30 minutes.** `parity run` was given time for its pages, but
  the hub's own process limit stayed at 30 minutes and stopped it with everything captured, on each try. Both now
  follow the pages asked for, for every `parity run` the hub starts, and a step that ran out of time says so instead of
  showing the last progress line.
* **A computer registered on the Máquinas screen of a hub with sign-in can join (#1071).** The screen sent only the
  name, so the credential had no organization and every migration refused it ("a valid machine credential for this
  migration is required"). It now belongs to the organization of the person who registers it.
* **Time in a run-loop step is work.** "Custo e tempo" and `parity time` read a plan that captured routes for 30
  minutes as "30min parada": a step writes nothing between its start and its end, and a silence over 30 minutes was
  an `unknown` stop. A step from its `run-step-start` to its end is now work; a named stop inside it (a usage limit)
  is still a stop, and a step its loop never ended covers nothing after the loop went away.
* **A live run no longer reads as dead to a hub started in another language.** A lock's process start time came from
  `ps -o lstart=`, which names the day and month in the caller's locale: the hub judged the run dead and offered to
  start it again. `ps` now runs with `LC_ALL=C`; a lock written before, in another locale, is matched on its numbers
  (day, time, year), so a run already going when the hub updates is not taken for dead.
* **Third parties are what a page loads.** The inventory listed as "serviço de terceiro, reaproveitar" addresses an
  inline script only mentions: a link in a comment, a documentation page in a warning, a monitoring library's
  placeholder host, a page a script navigates to, and the store's own support site under another suffix. It now keeps
  `<script>`, `<iframe>` and `<img>` sources and an inline address only when the script loads it (a file it fetches,
  an address it gives `src`/`url`/`fetch`, or the start of one it builds); a domain with the store's own name is never
  a third party. An inventory written before keeps its rows until the next crawl.
* **Empty screens give the right advice.** Lado a lado told the person to run `bun run dev` by hand; the hub makes the
  previews. Quadro, Tarefas and Lado a lado now say what will appear, after which step, and the step the run is on
  now. Tarefas no longer says "o orquestrador decide quando" in a run that has no orchestrator.
* **Uso de LLM answers a person first.** It opened on file names and `PARITY_PRICES`. It now leads with the
  migration's total (the same number as "Custo e tempo"), what was paid apart by key, what is list price and not a
  bill on a subscription, who used the most, and the Claude accounts' own reading when the hub has it. The
  technical tables are under a closed disclosure.
* **Atividade and a session's events speak Portuguese.** They showed `run-step-start golden`, `state-set
  provenance`, `target-repo-end`, English counts, run ids as the agent and empty Alvo/Resultado columns. Every event
  type the repo emits now has words (a test fails on one without), each step's end has a result, a failure shows as
  one with its reason, the hub's own parts read as "o hub", and state writes are behind "incluir ruído".
* **An agent's task reads as a task.** Sessões showed the start of the agent's prompt ("task: full-discovery ##
  Discovery Your task is…"). It now says what the agent does and on which component or page; the prompt is one
  click away.
* **"terminou · 47 min" read as how long a session took.** It was the time since it ended (it took 20 s). Sessões
  now says both: "levou 20 s · terminou há 47 min".
* **Sessões opens on an agent, and the migration reads as itself.** It opened on an empty "orchestrator" that said it
  had not dispatched any agent, with one already finished in the list. In a run the hub drives, that entry is now
  "A migração", showing the step it is on and the steps done, in the overview's words; the screen opens on the
  running agent, or the last one. No "phase: reconcile".
* **"3 erros" on a session that did its job.** A tool the agent's policy does not grant, a helper it may not call,
  or a file that does not exist was counted as an error, in red, on sessions that ended well. Sessões now says each
  in a sentence ("Tentou usar Bash, que este agente não tem; seguiu sem ele.") and counts them as "tentativas sem
  efeito"; only what failed is an error. A session that failed reads "falhou", with what stopped it.
* **A message in Sessões is answered, or refused before it is sent.** A question to an agent that had ended, or to
  "the orchestrator" of a run the hub drives, used to sit in `inbox.jsonl` forever while the screen said "aguardando
  a sessão". Now a running hub dispatch gets the message after its next tool call and answers in its conversation;
  anything else is answered by the hub's chat, given the session's steps, and the answer is shown under the
  question. When the chat cannot answer (off, no admin token, several organizations), the box says so before
  anything is written. Messages nobody read show "sem resposta", with "Perguntar ao chat do hub". `parity task add
  --to` and `TASK_ADD` refuse a message nobody would read.
* **Two ports in parallel no longer conflict on the target's registry files (#1078).** On `faststore-deco-file` and
  `tanstack-deco` every port adds an import and an entry to the same files and regenerates `.deco/schema.gen.json`,
  so nearly every pair of parallel ports ended as a conflict and was ported again. A target now declares those files
  (`landing` in `src/migrate/targets/index.ts`), and porting lands both sides by code: the additions of each side are
  kept (the same import or key once), and the generated file is made again on the merged tree by the target's
  generator, in the gates' own task, then committed with the landing. A side that changed a line there, any other
  conflict, or a generator that fails is still a conflict or a refusal with its reason. See "Two ports on one
  registry" in docs/migrate.md.

* **An optimize run counts the pages nobody measured after a kept round too (#1069).** A round leaves out a page the
  baseline could not measure, so it vanished from the count and the target read as reached. When only such pages are
  missing, the run stops as `inconclusive` and names them, in place of spending rounds on pages at the target.
- **Recording a large store no longer runs out of memory.** A run kept the full HTML of every page as text to its
  end: a store with about 10 million characters per page passed the 4 GB a process may have at 42 pages, after 27
  minutes and with nothing saved. Pages, their box trees and the large answers the checks asked for are held
  compressed and opened when a check reads them, and a recording keeps them as files instead of one JSON, which for
  that store was longer than a string may be (format 2; format 1 is still read). A step that dies this way says "the process
  ran out of memory" instead of the last lines of a stack trace.
- **hub:** a card for a change of the source carries the change itself (`.parity/qa/drift/*.patch`). An agent in a container gets the source at the migration's cut, without history, and could not run the card's `git diff` (#907, #1071).
* **A joined worker runs a command that writes, and its commits come back (#1071).** A command task reached a joined
  worker with the code bundle itself as its remote, which has no default branch: a task that writes failed before it
  started, whatever the command. It now gets a repository it can push to, as an agent does, and the hub lands its
  branch.
* **A container of the worker image joins a migration (#1071).** `parity worker join` runs as the image's command, the
  machine credential and an own account as mounted files, never variables (`docker inspect` prints those). Stopped,
  it waits at most 5 s for the hub to take its task back, inside Docker's 10 s grace. `docs/hub.md`, "Adding a
  container", says how; `tests/hub/worker-join.docker.test.ts` proves it with containers on a network of their own.
* **A machine with little free memory no longer holds the porting forever, saying nothing (#908).** The hub asked
  `parity capacity` before the first agent too: on a 16 GB laptop with other programs open it waited for room that no
  task of its own would ever free. The first agent, and the first task's preview, start without asking, as the page
  loop's already did; the check decides only whether another one goes beside them.
* **A hub killed in the middle of a run is taken over at once, and the run goes on (#908).** A killed hub's page lease
  kept the next one waiting 90 s, saying nothing; its agents and `parity` children went on running beside the new
  ones; a line of `questions.jsonl` cut by the kill stopped the next start, and one of `events.jsonl` swallowed the
  next event; a kill while the plan was written left half a plan; one between the two renames of production's
  recording left none; and an agent it had running cost nothing in `budget.maxUsd`. Each is fixed at its root, and a
  laptop that slept no longer has its own page or running agent taken for a dead one's. See docs/hub.md, "A hub
  killed".
* **A target that only holds parity's own settings is empty (#908).** `.parityignore` and `.parityrc.json` read as code:
  the hub refused to copy the source into such a repository, or adopted it and never copied the template.
* **A round's verification runs the login and the checkout its readiness judges (#908).** The closing run measured
  `purchase-journey,plp,pdp,search` only, while readiness judged `login` and `checkout` from it: a round over the
  whole site (or a milestone that names them) read both "never ran" every round, and could only end unknown and park,
  however good its pages were. The closing run now also runs them (unless their capability is off).
* **Go-live no longer asks to turn GitHub Actions back on when the owner kept them on at repo-setup (#908).** The
  question asked again what the owner had answered, on a premise that was false.
* **The run's details say what happened in Portuguese (#908).** The activity table, the round cards, the phase names
  and the reasons a run stopped showed the log's own identifiers (`loop-stop`, `fix-round-budget`, `phase → fix`); they
  are words now, and an event, phase or reason the hub has no word for shows its raw name, never a blank. The pages
  screen says on its own line where production changes by itself, and the page's sheet says it too. At 390 px the
  activity table drops the agent column for a line under the event, and a panel's title no longer wraps one letter
  per line beside its controls.
* **"Detalhes" reads for someone who does not know the code (#908).** The go-live list said reasons with command
  and file names in them ("parity.target não está no estado da migração", "(parity site-index)"); it says them in
  plain words now, by a stable `code` the readiness item gains (additive), with the sentence under "Ver o motivo
  técnico". Capabilities have Portuguese names (the key in the tooltip), their defaults say why by a `reasonCode`, and
  the note that said "nada é desligado, mesmo o que aparece desligado" now says what is true: the list does not apply
  until a decision is saved, and the chip says "desliga ao salvar". A contract value nobody set reads "não definido";
  its origin reads "salvo na migração" or "valor padrão". A milestone says "1 bloqueando", as the go-live list does;
  the loop's centre says "páginas · rodada 3 de 10"; the activity table drops a line that only repeated the event's name.
* **Every reader of a page's difference knows where production varies by itself (#908).** Only `parity run --golden`
  and the briefs used it. Now, by the same rule (`varyingRegionOf`): the author's own check, `heatmap --golden`, no
  longer lists another image of a rotating banner as work to correct (it is under the viewport's
  `prodVaries.setAside`, with its region; a component's finding is placed in the page first, so one that reaches past
  the region stays, and a viewport left with only those is `inconclusive`, never `identical`); `parity replay` of a
  `run --golden --record` recording sets aside what the run set aside and says so (the recording keeps the golden's
  reading); and the triager is no longer handed what the run set aside as issues to card: it is told how many, and
  gets `production_varies:` like the fixer. A wrong size, a missing element, anything critical and every finding of
  an unsteady or unchecked page still count everywhere.

* **A VTEX IO store seen only from outside: the header, the footer and every row reach the content (#908).** The
  content step wrote no header and no footer decofile for a real store: Store Framework serialises them in the slots
  around the page (`$before_header.full`, `$after_footer`), which the capture drops, and the step read them as rows of
  the page. It now reads them there, and a link a desktop and a mobile menu both hold is written once. A row that gives
  no section and said nothing (a third party's widget with no text of its own) is now an item of `content-open.json`
  naming it, not a block that vanished; and that file keeps what an earlier slice's run recorded about its pages, where
  each slice's run used to rewrite it with its own pages only. A porter is now told the app a component comes from, and
  its decision, also when the DOM named the row (`reviews`) and not its block: the CSS handles of its captured markup
  (`<vendor>-<app>-<major>-x-…`) name the app.
  A row that only holds the app's widget is told so, and is still built when the app is left out; a row
  the app drew whole is skipped then.
* **QA lists every defect in one pass, and the fixer reads the whole of each.** On a real run one card was refused
  four times, each for one new defect, with a build, a review and a QA between them. QA now goes through every
  viewport and every page a shared change reaches before it answers; a verdict that names a defect goes to the fixer
  even when another part could not be measured, instead of running QA again; and a refusal's reasons are kept to 800
  characters, not 200, which cut them before they said what to change.
* **No push while GitHub Actions are on.** When the hub cannot switch the target repository's Actions off, the run now
  stops before the first push and asks; it used to ask and go on, spending the organization's minutes.
* **Go-live for a migration that lands on the default branch.** It failed with "there is no PR to open"; it now opens
  none and asks for the hand-over. The question about GitHub Actions accepts leaving them off.

### Added

* **Optimize runs read browser memory, and a round can target it (#1069).** `parity vitals --memory` adds, per page
  and viewport, the JS heap after a forced garbage collection, DOM nodes and event listeners once the page settled,
  and their growth after leaving and coming back 3 times in the same document (a likely leak in a client-side
  router): a median and a spread over at least 5 fresh loads, and two readings differ only when those bands do not
  overlap. Fewer than 2 readings is inconclusive, never zero. An
  optimize run measures it in its baseline, its rounds and its final measurement; a page that leaks is the cause
  `memory-leak`, kept only when memory falls beyond the noise, rises nowhere, the score does not fall and the page
  looks the same; a faster round that holds more memory beyond the noise is not kept. The round card shows the heap
  before and after. A run recorded before this goes on as before. The worker's memory is not measured (docs/hub.md
  says what it would take).

* **An optional spending ceiling for the whole run (`budget.maxUsd`, #908).** Porting had a dollar limit and the fix
  rounds only a count, so nobody could say "this migration may spend at most X". The setup form has **Teto de gasto
  (US$)** next to the other limits (empty = sem teto, the default), the contract shows it, and the intake and
  `parity state merge budget` take it. Before each new agent the hub checks the model's cost at list price (the usage
  ledger, as `parity cost` reads it), with each running or unpriced dispatch counted at its own maximum. At the ceiling
  nothing new starts, running agents finish, and the run parks one question with what was spent and on what; answering
  it with a new ceiling goes on from the same place. An agent cannot raise it, and a delegated contract does not decide
  it. What the overshoot can be is in `docs/hub.md`.

* **The agents are told where production varies by itself (#908).** The golden recording already holds two loads of
  every page (production against itself); the hub now compares them, offline, and writes `golden/prod-varies.json`:
  per page and viewport, the regions that differ (an A/B test, a rotating banner, a shelf by recommendation), when it
  was seen and which variant the recording kept, or `steady`, `unsteady` (regions over a third of the page, or two
  heights) or `unchecked`. A recording kept from before is measured once. The porter, the fixer and QA get it in their
  brief: the recorded variant is the reference, another image or text inside a varying region is not a defect, a wrong
  size and a missing region
  still are. A `parity run --golden` agrees: a pixel finding wholly inside such a region is inconclusive, outside the
  score, and counted in `report.prodVaries`; a missing element, anything critical and a finding that crosses the
  region's edge still count. The run's summary, the HTML report and the pages screen say how many regions of a page
  vary, and "not checked" never reads as "does not vary".
* **An optimize run keeps going until the score stops (#1069).** After a round, the run measures again and takes the
  costliest cause left, one cause per round, in the run's own rounds. It stops on a fact, written with its numbers:
  the target reached (Lighthouse 90 on every measured page and viewport), two rounds in a row with no gain beyond the
  noise, the contract's rounds, minutes or dollars spent (new contract item "Até onde otimizar", 5 rounds, 240
  minutes, $20 by default), or no cause left. A round that measured nothing stops the run as inconclusive. A cause is
  never tried twice; the next agent gets what was tried and what it measured. A kept round's PR is merged into the
  run's branch (a person merges it; the run asks) before the next round is cut from it. The visual check compares
  with the page as it was before the run, not before each round. The overview shows each round's cause, before and
  after, and why the rounds stopped.
* **Two product pages that show different products are judged by structure across the whole run (#1067, #482).**
  Each product page is read for whether both sides show the same product: same, different or unknown, from the
  JSON-LD, microdata or Open Graph product ids, the name and the canonical. When they differ, the product's values
  (Product JSON-LD values, breadcrumb depth, title and description both sides set, image and text pixels, element
  counts) are not defects: they are kept, inconclusive and outside the score, from one list in
  `src/diff/expected-divergence.ts`. A missing price, buy button, gallery or section, a title cand lost and anything
  critical still count; an unknown or same product compares as before. `report.json` gains `products` (which product
  each side shows, what was not compared, and `comparable`), a `products-differ` caveat sits under the score, a page
  with nothing comparable left has no page score instead of 100, and the hub's brief for the page says it in one line.
* **Candidate lessons from finished migrations: `parity lesson candidates <folders...>` and `parity lesson accept <id>
  <folders...>`.** What a finished migration's agents found out stayed in its `.parity/`, so the next migration of
  the same stack found it out again. `candidates` reads several finished records and prints, per problem (the same
  signature a brief uses), what to look for, what to do, in how many migrations and the run, card and PR that proved
  each, ordered by migrations, then by what the record spent finding it out. The bar is a lesson's: merged, measured
  at the target after the merge, passed by QA, not reversed (the same code the hub learns by). An older record that
  lacks a field is listed apart as not proven, with what it lacks. A selector or a cause needs proof in two
  migrations. It writes nothing and calls no model; it prints no path, store name or address, and says what it read
  (an empty folder is "empty"). A signed-in organization's migration is not read. `accept` takes one candidate into
  the shared home with its evidence, through the promote path, marked as an agent's words.

* **Only make it faster: an optimize run (#1069).** The new-migration form has a fourth choice under "Como?", "Só
  otimizar, sem migrar", offered for a site on deco TanStack or FastStore with its repository. It migrates nothing: the
  site's own repository is the source and the target (intake `kind: "optimize"`), the work goes to `parity/optimize`
  and pull requests. The run takes the inventory, measures one page per template (3 to 8) on phone and desktop
  (Lighthouse, LCP, CLS, TBT, transferred and JavaScript bytes), runs the existing perf optimization on the costliest
  causes, keeps a change only with a gain beyond the noise and no visual or content change against the page before it,
  and measures again at the end. The phases that build a new store are recorded as not needed, each with why. Any
  other kind runs as before. New events `baseline-end`, `final-measure-end`; `perf-opt-end` gains the status `changed`.
* **A worker on another computer joins a running migration (#1071, first slice).** `parity worker join --hub <url>
  --migration <id>` signs in with a machine credential, says what it has and asks for work; only outgoing connections.
  It gets what a container worker gets, with the code as a git bundle both ways: the hub pushes what comes back, and no
  GitHub token or model key leaves the hub. A worker that stops answering loses its task after its lease, and the task
  goes back as `lost`; a late answer is refused and changes nothing. A task that needs a browser never goes to a worker
  without one, and the hub's own worker takes what no joined worker can. The migration's first screen lists each joined
  computer and what it is doing, with buttons to take it out after its task or now. Machine credentials take an
  organization (`org`) and an expiry (`expiresInDays`), both optional. Events say which worker did each task
  (`worker`, `workerKind: joined`), additive. See docs/hub.md, "Workers that join".

* **A joined worker may run agents on its own account (#1071, second slice).** `parity worker join --own-account`
  offers this computer's Claude login: when the hub's credential cannot go through the model relay (a subscription
  login), agent tasks go to such a worker instead of all staying on the hub's computer. The login stays on the worker,
  in memory and in the agent's own process; the hub hears only that it is offered. Only a migration with no
  organization takes it: an organization's refuses the offer at join, in words, on the hub. A worker whose account hits
  its usage limit is kept off agent tasks until its reset and the task goes to another worker or the hub's own, so the
  run does not pause. The screen says per computer whose account it uses. New events `worker-account-limited`; the
  join answer's `ownAccount`, the view's `account` and `limitedUntil`, and `account` on `worker-task`, all additive.

* **The new-migration form suggests stores from a list the organization keeps elsewhere (#1068).** An admin of the
  organization points the hub at it in Configurações (an HTTPS address that answers JSON, or one tool of an MCP server,
  with a credential and, when the list names its fields its own way, a field map), tests it ("Encontrou 42 lojas")
  and can turn it off. The form shows those stores above the other suggestions before anything is typed and narrows
  them as the person types. The hub reads the list itself with a timeout, a size limit and a row cap, keeps the
  answer for five minutes, and never sends the credential to the browser. Another organization sees neither the
  stores nor that a list exists, and a hub with no list behaves as before. New routes: `GET /api/store-source/rows`,
  `GET|PUT|DELETE /api/store-source`, `POST /api/store-source/test`.

* **One decision for each app of a VTEX IO store, and sections from a left-out app out of the score (#1067).**
  The inventory now lists, per app, the pages it shows on, the evidence (the block that names it, the script or
  public endpoint its pages load) and the hosts it loads from; a third-party script with no block is an app of its
  own, and a store whose block tree was not read says "not read", never "no apps". Each app has a decision:
  `reuse`, `port` or `leave-out` (with a reason), recorded like a coverage waiver (`state.decisions` and a
  `decision` event, `surface: "app"`). Undecided apps get a suggestion by kind (native: the target's section or
  port; a third party with a script: reuse; the store's own: port), and the ones nothing classifies become one
  question for the whole store, or are decided `port` under a delegation. A porter's brief names the app a
  component comes from and its decision: a reused service is integrated from its script or endpoint, never copied
  from its markup. A section whose app is left out leaves the page's score, and the score says what it does not
  cover: in `parity run`'s text and report (`notCovered`), in `parity inventory --progress` and on the hub's page
  row. The hub lists the apps with their decisions in Portuguese, and the owner changes one there (the
  admin token) or in the local cockpit. A component whose own app the owner left out gets no porter.
* **A card's agents start from what its earlier agents read and measured (#1081).** On one card of a real run,
  its agents read the same 45 files 150 times and fetched one production address 32 times. Each dispatch of a card
  now gets a section, under 6,000 characters, that code builds without a model call. Reviewer, security, QA and a
  fixer sent back get the PR's diff and changed files at the exact head being judged. QA and a fixer sent back also
  get the hub's own gate and heatmap output of that head, named with the step that made it, and the candidate's served
  HTML. Everyone but reviewer and security gets production's page from the golden recording per viewport, and every
  dispatch gets the paths of the files the card's earlier agents opened. Judges get facts only, never the fixer's
  notes or self check. Files live under `.parity/card-packs/<card>/` and are dropped with the card. `parity tools` now
  splits the per-card repeated reads into files read and pages fetched (`sameCard[].files`, `.pages`, additive).

* **Shorter output from `probe` and `gate`, and heatmap regions joined by cause (#1081).** Agents were cutting
  these outputs by hand (`head -c`, `tail -8`, a file parsed with jq or python) in 108 of 140 `probe` calls and 49 of
  53 `gate` calls. The default is now a short answer: exit, verdict and summary first, then whatever could not be
  judged, then per viewport what differs, with equal reads as one count; every list says how many entries it left
  out, and the whole text stays under 3,000 characters. The full result is always written to a file under
  `$TMPDIR/parity-out/` whose path is the last line. `probe --json` (new) and `--pretty` print the full JSON, and
  `gate --json` is unchanged, so code callers read the same shape. `probe --console` counts what is new on the
  candidate per class (`newByClass`, additive). `heatmap`'s text (and the brief the hub gives a fixer) joins regions
  where the same element shows the same property with the same values into one line, with the count and the largest
  region; the JSON still lists every region. The agent files stop naming commands a role has no step for
  (`parity routes`, `capacity --strays`, `parity section` as a checkpoint example, `parity run` in the gate note),
  and fixer, porter and qa are told to use `parity html` instead of a hand `curl` for markup.
* **Which tools the agents use, which they leave, and why (#1081).** `parity tools [dirs...]` reads every tool call the
  hub already stores in `.parity/steps/` and adds them up per parity command and per agent role: calls, failures,
  refusals by reason, time and output size, with the commands inside `parity exec` counted as themselves; what agents
  did by hand instead (own browser script, own parser, fetch, gh, git, grep); where the text they read came from, by
  purpose. For each command an agent file or brief named and the agent did not use, the reason the code knows
  (refused, failed, failed before, capability off), else the agent's own word in a new optional `toolsSkipped` field
  of `PARITY_RESULT`, else "not said". It lists the commands nobody called over how many dispatches, migrations and
  phases ("not enough runs to tell" under a floor), candidates to join, fix or drop with counts and dispatch ids, and
  what QA found with a command the producer never ran. Names and counts only. Also `GET /api/tools`,
  `GET /api/tools/all` and a block on the hub dashboard. `agent-start` of a hub dispatch now records the commands its
  file and brief name (`expects`), and a page-loop `step-start` the parity commands it runs (`commands`).
* **Scout searches nothing when the owner said there is no code (#1078).** With `codeAccess: none`, or `live-only`
  answered to the source question, the scout's brief tells it not to look for a repository. An answer that searched
  nowhere is valid and is recorded as such (`source.searched: []`, with `source.notSearched` saying why). Before
  this, scout was told to search the disk anyway, and discovery rejected the honest empty answer. Where the owner
  did not say so, a search that looked nowhere is still refused.

* **A live VTEX IO store's sections are ported under the keys its content names (#1078).** On a run into
  `faststore-deco-file`, porting first writes onto each plan row the section key (`site/sections/<Name>.tsx`)
  that the content step's decofiles will use, computed by the same code. The porter is told that key, its file and the
  props the content carries. Rows that are one key are ported once. A key no row stands for becomes a row. A row
  that maps to no key keeps its name and is an open item. Before this, `Banner` and `Shelf` were ported under their
  detected names, and the pages rendered without them.

* **What the hub writes itself lands on a migration-only repository's default branch without a person (#1078).**
  Where the contract names that branch, the template copy, the workflows, the content and the scaffold's own fixes
  are a plain push (`hub-pushed`), never forced. The scaffold's builder, the transpiler and the framework upgrade,
  and a push the branch's protection refuses, still go through a PR a person merges; an existing repository's
  default branch is unchanged.

* **Porting's batch PR is reviewed and merged by the hub where the contract lets it (#1078).** The `reviewer` judges
  the batch PR's head, once per head; a refusal goes back to the porters of the components it names, bounded (two
  per batch), then a person. The batch merges on review, build and the target's gates on one head; QA follows on
  each page of the batch, in its page loop, and no page stops at target before that QA passes (`hub-merged` says
  "QA follows on the page" and names the pages).

* **The hub waits for a fresh PR before asking a person to merge it (#1078).** `mergeable: null` and pending checks
  right after a push (a preview deploy, a CI) are read again, bounded (5 min and 30 min, provisional), comparing the
  head on every read; past the bound, a person with the reason. Every page of check runs and statuses is read, and a
  `total_count` larger than what was read refuses the merge instead of passing on the first 100.
* **The hub serves previews itself when nothing deploys the target (#1078 gap 6).** A production build of one commit
  per key, on loopback, refreshed on the same URL when the commit moves and stopped with its task: the migration
  branch's (recorded as `parity.preview`, instead of asking a person for the candidate) and one per port or fix,
  reused by the gate, the deterministic step and QA of that commit. Commands come from the target adapter
  (`Target.preview`); the code runs without the hub's tokens, and a server is stopped only by its pid and directory.
  New `parity preview up|down|list`.

* **`heatmap --selector --golden` cuts production's component from the recording**, so only the candidate is loaded;
  a selector the recording cannot place reads production live and says so. Section mode also compares the
  component's box (`placement`): an x offset or a width change fails, a move down and its gaps are named, not judged.
  The hub's `deterministic` step passes the recording.

* **The author's self check.** Porter and fixer briefs carry their preview, the recording and the exact commands:
  the component's heatmap, a load check of each page it is on, and only the extra commands it calls for (`locate`,
  `states`, `overlay`, `inventory`, `bench`). At most two corrections, `selfCheck` in `PARITY_RESULT`, stored on
  `port-end` and in a `self-check` event; it approves nothing. `"selfCheck": false` in `migration.json` turns it off
  to measure both ways. A fixer sent back by the deterministic step gets the findings, not the JSON's tail.
* **Fewer things to type in the hub's setup form (#1065).** For a store read as VTEX IO the recommended FastStore
  target comes selected, with its reason; one click changes it, and no later read changes a person's pick. On
  `127.0.0.1` without sign-in, `parity hub` prints an address that works once, for 10 minutes: the browser that opens it
  is the admin, and no screen asks it for the token. Only directly (no proxy, no tunnel), only on a terminal, and a
  write needs the cookie, a key other ports do not receive, and the hub's own `Origin`. After that sign-in the side by
  side opens on `http://*.localhost:<port>`, because the compared sites' scripts must not run where the session is
  (*Annotate* is then off at that address). The hub also drops `PARITY_HUB_ADMIN_TOKEN` from the environment its agents
  inherit. The admin token works as before. See `docs/hub.md`.

* **A VTEX IO page and its FastStore port are compared by structure (#1067, #482).** `server-html-parity` splits each
  page by its own platform's section roots (VTEX IO's app CSS handles, FastStore's `data-fs-*` and `data-section`,
  deco's manifest key as before) and, across two platforms, lines the sections up by name, heading, landmark, content
  and place instead of ending `unaligned`. A missing section, sections out of order (once per page) and what could not
  be lined up (with what each side holds, never a pass) are reported. Pages that show different products, detected
  from their JSON-LD or declared with `parity run --different-product [paths]`, are compared without their texts,
  prices, images and options; a product page's missing title, gallery, price or buy button still fails, and the note
  says "structure only: products differ". A section the plan decided is left out of the page's figure and listed with
  the decision and who set it, beside the figure with it. Plan decision notes now say who set the row
  (`plan skipped (set by human): …`). A deco page on both sides comes out byte for byte as before.
* **The first screen of a migration says what happens now and what to do (#1075).** One sentence with the store's
  name and one button, from a pure function over what the hub already serves: *Tudo pronto para começar* with the
  contract in words and **Começar** (confirm, then start: the form's one click); the setup steps as a live list with
  their state and time, side by side; the page, card, agents and workers while it runs; the open question with its
  options as buttons, right there; why and since when it stopped, with the button that solves it (Retomar, Conectar
  conta, Aumentar orçamento); the result and the go-live PR. "Nada precisa de você" only for a run that runs with no
  open question; what was not read is said as unknown. Then the store's % and a table of page kinds (routes, %
  migrated, score, next step) from the inventory, then cost and time; everything else in a closed *Detalhes*, the
  contract in words with the raw values one more click away. The header names the store and the move ("VTEX IO →
  FastStore v4") with Pausar / Retomar, and the machine is one chip, only when it limits the run. Replaces the
  desktop dashboard, the phone's overview, the verdict strip and the *Contrato da execução* / *Execução* sections;
  the MCP App draws the same screen. The run loop writes `run-step-start {id, step, attempt}` before each step;
  `/api/hub`'s `state` carries `stack` and `platform` (additive); a start refused for want of an account answers
  `fix: "accounts"`. See `docs/hub.md`.

* **Start a migration from one screen (#1065).** The hub's six-step wizard is one page: the store (detected as soon
  as it is picked, pasted or entered), the destination, a preset (*igual ao atual*, *igual, só que mais rápido*,
  *redesign pelo Figma*) over the existing options, where the code goes (a new repository, or a branch of an existing
  one: `target.branch` in the intake), all other options closed, and one button. `POST /api/intake/launch` takes
  `start: true`: it launches, confirms the contract as the request's person and starts the run, the same checks as
  the three calls before it; a step after the launch that fails answers `started: false` with the step and the
  migration's id, and a second launch of the same store meanwhile is refused. A hub with no migration opens on this
  form. New intake option `scope.markup` (`as-source` | `free`): keep production's HTML structure as an aim, never
  with extra code. See `docs/hub.md`, "New migration".

* **The inventory first: every route and section of the store, and how much of it is migrated (#1066).**
  `parity inventory --prod <url>` (no `--kind`) reads production without a browser or a model: routes from every
  child sitemap, the navigation, one level of links from each template and the platform's declared routes, each
  with where it was found, its status and its redirect; templates (page kind + ordered sections, never split by
  content or a phone-only row) from a bounded sample per kind; sections with their VTEX IO block id and app; apps
  with `decision: null`; and what a migration forgets (landing pages, unlinked sitemap pages, unlisted links,
  redirects, errors, pages not read). It writes `.parity/inventory.json`, is bounded in time, requests at once,
  delay and pages, and says `partial` when a bound stops it. `--progress` gives % migrated per template and for
  the store (each template once), with each page's parity score, left-out sections beside and never counted, and
  "not measured" when nothing is. In the hub it is the run's first step, run beside repo-setup and the template;
  triage and porting wait for it, and a failed one stops the run before triage with its reason.
  `GET /api/inventory` and the `INVENTORY` tool serve it.
* **The inventory reads VTEX IO stores whose block tree is in a template of its own (#1066, #1078).** Header and
  footer blocks are sections, each app comes from the block's `component`, and apps nested in layout rows are
  listed with where they are used. A page that is one anonymous wrapper is `not-read`, and an inventory where most
  pages are fails (exit 2; the hub stops before triage) instead of ending `complete`. `/checkout`, `/login` and
  `/account` are not requested and make no template; `/checkout` and `/cart` no longer classify as a listing. The
  text output groups what to look at by type, and pages with megabytes of embedded JSON are parsed about ten times faster. The kind
  of a page read is the one the platform's markup says, not its URL's (`kindFrom` on each route), and an address
  that answers 200 with the home is a `home-copy` to look at, not a template.
* **The hub merges by itself, only where the contract says (#1078).** The one-screen form has *O hub mergeia sozinho
  quando revisão, QA e testes passam*, on in every preset (intake `autonomy.merge: hub | person`), and, for an
  existing repository, *Este repositório existe só para esta migração* (`target.migrationOnly`). The confirmation
  records `autonomy.contract.merge: { by, repo, base }`, shown in the contract as `merge`; a contract confirmed
  before has none, and a person merges as before. One function, `hubMerge` (`src/hub/auto-merge.ts`), is asked by
  the page loop's merge, porting's batch PR and the steps on the migration branch. It merges only when review, QA
  (or the deterministic check), the build and the rest of the route passed on one commit, the PR read from GitHub
  right before is in the contract's repository and base, its head is that commit, it merges cleanly and no check is
  red or pending; never into the default branch of a repository the migration did not create, nor into a recorded
  production branch. The merge is pinned to that commit (`sha`). Zero checks is not green: the hub's own build
  stands for them and the event says so. Anything else parks the question a person answers, with the reason, and a
  `merge-refused` event; a merge is a `hub-merged` event with what it stood on. Porting's batch and the migration-
  branch steps have no review or QA yet, so they are refused with that reason. Judges now record the head they
  were given (`judge-head`). See `docs/hub.md`, "Who merges".

* **Start a migration from one screen (#1065).** The hub's six-step wizard is one page: the store (detected as soon
  as it is picked, pasted or entered), the destination, a preset (*igual ao atual*, *igual, só que mais rápido*,
  *redesign pelo Figma*) over the existing options, where the code goes (a new repository, or a branch of an existing
  one: `target.branch` in the intake), all other options closed, and one button. `POST /api/intake/launch` takes
  `start: true`: it launches, confirms the contract as the request's person and starts the run, the same checks as
  the three calls before it; a step after the launch that fails answers `started: false` with the step and the
  migration's id, and a second launch of the same store meanwhile is refused. A hub with no migration opens on this
  form. New intake option `scope.markup` (`as-source` | `free`): keep production's HTML structure as an aim, never
  with extra code. See `docs/hub.md`, "New migration".
* **Which FastStore target, and why (`recommendFastStoreTarget`, exported from `src/intake/`).** A VTEX IO store going
  to FastStore with no access to its VTEX configuration gets `faststore-deco-file` (renders with nothing but the live
  site); with that access, `faststore-v4`. The detection returns it as `faststore` (target, reason, and the other one
  with what it takes), orders `alternativeTargets` by it, and the hub's `GET /api/intake/detect` reads the access the
  person stated as `repo=yes|none` and `config=yes|none`.

* **Commerce of a store nobody gave us the account of (`faststore-deco-file`).** The template step sets the VTEX
  account the detection found (the run's state, the intake's new optional `source.vtexAccount`, or the hosts in the
  capture's block tree, in that order) as `api.storeId` in `discovery.config.js`, and says where it came from or that
  none was found. A porter of a live-only VTEX IO run is told to read product, listing, search and cart from that
  account's public endpoints (`/api/catalog_system/pub`, `/api/checkout/pub/orderForm`): no secret is asked. Login and
  order history are open items in `.parity/content-open.json`; neither stops the journey up to the cart.

* **A VTEX IO store seen only from outside gets its pages as decofiles (`faststore-deco-file`).** On a live-only
  run, the hub's `content` step writes what the capture read from the store's block tree (texts, banners, links,
  shelves with their collection or search, menus, footer, title and description) as `.deco/blocks/*.json` on the
  migration branch, and the images the capture downloaded into `public/content/`. What the outside cannot tell
  (content under a condition or a schedule, which products a collection holds, a block no section maps, a section the
  target has not registered) is listed in `.parity/content-open.json` with the page and block it was seen at. The
  same capture writes the same files. The capture records each VTEX IO page's block-tree roots and `<head>`
  (`capture.json`, additive).
* **What one hub agent finds out, the others know (#1073).** An agent of a page loop or of porting can report what it
  worked out (how the store installs, builds, starts or tests, a selector, a cause). The hub gives it to the next
  dispatch it fits, on any worker, marked as not proven, and says when the problem at hand is one already worked out. It
  becomes a lesson in `lessons.json` only when the change was merged, measured at the target and passed QA; a refusal or
  a reversal withdraws it. `parity lesson stats` (also `parity lessons stats`) shows what was given and used, and the
  cards closed at first pass with and without. A signed-in organization's migration no longer reads or writes the
  machine's shared lessons home. See `docs/lessons.md`.
* **The cost and the time of every step (#1072).** The hub's workers write spans on the event log (`span-start` /
  `span-stop`, or one `span` line with its duration): the task, with the worker that ran it, its kind and size, the
  wait for its slot, the checkout, the install (and whether its cache was warm), the build or gate command, and the
  wait for a preview deploy. Durations come from the monotonic clock, and a killed process leaves a span that reads
  "not closed", never a long step. Agents, page-loop steps, measurements, halts and parked questions are read from
  their own events, not written twice, so an old log still gives what it can and says what it cannot.
  `parity time --steps [--top N] [--compare <dir>]` gives per kind of step the count, total, median and p90, the
  longest ones, the work done again, and the waiting by reason, with wall and summed time apart. `parity cost [--by
  page|card|phase|role|worker|step]`, `GET /api/cost` and the MCP tool `COST` give model plus machine, measured and
  estimated apart. Machine seconds are priced per kind of worker from the hub's new `machinePrices` setting (or
  `PARITY_MACHINE_PRICES` / `--machine-prices`): `usdPerHour`, or `watts` and `usdPerKwh`. With no price, the time is
  shown and the price reads "not set", never 0.

* **The hub plans after the inventory, and the plan holds every template (#1078).** The `plan` step waits for the
  inventory (a failed one is tried again, then a person is asked there), and asks the capture for one page of each
  template in the route scope. One left with no page is named in `plan-end` (`uncovered`). The target repository is
  set up while the inventory reads. A run already past its plan goes on as before. `parity capture --pages` captures
  the whole list (the cap of 15 cut it in silence), leaves out and names a page that does not load instead of
  failing, and does not answer a new list from the cache of another.

* **The hub asks whether production is under an A/B test before it records it (#1078).** `parity ab-detect` reads the
  home; one variant is pinned when a cookie names it, else `state.golden.ab` and the step's end say that production
  varies. An answer that cannot be read is said, and never stops the run.
* **The hub records production once, after the plan and before porting (#1078).** A `golden` step records every page
  of the plan in scope into `.parity/golden/` (production against itself: there is no candidate yet), and its end
  says when. A recording that exists is kept. `state.golden.pages` names the pages it holds; a page it lacks is
  measured on live production instead of failing `--golden`. A recording past 512 MB is left out of a container's
  brief instead of refusing the task. Production recorded against itself is never read as the candidate.

* **A judge that could not judge is not a refusal (#1078).** `review-verdict` has a third verdict, `inconclusive`:
  the gate said so, or refused with no blocker and no finding. The page loop runs that judge once more and then asks
  a person; a fixer is sent only for a finding. Events written before as `changes` are read the same way.
  `parity agents` counts them apart, and approval rates leave them out.

* **The hub ports by slices (#1078).** First the shared components and home (or the active milestone's first page),
  then the product pages, the listings, search and the rest. A slice is its own batch and PR, and its pages go
  through the page loop before the next one is ported; pages past the active milestone are ported too, where before
  the run went to their loop with nothing ported. The `phase-change` into `porting` names the slice's pages, which is
  all a killed run needs. A migration already porting keeps its order.

* **A hub starts with no migration (#1065).** `parity hub` on a machine without one stopped with "no such directory";
  now it starts empty and says where the first migration is created.
  A launch that fails removes the folder it made, so the same store can be launched again.

* **Events written during a hub dispatch name it (`dispatchId`).** A dispatched agent's commands get
  `PARITY_DISPATCH_ID`, `emitEvent` stamps it, and the hub's approval events for that dispatch carry it. The Sessions
  screen keys on it, so two agents of one type running together no longer share each other's events, and a command a
  dispatched agent ran no longer shows as the orchestrator's. Older events keep the agent-name-and-window rule.

* **`parity eval run --side hub` runs the hub's page loop on a task (#911).** It refused the hub side until now. The
  task becomes a one-page migration whose queue holds one card, the task's prompt. The real loop (router, worker,
  dispatch, `route check`) works on the same fresh clone the plugin side gets. A local bare repository is the remote,
  a PR is a branch on it, and a preview is the PR's head built and served with the task's `serve` commands. No call
  reaches GitHub. The run ends at the merge, which the hub hands to a person, and the PR's head is scored by the same
  scorer as the plugin side. The task's budget, turns and minutes cap the whole loop. Tokens, cost, dispatches,
  interventions and `firstPassApproval` are read from the hub's ledger and events. With no review verdict,
  `firstPassApproval` is absent, never 1. See `docs/eval.md`, "Side hub".

* **A launch without sign-in is conducted by the hub's run loop (#907).** It was a tmux session typed
  `/parity:migrate`. Now every launch is `conductor: "hub"`; with no sign-in, the admin token starts and pauses the
  run loop on the overview, and it runs as `parity loop run --run` does (the machine's logins, no seal). A hub launch
  no longer needs the plugin's checkout or tmux. The plugin merges PRs and runs `catalog` and `stack-review`, which the
  run loop leaves to a person, so `"conductor": "plugin"` (and `parity migrate new`) still start it by name; a migration
  the plugin conducts stays with it. See `docs/hub.md`, "Who conducts a launch".

* **A 1.x CLI called from the 0.x plugin stops with what to do (#907).** Before any command runs, a CLI of 1.0 or
  later reads the plugin's own `plugin.json` under `CLAUDE_PLUGIN_ROOT` (the plugin's hooks) or `PARITY_PLUGIN_ROOT`
  (written by a new SessionStart hook, `hooks/plugin-env.mjs`, for its agents' Bash commands), and, for a 0.x parity
  plugin, exits 1 with one sentence: use `@decocms/parity@0`, or continue in the hub. A terminal, a hub dispatch and the
  hub's own sessions are never refused; a 0.x CLI changes nothing. See `docs/hub.md`, "A 0.x plugin and a 1.x CLI".

* **`heatmap --base` no longer gives up on a page whose photos are painted a shade apart.** On a page of another
  height than production, a pull request passes when it left the base's picture alone. One capture of each decided it,
  and Chromium paints the same photo up to 8 levels of 255 apart from one load to the next, so a fix of the page's
  title was sent back as inconclusive. It now captures again and looks for one frame of the candidate equal to one of
  the base, byte for byte, then compares the two without the pixels the base itself could not repeat. There is still
  no tolerance. On macOS, an agent's here-documents (`parity exec <<'EOF'`) also work: zsh wrote them outside what
  the sandbox lets it write.
* **A fixer's own gate no longer stops a good fix.** The agent compares a site it serves itself with a baseline of
  the deployed one, so a difference in how the two are served read as its regression and the card ended with no pull
  request. The hub now tells it to look for the same reason on the base branch served the same way, and that the
  hub's gate on the pull request is the one that counts. A reason only the change has still blocks. The temporary
  folder of a dispatch also has a shorter name: on macOS some tools could not open their socket in it.

* **A dispatch the hub refuses is on the log, and `parity agents` counts refusals (#903 c).** The hub's `dispatch()`
  refused an agent whose capability is off, or any agent when `capabilities.json` is invalid, and left nothing behind.
  It now writes what the plugin's hook writes for a refusal, an `agent-start` and an `agent-stop` with `ok: false` and
  `signal: "denied"`, plus the `capability` and the `reason`. `parity agents` (and `GET /api/agents`) gives each agent
  a `denied` count, shown as `[denied: n]`; a refusal stays out of the mean minutes.
* **An organization's agents install into their migration's cache, and the hub says when organizations share a
  machine (#909).** With sign-in on, an agent used the user's package caches, shared by every organization, so one's
  install script could write what another's next install ran. Its installs now use the migration's cache, the one the
  target's commands already fill, whichever step starts it (pnpm's metadata included); yarn 1 gets a cache per
  worktree, since two of its installs into one cache fail each other. Without sign-in nothing changes. When more than one
  organization has migrations on a hub whose worker is `local`, the start-up output and `sharedMachine` of
  `GET /api/hub-settings` (operator only) say that their tasks run as one OS user, with the container worker as the
  answer. See `docs/hub.md`, "One machine, several organizations".

* **The model relay holds each container task to its models and its money (#1025's review).** The relay's token is
  in every process of an agent's container, so a shell could have called any model with no limit. Now a grant passes
  only the agent's model, its runner's and Claude Code's background Haiku, clamps `max_tokens` to 64,000, and meters
  `usage` from JSON and streamed answers without holding a byte back. Past `2 × maxBudgetUsd + $2` it refuses with a
  clear 403. A model with no price is charged the dearest rate, and an unread answer its bound, never zero. A grant
  has at most 16 requests open at once, since each is charged when it ends; the slot is taken before the body is read,
  and the bodies one grant holds in the hub are capped at 128 MB, counted as they go out. A request is capped at 32 MB
  as it arrives and as it goes out, and at a million JSON values before it is parsed, so one cannot stop the hub for
  seconds. A `model` not shaped like an API id is refused, and
  the request goes upstream as it was parsed and checked, never as raw bytes. What a
  task's relay metered and refused goes to a `model-relay-usage` event, beside (never added to) the dispatch's usage.
  An upstream error is read only as far as it is passed on. See `docs/hub.md`, "The model relay".

* **The hub records parity's feedback signals itself (#606).** At the end of a page loop and of the run loop it
  reads `events.jsonl` and records, through `parity feedback record`'s code and once per cause, what that log
  proves: a gate that refused every attempt at a card for the same reason, a pass and a refusal on one commit,
  a parity command that failed, `qa`/`reviewer` refusing what the gate passed, an agent's `probeGap`, a judgement
  call parked although the contract delegated it, and the same delegated decision 3 times. Nothing is filed;
  `parity loop page|run` print the count. A page loop's `step-start` now carries the PR head (`sha`) and
  `command`. See `docs/hub.md`, "What the loop records about parity itself".
* **The hub's own `git` and `gh` for an organization's migration reach none of the machine's files (#909 d).** Besides
  the variables, they now get an empty `GH_CONFIG_DIR` and read neither git config file (only the proxy, certificate
  and author settings are carried over), the launch's clones too. A missing credential, or one GitHub refuses, parks
  one question (`run: github credential`) and the step waits on it instead of failing twice; `target-repo` gives git
  and `gh` only what they read of the hub's environment. A test lists every `git` and `gh` the code starts and the
  identity it runs with. See `docs/hub.md`, "Git, CMS and commerce credentials per organization".
* **Every step of the run waits on the GitHub credential's one question, and the launched session and the general
  chat read none of the machine's git and gh files either (#909 d).** The round's verification, the go-live sources,
  the perf optimization, the go-live gate and the preflight before a write no longer fail (or ask `run: preflight`)
  when a signed-in organization's credential is missing or refused: they wait on `run: github credential`, and a try
  that ran into it before its answer is not counted as a failure. A failure that is not about the credential (the
  network, a missing branch, a merge conflict, a 404) is the failure it was. The Claude session the project form
  launches and the general chat now get the same empty `GH_CONFIG_DIR` and git config files as the hub's own calls;
  what they write with `git config --global` is replaced at the hub's next call. Without sign-in nothing changes.
* **The hub runs the `catalog` phase (#965).** A `catalog` step, after `content`, moves the product catalog with
  `parity catalog` instead of handing a person a todo. Code runs extract, transform, plan, load and verify. The
  `catalog-migrator` agent only proposes the mapping, and the owner decides it, or the run logs it under a delegated
  contract. Nothing is written before the dry plan is recorded and approved: the contract's `catalog-load:<run>` grant,
  or a question that shows the plan's counts and what `rollback` cannot undo, and is asked again when the plan changes.
  The mapping's values are checked by flag. A partial load resumes from its manifest; one that keeps failing asks the
  owner to retry, plan anew in a new run, or skip. A verify that compared nothing fails, and differences become a question with their count. A missing or
  refused store credential is one question. It runs in sequence; running it beside porting comes later. See
  `docs/hub.md`, "The catalog phase".
* **The hub runs the `client-notes` phase (#965).** A `client-notes` step reads the client's comments on the Studio
  cards (`parity plan notes --json`) and parks one judgement question per new note for the owner, instead of handing a
  person a todo. It is skipped with why when the board is not Studio or no page has a card; Studio refusing the read is
  one question. A note is asked about once, and once more when the client edits it; nothing is posted on the client's
  board (said in its end). The note's text is in the question's own new field, `untrusted_client_note`, which the
  cockpit, the MCP App and `parity question list` show and the chat bot and the webhook never send. See `docs/hub.md`, "The
  client-notes phase".
* **The hub runs the `framework-upgrade` phase (#965).** A `framework-upgrade` step installs the pinned v8
  packages, runs `decocms/blocks`' v7-to-v8 script at the tag of the installed version (`framework.scriptRef`, recorded
  before it runs) on the migration branch, commits its output unedited, and turns each "Left to do" item of its report
  into a routed queue card on a page of the plan, instead of handing a person a todo. A report it cannot count fails
  the step with nothing pushed. After the first green build of a deco TanStack target, the step reads the
  `@decocms/blocks` major the migration branch declares (`framework.builtMajor`): on 8 it is skipped, on 7 it upgrades
  and the run builds green again on 8 before `content`, and a major it cannot read is a parked question. Any other
  target goes to `content` with no question. See `docs/hub.md`, "The framework-upgrade phase".
* **The hub runs the `content` phase (#965).** After `build-green`, a `content` step writes each page's content
  from the source's decofiles into the target's CMS through `cms-writer`, one entry per dispatch, instead of handing a
  person a todo. It is skipped with why when `cms-content` is off or the target has no separate CMS (a new `cms`
  field on the target entry); it takes `cms export --branch main` once as `cms.snapshot`, opens one branch
  (`cms.branchId`, never `main`), pulls each entry back and compares its slug and sections (how many of each) with the page before
  counting it, and leaves a failed or unverified page `code` with the reason. A page with no entry in the CMS is a
  question to the owner first, because creating one reaches `main`. Writes need `cms-write` in the contract or the owner's `write`; a login or credential problem
  is one question; a field mapping is a delegated decision or a question for that page only. See `docs/hub.md`,
  "The content phase".
* **The scaffold's checklist runs in `migrate-script` (#1003 review).** After the transpiler, a `scaffold` step does
  the "Post-`deco-migrate` checklist" of `phases/porting.md` that nothing did since the by-hand todo left: code
  writes `public/_headers` (`/assets/*` immutable), and one `builder` renames a `Deco` theme block to `Theme`,
  flattens the Google Fonts loader and makes the costly scaffolded workflows opt-in when Actions is on. Each item is a
  `decision` event, done or not needed, with why; one nobody did fails the step by name. It runs once per migration.
* **The container worker (#967 d, #780).** `PARITY_WORKER=container` with `PARITY_WORKER_IMAGE=<tag>` runs each
  task of a loop (an agent, or the target's install, build and gates) in its own container of the worker image
  (`Dockerfile.worker`) instead of in the hub's worktrees: the same `Worker` protocol, git as the transport, a
  heartbeat out and `docker stop` in. Credentials go on the container's stdin to the image's new hidden
  `parity worker-task`, never in argv, `docker inspect`, a layer or a file; the target's own code gets none and reads
  its commits from a git bundle; no mount; memory, CPU and process limits; labelled so a restarted hub removes its own
  orphans and nobody else's. Docker or the image missing is a refusal before anything is dispatched, never a fallback
  to `local`, which stays the default. See `docs/hub.md`, "Where a task runs".
* **The run contract in the hub (#966 a).** `GET /api/contract` shows what the migration will run (source,
  scope, routes, milestones, budget, autonomy) and what still needs the owner; `POST /api/contract/confirm`
  records the one confirmation in `autonomy.confirmedAt` / `autonomy.mode`, the fields the plugin and the run
  router already read. Only the owner confirms: the admin token, or with sign-in an owner or admin of the
  organization. An agent cannot: the dispatch policy refuses it, and `parity state` refuses `autonomy` from a
  dispatched agent. The cockpit shows it as "Contrato da execução".
* **Discovery in the hub (#966 b).** With the contract confirmed, `runDiscovery` dispatches `scout` and records
  the source (with its cut commit, taken by git, once), the scope's profile, the milestones and the route list
  in their existing homes, only where nothing is recorded yet. Its answer is checked in code: an empty or
  partial one is a failure with its reason, and a source the owner has to settle is parked as a question.
* **The hub starts the run loop (#965 e).** With sign-in, the hub's launch no longer types `/parity:migrate` into
  a terminal: the owner confirms the contract and an admin starts the run on the overview ("Execução"), in the
  hub's process, on the organization's credentials (`POST /api/loop/run/start`, `/pause`, `GET /api/loop/run`).
  The screen shows running, waiting for a person (with the questions), waiting on the usage limit until when,
  paused, done or failed. A restart pauses it; the next start goes on from its record. `"conductor": "plugin"`
  keeps the old launch. Only one conductor: the hub refuses while a plugin session lives in its pane, and the
  plugin denies its own dispatches while the run loop holds its lease.
* **The run loop runs discovery (#965, #966 b).** In the `discovery` phase `parity loop run --run` waits for the
  owner's confirmation of the contract, runs discovery, waits for the question it parked, and moves to
  `reconcile` once it recorded the source. Two failed discoveries in a row ask a person.
* **The plan in the hub (#966 c).** `runPlan` runs `parity capture` of the routes in scope with the source
  discovery recorded, and merges the result into `migration-plan.json`. A capture with no page in scope is a
  failure and writes nothing. A merge now also keeps a pending page the capture no longer sees when it holds a
  live `claim` or a `closed` record.
* **The target repository in the hub, and the branch mode (#966 d).** `runTargetRepo` adopts the target
  repository, or creates it (private) only when the contract names it or a person answers the parked question.
  The migration lands on its own branch (`target.branch`, default `parity/migration`), and preflight refuses a
  run that would write to an unprotected default branch, or that cannot tell. It also switches Actions off and
  records `conventions.packageManager` from the lockfile. `git` and `gh` run on the caller's credential. On a repository that already existed,
  switching its Actions off waits for the owner, or for `disable-actions:<owner>/<name>` in the contract.
* **The round's verification in the hub (#965 f).** `runVerification` runs the closing measurement with the
  flows the capabilities allow, the plan audit, the milestone's readiness and the perf regression against the
  last closing run, and ends in one `verify-end` record: passed, failed (pages below target, cards filed for
  the perf findings), or inconclusive (what was not measured). A page below target fails the round also when the
  closing run has no perf reading. A flow turned off is `excluded`, never passed.
  Killed midway, it goes on from its record without filing a card twice.
* **The round's hunt and summary in the hub (#965 f).** `verifyRound` then dispatches `hunter` once per round
  with a deadline (`autonomy.contract.huntMinutes`; 0 = off, said in the summary), checks its answer in code
  and files its drafts through the triager's path, and writes one `round-summary` event from the records,
  with the fields the hub's screens read, without a model.
* **Porting in the hub (#967 a).** `runPorting` sends one `porter` per pending component of the active
  milestone's pages, with its source files, its capture and its place in the target, shared ones first and several
  at once. Code decides what is ported: the file is committed, and the target's gates pass on the batch's branch.
  Dollars, turns and dispatches are bounded across components; an unknown source or two failed attempts become a
  question while the others go on. A batch is one PR.
* **The green build in the hub (#967 b).** After porting, and after a merge, code builds the target. A red build
  goes to `builder` with its log, three times at most, then to a person. A build that wrote nothing is not green.
* **The run loop verifies each round (#965 f).** When the active milestone's pages are all closed, and at the end
  of the pages, `parity loop run --run` and the hub's run call `verifyRound` instead of asking a person. A pass
  moves to the next milestone (with `round` one up), then the rest of the plan, then `go-live` (`stack-review`
  under `budget.stackPrs`); a failure reopens the pages that fell or got cards and opens the next round on them;
  a question for the owner is parked. A verification killed halfway or that measured nothing is never a pass:
  once more, then a person. A milestone no longer moves when its last page closes.
* **The run loop ports and builds green (#967, #965).** The phases `porting` and `build-green` run `runPorting` on
  the organization's credentials, after the preflight, from `parity loop run --run` and the hub's run. Its
  `porting-end` is read as a page loop's end: `ported` moves to `build-green`, and after the green build a
  person names the fork (`content` or `framework-upgrade`); a wait for a person goes on once one of the questions
  it left is answered after it; the usage limit is waited out by the page loops' rule; two failures in a row, a
  refused lock included, ask a person; the owner's "no" stops the run.
* **The run loop runs the plan and the target repository (#966 c, d).** `reconcile` and `repo-setup` are steps of
  `parity loop run --run` and the hub's run, in the same shape as discovery, on the organization's credentials.
  Before a page loop writes to the target, a preflight refusal parks `run: preflight`; it never passes.
* **Template bootstrap in the hub (#966 d).** `template-bootstrap` copies the target's template and its starter
  theme as the first commit of the migration branch, from each target's adapter (`bootstrap` in
  `migrate/targets/index.ts`). Never on the default branch (a PR a person merges when the migration lands
  there), never over a branch that has code: that one is adopted as it is, and the event says so. A template the
  run's GitHub credential cannot read fails with the access to grant.
* **The target's conventions in the hub (#966 d).** After the template, `scout` with `find-conventions` records
  `conventions.rules` and `conventions.gates`, the ones every porter and fixer is briefed with. An empty answer
  is a failure with its reason.
* **The run loop goes live (#965 g).** The `go-live` phase runs the go-live sources, the one perf optimization
  and the gate with the hand-over, from `parity loop run --run` and the hub's run, on the organization's
  credentials, and ends the run at `done`. Cards from the sources reopen their pages in a new round of the fix
  loop. What only a person does (the deploy, Actions, DNS, the cutover items, a candidate on `localhost`) is one
  parked question saying what to do; two tries in a row that ended nothing ask a person.
* **A migration keeps the source's navigation (#999).** Two choices in the form and the run contract,
  `scope.navigation` (`as-source` | `decide`) and `scope.rendering` (`as-source` | `free`), both `as-source` by
  default. With it, `nav-strategy` measures production with real clicks (new command `parity nav-modes`) and records
  what each route does, from the plan step on, so the first porters know it; a route nothing could tell is asked,
  never guessed, and each question lists every route its answer decides. Links that go the other way, in either
  direction, become cards. `decide` keeps the agent's choice.
* **And the source's rendering (#999).** The capture records on each plan component whether production sends its
  content in the server's HTML or loads it later (`rendering`: `server` | `deferred` | `mixed` | `unknown`). With
  `as-source`, porters and fixers get the recorded navigation and rendering, with the rule to keep them. A
  section's link that is also in the menu does not make a section loaded later read as the server's, here or in
  `server-html-parity`.
* **New check `server-html-parity` (#999).** Compares the HTML the two servers sent, before JavaScript: elements,
  order, classes, attributes and text. What frameworks add is taken out by listed rules, with their counts in the
  report. A section on the server on one side only is a finding while the contract keeps the source's rendering; a
  plain `parity run` only reports it. Every other difference is for information and costs no score, with one number
  per page: how much of prod's HTML is the same on cand (`samePct`, 0 to 100). A section only partly sent, or made
  mostly of the menu's links, is reported as not settled, once per page, and that page does not pass as judged.
* **Navigation strategy in the hub (#967 c).** `nav-strategy` is a step of the run: `spa-strategist` decides SPA or
  full reload per route in scope, code checks that none is missing, unknown or outside the scope, and the decision
  goes on the page's row of `migration-plan.json` (`navigation`), never over a recorded one. Plain `<a>` links to
  SPA routes, and a catch-all that answers 200, become cards on the pages that show them.
  A second visit keeps the findings of the cards still open and never puts a file on two of them, and a second,
  different question for the owner is parked instead of failing the phase. A route added to the plan with its mode
  already recorded still has its links looked at, once an end lists the routes it looked at (`checked`); an end
  from before that list costs one more look only with `navigation: "as-source"` and a recorded production URL.
* **Workflows and previews in the hub (#966 e).** `runWorkflows` removes the deploy workflows a target must not
  have and gives the worker its own identity (`name`, `DECO_SITE_NAME`; nothing else in `wrangler.jsonc`
  moves), in one commit on the migration branch, then hosts the site through `deployer` as `target.hosting` says. The create runs
  only under a `create-site:<slug>` grant or the owner's approve; every other answer parks its question or
  fails, and an unknown one is never `hosted`. `findPreview` reads the PR's `deco-hosting` comment.
* **The transpiler in the hub (#966 f).** `runTranspile` runs `deco-migrate` once on the migration branch of a
  `deco-fresh` → `tanstack-deco` migration, over the source's tree at `source.snapshot` (`git archive`, no
  history, no `.env*`) when the branch has no code yet, and commits what it produced; any other pair goes to
  porting, and the event says so. It refuses a second run, ported work, a branch with other code and the source
  repository itself.
* **Workflows and the transpiler join the run (#966 e, f).** `workflows`, `transpile` and `migrate-script` are
  phases of steps in the run loop, for both callers, on the organization's credentials. A pair with a transpiler
  runs it in `migrate-script`, then `conventions`, then `workflows`; any other pair goes `workflows` →
  `transpile` → `porting`.
* **Steps that write code share the migration branch (#966).** `template-bootstrap`, `workflows` and the
  transpiler work in a worktree of `origin/<target.branch>` and publish with one plain push, or a PR a person
  merges when the migration branch is the default one (`src/hub/branch-tree.ts`). Every porter is cut from that
  branch, so what they wrote now reaches it; a killed step leaves a worktree, never a dirty checkout. A second
  attempt waits on the PR still open from the step's own branch, or replaces that branch, instead of failing.

### Security

* **The model's key never enters a worker's container (#967 e).** The first real model in a container never started:
  every dispatch sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, which on Linux needs bubblewrap and a user namespace, and
  the container has neither. The key now stays in the hub. For each agent task the hub runs a relay for the model API
  on the gateway of that task's own Docker network. The container gets `ANTHROPIC_BASE_URL` and a random token that
  dies with its task. The relay passes on Claude Code's two inference routes and nothing else, drops the client's
  credentials, sets the key and streams the answer. With no key in the container, the scrub is not set there. Every
  dispatch outside a container still sets it. API keys only: a subscription login or a bearer token refuses the loop.
  Each task has its own network, so containers no longer reach each other. `PARITY_WORKER_SUBNETS` carves those
  networks from a range of the operator's when Docker's pools run out. A container stops by itself at a 4 h deadline.
  A loop that starts removes a dead hub's networks too. The loop's probe now checks that a container reaches the relay.
  See `docs/hub.md`, "The model relay".
* **What a container worker gives back is filtered, capped and no longer overstated (#1009 review).** The
  filter keeps out other tasks', other kinds' and other agents' lines. It cannot tell a task's real lines from lines
  that code in its container (the agent's shell, the target's code, a gate's commands on the branch) writes under the
  same id. Now a second `review-verdict` or a second result fails the task and keeps none of its events, and only the
  dispatch's last usage line is kept. A verdict counts only from a gate that ended as done, in a container that
  exited 0. A process that a gate's command leaves running can still rewrite the real verdict. That is a stated limit in `docs/hub.md`: the image's one user cannot run the agent's tools as another. The hub reads at most 32 MB
  per stdout line (past it the line is dropped and the task fails) and 4 MB per file a container gives back, with
  `--log-driver none`, so a container can no longer stall the hub or fill its disk through its output.
* **A brief cannot make the hub send files from outside `.parity/` to a container (#1013 review).** A path with `..`,
  or through a link, is refused. A golden recording, which every page-loop brief names, no longer hits the 64 MB cap.
* **A step's own git no longer hands its credential to what ran in its worktree (#1003 review).** After the
  transpiler's commands or an agent ran in the worktree of `template-bootstrap`, `workflows` or the transpiler, the
  step's `git add` ran a filter they could have planted with the organization's `GH_TOKEN` and every variable of the
  hub. Now `add`, `diff` and `commit` there run with no credential, and `fetch`, `push` and `ls-remote` through the
  planted-settings check of `remoteEnv`, as a dispatch's git does.
* **With sign-in, the hub's own `git` and `gh` calls for a migration use its organization's GitHub credential
  (#909).** These are the worktree fetch, the push of unfinished work, the page loop's PR and deploy reads and its
  `parity` steps, and the board's PR badges. The project-form launch and the general chat now need that credential
  too (`409` without it). The machine's logins are never the fallback, in the webhook's and
  the chat's polls either, and one organization's cached PR states are never served to another, with or without a
  credential; reading that cache does not open the credential. Nothing changes
  without sign-in.

* **The go-live steps in the hub (#965 g).** `runGoLiveSources` runs source drift, the benchmark and the QA sweep
  and files what they find; `runPerfOptimization` dispatches `perf-optimizer` once and measures its PR itself;
  `runGoLive` checks `parity readiness --cutover`, opens the go-live PR and parks one question each for the
  deploy, Actions and DNS. The hub merges and deploys nothing. The run loop does not call them yet.
* **The hub's gate compares a page's height with production's recording.** Without it, a fix that brought a page
  back to production's height was refused as a page cut short.
* **On Windows, a page's address can no longer carry an environment variable to Lighthouse.** There the command goes
  through cmd.exe, which also expands `%NAME%`: a link of the site under test such as `?k=%GITHUB_TOKEN%` would have
  sent that value to it. Such a URL is now refused. Percent-encoded addresses (`%C3%A3`) pass as before.
* **LLM calls through the Claude Agent SDK no longer have tools.** They were meant to run with none, but
  the option used only skips the approval prompt, so the model could still read files of the machine while
  it analysed the text of a third-party page. Calls through the Anthropic API or OpenRouter were not affected.

### Changed

* **The hub and the loops parse only what was appended to `events.jsonl` (#872).** They read the whole log a dozen
  times per decision and per request. `readEvents` now keeps what it parsed per file and reads the new bytes only; a
  file that was replaced, cut or rewritten is read again from the start. At 20,000 events a run decision went from
  130 ms to 33 ms and a page decision from 75 ms to 20 ms.
* **The prompts of the model calls name only the stacks the run has (#916 c).** `step-recovery`, `selector-discovery`,
  `section-understanding`, `explain`, `parity prompt` and the visual-diff prompt no longer tell every site it is a
  deco Fresh → TanStack migration, nor list VTEX, Shopify and deco markup for all of them. That knowledge moved to
  `skills/<name>/<stack>.md`, added when the stack is detected on the page (prod's platform for the purchase journey;
  a deco TanStack page by the rule `parity intake` uses) or recorded in the run's `migration.json` (`--plan-dir`,
  default `.parity`; `source.kind`, `target`). An unknown stack gets the base prompt alone.
  Measured before and after on the same inputs (a deco store, a FastStore store, an unknown store): selectors found
  are unchanged, and `explain` stopped naming stacks the store does not run.

* **The package carries the agent prompts and their knowledge (#907).** `dist/agent-kit/` holds `agents/*.md`,
  the `source-*` / `target-*` playbooks, `skills/knowledge/` and the other skills the prompts name, so the
  hub's dispatch works from an npm install with no parity checkout. In a checkout it still reads them from the
  repository root. Each dispatch now tells the agent where those plugin-relative paths resolve.
* **License: MIT → PolyForm Noncommercial 1.0.0, from 0.36.0.** Commercial use is reserved to deco;
  anyone else needs a written agreement. The last MIT version is **0.35.228** (`@decocms/catalog`:
  **0.1.3**), and every version up to it stays MIT. The minor bump means a `^0.35` range does not
  move to the new license on its own.
* **Reports, console output and `--help` call the two sides prod and cand** (`run`, `vitals`, `cache`, `journey`,
  `benchmark`, `css-trace`), no longer "Fresh" and "TanStack", which was wrong on any other migration.
  No stored key or value changed. (#916)
* **Findings report what was measured, not one stack's usual cause.** Causes and fixes for deco, TanStack, VTEX,
  React and Tailwind left the text of the checks, `audit`, `e2e` and `sweep`. A few stay where the page's own
  markers prove the stack. The rest is kept in `skills/finding-causes/`, one file per stack, which **no command
  loads yet**. Ids and summaries did not change, and a `parity accept --match` rule written on a removed
  sentence still accepts its finding. (#916)
* **Prompts moved out of the code (#916).** The instructions of every LLM call are now files in
  `skills/<feature>/SKILL.md`, shipped in the package. The text sent is unchanged. A missing file is
  an error, never an empty prompt.
  The prompts written for an agent followed: `MIGRATION_PROMPT.md` with its source and target
  playbooks, `parity prompt`, the Visual Diff prompt, the section fix request, the plan workers, the
  cockpit task and the hub's general chat. The measured data around them still comes from the code.

### Fixed

* **A launched migration can be started before the hub restarts.** The hub did not add it to the list its run loop
  route reads, so starting it answered "the run loop runs only on a migration on this machine".

* **A page loop card no longer stops while each refusal is about a new defect.** The router escalated a card at a
  gate's second refusal even when the first finding was fixed and the second was another one. A PR was stopped by two
  different, real security findings. Now `reviewer`, `security` and `qa` can return a blocker as
  `{rule, file, what}` (or with an `id`), and `review-verdict` carries the `keys` of what was found. A second refusal
  whose keys are all new gives the fixer another round, up to 4 refusals by one gate. The same finding twice still
  escalates, however it is worded, and so does any refusal in plain text, as before. No model compares texts.
* **A writer that finishes and reports `ok: false` (a fixer whose gate failed in its worktree) has its work pushed
  as a `wip` commit to its branch**, as an unfinished dispatch already did. Before, it stayed in the checkout. A
  container worker deleted it with the clone, and on any other machine the next round started without it. The
  `agent-stop` event records the commit (`wip.sha`, `wip.pushed`).
* **`parity gate` no longer blocks a change for an uncaught error the site already threw on another page.** A race in
  shared code lands on one page in the baseline and on another in the next capture, so a correct change could not
  pass. The cell now says where the baseline has it. A new exception and a section crash still block.
* **`qa` no longer refuses a PR for what the page already had.** The hub now gives it the base's address (`base_url`),
  and `parity heatmap --base` answers `identical` when base and candidate are the same picture but both have a size
  production does not. A fix of a page's title was refused because the page was already taller than production.
* **An install in one hub worktree no longer writes into every other worktree and the package cache (#844).** bun
  on Linux and pnpm hardlinked `node_modules` from their cache, so an agent's or a build's in-place edit there changed
  the same file in each sibling worktree, and bun gave the edited file to every later install (measured). The hub's
  agents and builds now install with `BUN_OPTIONS=--backend=copyfile` (not on macOS, whose clone is private) and
  pnpm's `clone-or-copy`: a clone (APFS, btrfs, XFS) still costs no disk, ext4 pays one copy per worktree as npm and
  yarn 1 already did; the warm cache keeps most of the time saved. Two yarn 1 builds of one migration no longer fail
  each other on the shared cache: the hub runs one yarn install at a time per migration, and a project whose
  `postinstall` runs another `yarn install` does not wait for itself.
* **With sign-in on, a step's commit keeps the machine's author again (#1026 review).** The settings carried over
  from the machine's git files now go in a file of parity's own (`~/.config/parity/git-kept.gitconfig`, read by the
  user alone) given as git's user file, not in `GIT_CONFIG_KEY_n`, which the `commit` of the template, transpile,
  scaffold and workflow steps drops: without them git guessed an author, or refused to commit. A repository's own
  `user.name` now wins over the machine's. An `http.proxy` with a password in its address is no longer carried over;
  set `HTTPS_PROXY`. `docs/hub.md` no longer says the empty `GH_CONFIG_DIR` hides a `gh` login kept in the keychain.
* **The page loop no longer refuses a fix for a visual difference the base branch already had.** The `deterministic`
  step passes `--base` to `parity heatmap` for `logic`, `perf` and `sensitive` cards, so a fix of a response header is not sent
  back for the footer's colour. A `style` card is still held to production itself.
* **`parity gate --golden` compares content section by section, and says when it did not.** New products elsewhere on
  the page no longer hide a section that lost its heading and link, a link the menu also holds no longer counts as
  kept, and a section whose campaign changed is no longer a loss. A cell whose server content was not compared says
  why. A drop in controls near production's count is excused only when it did not move away from it, and an answer of
  production that is not 2xx, or a page with fewer than three controls, is no reading of production.
* **A plugin run whose optimization found nothing does not get a second one from the hub.** The round before
  `perf.optimizeRound` says so in its summary.
* **The hub no longer takes itself for the plugin's session** after a session opened and closed in its own terminal.
* **`parity gate --golden` judges the server HTML by its content, not only by its size.** A fix that deferred two
  whole carousels passed because the page came near production's size, though production's server sends each one's
  heading and link and defers only the products. A section that loses more than 20% of the texts and links that
  production and the baseline both send is now a regression, and a smaller document that keeps them is an
  improvement, under production's size too. The baseline records the content (`content`); with an older one the size
  decides as before, and the output says the content was not compared.
* **`parity gate --golden` no longer refuses a fix that removes controls production never had.** A drop in links and
  buttons is a regression only when it also ends below production's own count. The hub's gate step and the fixer
  already pass the recording.
* **`parity gate --golden` reads production's height on phones and tablets right.** The recording's screenshots are
  taken at pixel ratio 1, and the height was still divided by the device's ratio, so production looked 2 to 2.6 times
  shorter: a page cut short counted as moving toward it.
* **`parity gate --golden` no longer refuses a page that stops server-rendering what production defers.** Server HTML
  that fell below half of the baseline is an improvement when it moved toward production's size and kept at least half of
  it; a page that collapsed against production too is still a regression.

* **An agent that worked in a container no longer reads as failed, nor as free (#967 e).** The dispatch names
  itself `parity:<agent>` in its start, stop and usage lines; the container worker kept only lines with the bare
  name, so every agent's own stop and cost were dropped. The loop then wrote its own `ok: false` stop, retried the
  card and parked it as "ended with no PR", and the budget never saw what the agent spent.
* **A fixer in a container gets the hub's gate baseline (#967 e).** No brief names `gate-baseline.json`, so it
  never reached the container, and a fixer there stopped every fix unpushed with `needs: gate-baseline`.
* **A from-scratch port starts without a person's help.** The transpile step goes on past `deco-migrate`'s exit 2
  (its smoke test failed after it wrote the tree and `MIGRATION_REPORT.md`) only with that tree and report there,
  and records the findings (`transpile-findings` event, `findings` on the outcome and in the commit), never as a
  clean transpile; every other non-zero exit still fails. It runs `bun install` before `bun run generate` and
  commits the lockfile, and pins `@decocms/blocks-cli` (`BLOCKS_CLI_VERSION`). Confirming the contract copies the
  form's target (platform, repo, commerce, hosting) into `target.*` where nothing is recorded. "run: candidate" is
  answered with the URL, which the run records as `parity.preview` (never production's own host); `workflows` records it itself when the migration
  branch is the default branch the control plane deploys. A page measured with `--golden` against this migration's
  own recording gets its score.
* **A port is judged by what it changed, not by a tree that was red before it (#967).** Right after a transpiler the
  target does not pass its gates, so every port was rejected for errors it did not cause, used up its attempts and
  became a question before the build step could fix the tree. Each gate now runs on its own: one that passed on the
  batch and fails with the port rejects it; one that already failed on the batch cannot judge it, so the port lands
  and its `land` event names those gates (`redBefore`), and the PR lists them. Exits are recorded by git tree
  (`port-gates`), so the base runs once and a landing killed after its check is not judged again. The build step
  now runs every gate after the build, and the PR opens only when all of them pass; a red gate goes to `builder`.
* **The run loop takes over a run the plugin started (#907).** Porting reads a `partial` component as still to
  build, not finished; the plugin's one perf optimization is not run again at go-live once its cards or the
  summary of its round are on record (before, `perf.optimizeRound` alone counted, #1012 review);
  `parity loop run --run` refuses to start beside a live plugin session in its pane, as the hub's start did; a
  contract the plugin confirmed as `supervised` parks one question naming how to hand it over, instead of
  waiting on a confirmation the hub refuses; questions left open before the first run loop are listed once.
  See "Taking over a run the plugin started" in `docs/migrate.md`.

* **An agent in a container gets the files its brief names (#1009 review).** Briefs were built with the hub's paths,
  and a container has none of the hub's disk, so a porter could not read its component and a fixer could not read its
  findings. Now every path a brief names under `.parity/` or `parity-output/` goes in with the task, the source
  repository goes in at `source.snapshot.sha` (a `git archive`: no history, no `.env*`), and the brief is rewritten to
  the container's paths in one place (`container-brief.ts`), and so are those files; what comes back is turned
  into the hub's paths again. The triager's issues and the card reviewer's review come
  back to the hub's path. A brief that names any other file of the machine, a source with no recorded cut, or more
  than 64 MB is refused before its container starts, with the reason.
* **The hub's page-loop and run-loop routes refuse a worker this machine cannot run (#1009 review).** They answer
  409 with the reason, as `parity loop page|run --run` do. Before, the page loop answered 202 and the reason reached
  only stderr, and the run loop ran its machine steps before failing.
* **`server-html:sections-unsettled` no longer names a section both servers sent whole (#1010 review).** A late
  link that several sections hold counted against each of them, so a header sent in full was listed next to the tile
  section that repeats its links. It now counts against the sections that
  are themselves mostly late, when there is one.
* **A credential without the `workflow` scope is refused before the first write (#1003 review).** The template copy
  and the transpiler's output carry workflow files, which GitHub refuses at the push: the preflight of each step that
  writes now refuses a classic token whose scopes lack `workflow`, unless `origin` is pushed over ssh. A fine-grained token or an App does not say its
  permissions; the run records that once (`credential-scope`) and goes on.
* **`phases/porting.md` no longer runs `deco-migrate` in the source repository (#1003 review).** It points at
  `phases/transpile.md`: on the migration branch, over the snapshot's archive.
* **Go-live sources that could hold a run for ever (#997 review).** After a clean sweep, a target with no
  `tests/qa` suite is swept again instead of failing `sweep regress` every round. One changed source file no
  plan component is built from no longer files the same drift card every round: what was carded is not filed
  again, and the leftover files are one question whose answer (`ported`, `deferred`) moves `reconciledTo`. A perf
  optimization try that ended nothing is recorded, so the run can count it.
* **The deployer cannot create a site on its unapproved pass (#996 review).** The first `deployer` dispatch no
  longer has `SITE_CREATE` (`DispatchInput.withhold`, refused in `PreToolUse`), and a site created on that pass
  anyway is a failure with a `site-create-unapproved` event, not a success.
* **A round's verification no longer loses its hunt or sticks on perf (#990 review).** Hunt drafts that
  `parity qa file` could not file leave no `hunt-end`: the next call files the same file without dispatching
  `hunter` again, and the round is `ask`, never `advance`, until they are filed. A run stopped before the
  hunter was dispatched writes nothing, so the resume hunts. A closing run of a hosted candidate with no perf
  reading is no longer kept as the round's measurement: it is measured again on the next call.
* **Porting never calls a component `done` that a merged PR left out (#992 review).** GitHub is read again
  before each landing, so a component ported while a person merged the batch's PR lands on a new batch and
  a new PR. A landing that still came after the merged commit (`headRefOid`) is recorded `port-stale`, its
  row is `pending` again, and it lands on the next batch without another porter. A PR closed and reopened is
  open again (the newer of `port-pr` / `port-closed` decides), and a second closing is asked about anew
  instead of opening a PR on the first "retry". A builder killed after its push leaves a fix that the next
  start builds: the lost run's `port-end` carries where it left the batch's branch.
* **An agent is told about `golden_dir` only when there is a recording (#995 review).** The hub's prompts
  named `.parity/golden` whether or not it held one, and since #995 the fixer passes `--golden` to `parity gate`
  when it is named: with no recording that is an exit 2 before any page is opened, and the fixer commits
  nothing. One helper (`goldenDir`) decides for the prompts and the hub's own steps, by the recording's
  `context.json`, not the folder. `fixer`, `qa` and `porter` measure against `prod_url` without it.
* **The page loop reads its PR again after a writer (#992 review).** A PR merged or closed by a person while
  its fixer worked was judged on its frozen head, and its merge asked for again.
* **`parity eval run` runs the plugin commit it records.** A `dist/` built at another commit, or an
  untracked file in the plugin checkout, made `sideVersion` name a plugin that did not run. The build now
  records its commit in `dist/build-commit`, and a run refuses a build of another commit and an untracked
  file. `--build` installs and builds the checkout at the pin, so an older commit can still be measured.
* **`parity eval report` no longer pools two versions of one side.** A task whose plugin runs carry more
  than one `sideVersion` is `inconclusive`, with a note.
* **The `eval run` agent no longer reaches the scoring of a parallel run.** It gets a `TMPDIR` of its own,
  and calls that name the results directory (`results.jsonl`, `scores/`), a scoring checkout or
  `git -C . push` are refused.

* **The hub's route list can be edited without sign-in.** Its read asked for the admin token, which the
  page sends only with the save, so the editor stayed read-only for good. It now opens wherever the hub
  has an `--admin-token`, as the capabilities editor does; the save still needs the token. Through
  another hub it stays read-only.

* **Platform detection no longer guesses (#916).** Bootstrap's `fs-5` classes read as VTEX FastStore
  (now: `data-fs-*` attributes, the rule `parity intake detect` uses), and any page with four
  `data-section` attributes read as deco (now it also needs a deco-only marker). A platform we do not
  know no longer means "content site": a home with its own cart, checkout or buy button is `commerce`,
  so **a store on an unknown platform now gets the purchase journey and the PLP/PDP checks it was
  silently missing**; pass `--profile content` to keep them off. `run` prints the profile with its
  signal, `benchmark` does the same for its journey, and an unknown platform is printed as `unknown`. `learned-selectors.json` keys are unchanged;
  a site whose platform changes reads the entries of its new key.
* **The hub's route list is on the desktop overview too (#928).** Only the phone layout drew the
  "Rotas do escopo" editor, so on a screen 1024 px or wider the list could not be seen or changed.

### Added

* **`parity loop run`: the hub's loop for a whole migration, experimental (#965).** Alone it prints what the
  run router would do next and starts nothing. With `--run` it holds the run's lease and walks the plan's
  pages one at a time, active milestone first, each through the page loop in the same process. A phase the
  hub has no code for yet (discovery, setup, porting, verification, go-live) is parked as a question naming
  the phase and its phase file; the run goes on to the next phase the person names, never skipping one. An
  empty plan is a question, not a finished run. Killed at any point, it goes on from its record, and it
  never carries the same decision out twice on the same record. On the account's usage limit it waits, holding
  the lease, until the reset time on record or the next probe, says until when (`run-loop-wait`), and goes on by
  itself. A page whose loop reached its target, with a measurement on record to show it, is written `done` in
  the plan with that measurement (`closed`, additive; carried by `parity capture`'s merge), `currentPage` and
  `activeMilestone` move on (`page-closed`, `milestone-change`), and a later run below target reopens it
  (`page-reopened`); a person's `done` is never reopened. Merging stays with a person. See `docs/migrate.md`.
* **With sign-in, an approval only a person can give (#905).** The hub seals an approval's answer given by a
  signed-in admin (an HMAC under a key that lives only in its memory, bound to the migration, the question, the
  call that was shown and the decision), and a dispatch the hub runs takes a yes only with an unused seal. A line
  written by a script, a replayed or copied answer, an edited request and an edited list of used approvals are
  refused (`approval-refused` event) and the approval is asked again; so is every approval after a hub restart.
  New: `POST /m/<id>/api/loop/page`, a page loop run inside the hub (admin, sign-in only), `seal` on the answer
  line, `sealed` on `GET /api/approvals`. **With sign-in, `parity loop page --run` takes no approval: the call is
  refused, and the loop that needs one is started from the hub.** Without sign-in nothing changes, and the
  Approvals screen now says that nobody who answers is verified.
* **Approvals screen in the cockpit and the MCP App (#906).** What an agent may not do without your yes, pending
  and decided: the risk, the call as it would run, who decided (a person or a delegation) and a link to the step
  that asked. An answer counts only for the content that was on screen, the first of two wins, and with sign-in it
  is recorded under the person's e-mail. The conversation of an agent the hub ran is now readable in Sessões, from
  its step ledger. New: `GET /api/approvals`, MCP `APPROVALS`, `revision` on `QUESTIONS` and `ANSWER_QUESTION`.
  **Through the hub, answering a `q-approval-*` question without its `revision` is refused.**
* **Step ledger: every step of an SDK dispatch is recorded (#904).** `.parity/steps/<dispatchId>.jsonl`
  holds what an agent did, step by step, mapped from the Claude Agent SDK stream: redacted before the
  write, numbered per dispatch, with every loss reported as a gap. Library only for now; the hub's
  dispatch is its first writer. The SDK is pinned to 0.3.358. The shared redaction now also covers
  quoted JSON values, prefixed names (`DB_PASSWORD`), `Basic` credentials, cookies, passwords in URLs
  and PEM keys. See `docs/migrate.md`.
* **`dispatch()`: the hub can run one agent over the Claude Agent SDK (#905).** One agent, one task, one
  worktree, with a turn limit and a budget. A hook refuses a push outside the task's branch, a merge,
  a write outside the worktree and navigation outside the route scope; a CMS publish and a deploy
  wait for the owner's answer; unfinished work is committed and pushed to the task's branch and can be
  resumed. Library only: no command or screen calls it yet. The plugin's guards moved to `hooks/lib/`
  so both use one copy. See `docs/migrate.md`.
* **A dispatched agent has the MCP servers its front matter names (#907).** Context7 for now, so the agents that
  must look a library up can. A server that is not configured or does not connect is named in the `agent-stop`
  event (`mcpDown`), and the agent still runs.
* **The local worker: a task on a branch, in its own git worktree (#905).** One worktree per isolation
  key, one task at a time in it, work saved to the branch, and a worktree removed only when what it
  holds is on a remote. A build runs with an empty `HOME` and its own package cache. Library only. See `docs/migrate.md`.
* **`parity loop page <path>`: the hub's loop for one page, experimental (#905).** Alone it prints what the
  router would do next and starts nothing. With `--run` it does it: triage, fix, gates, re-measure, until
  the router stops. It holds the page's lease, records every decision and every step, and goes on from that
  record after a pause or a kill. A step only a person may do (a merge, a login, a checkout) is parked as
  a question whose answer is the step's outcome. The turn and budget limits per agent are provisional
  until #911 measures them. `questions.jsonl` lines gain optional `step`, `cards`, `page` and `round`.
* **Cockpit: the active organization is on every screen, and people in several switch it there.** A switch reloads
  every open tab from `/`, and the hub refuses (`409`) a call from a page that was opened in another organization, so
  a forgotten tab cannot write into the wrong migration. Members see the reason in place of controls the hub would
  refuse, operators see the migrations that have no `orgId`, and the MCP App says when the hub refuses it instead of
  opening empty (a poll that only fails keeps the last data on screen and says so). Without sign-in nothing changes, except that headers wrap on a phone. See `docs/hub.md`, "Sign in
  with Studio".
* **Claude credentials per organization (#909, part d).** With sign-in on, an admin adds, checks and removes the
  API keys of the active organization under Configurações › Contas do Claude. They are encrypted at rest
  (`PARITY_HUB_CREDENTIALS_KEY`, or a 0600 key file made on first use) and never shown again. Subscription sign-in is
  refused for organizations. **With sign-in on, launching a migration and the general chat now run on the
  organization's key and are refused without one**; they used the machine's own login. A hub without sign-in
  is unchanged. See `docs/hub.md`.
* **GitHub, VTEX CMS and Nuvemshop credentials per organization (#909, part d).** Under Configurações › Credenciais,
  with the same rules and the same encryption as the Claude keys. See `docs/hub.md`.
* **The page loop's agents use their organization's credentials (#909, part d).** With sign-in, each agent gets the
  GitHub, VTEX CMS or Nuvemshop credential its work needs and no other, and never the hub machine's logins. **A page
  loop is refused without the organization's GitHub credential**, and a dispatch without one its agent needs does not
  start. A command whose text takes a token out of its tool is refused (a guard, not a sandbox), and a catalog
  write waits for approval, as a CMS publish does. Without sign-in nothing changes. See `docs/hub.md`.
* **The migration timeline, in the browser's Activity screen and in the MCP App.** Items are grouped by day, and
  what arrives while you read further down waits behind a counter instead of moving the list. "Nothing happened
  yet", "nothing matches this filter" and "could not read" are different screens. In a host that offers them, the
  App also has a fullscreen button and "Perguntar sobre isto" on an event or a card, which puts it, redacted and
  marked as untrusted data, in the conversation's context without making the model act. The handshake now sends
  `appInfo`, without which a host on the official SDK refuses it. See `docs/hub.md`.
* **Capabilities in the hub.** The overview shows what the migration turns on and off, where each state
  comes from, and what a change stops (checks, flows, agents, go-live items, each with its reason)
  before it is saved. Saving needs the admin token and logs `capabilities-changed {by: "hub"}`; an
  invalid file is an error, never "all on". Go-live lists excluded items with their reason, apart from
  what passed. New: `GET|PUT /api/capabilities`, `POST /api/capabilities/preview`, MCP `CAPABILITIES`.
* **The hub's `dispatch()` refuses an agent whose capability is off (#903, part c),** before anything starts and
  with the recorded reason. An invalid `capabilities.json` refuses every agent. The plugin's own dispatch does
  not read it yet. See `docs/capabilities.md`.
* **Pages, Rounds and Go-live in the MCP App,** drawn with the browser's own components. Go-live is read-only
  there and says where the owner changes each thing. A failed read of the readiness list, the coverage, the
  routes or the time now says so, in the browser too, where it stayed on "reading" for ever; and with no run
  measured the readiness headline reads "Ainda não: nada foi medido". Links of the go-live list open their
  screen in the App, and a card opened there can be closed. See `docs/hub.md`.
* **Sessions and the agents' conversations in the MCP App.** The App has the browser's Sessions screen. In
  both, a tool call and its result are now one line, paired by id, and opening it shows the whole input and
  output; older messages load while scrolling up. `SESSION_CHAT` and `GET /api/sessions/chat` take
  `before` (a page's `older`) and `call`, and redact credentials, which they did not do before. "Nothing
  running", "no conversation recorded" and "could not read" are different screens, and `SESSIONS` and
  `GET /api/sessions` fail when `events.jsonl` cannot be read, instead of answering an empty list. See
  `docs/hub.md`.
* **The MCP App can read what the browser cockpit reads.** Every read route of the hub now has a tool
  behind it or a reason in one list, and a test fails on a route that has neither. New app-only tools
  (`visibility: ["app"]`): `NEW_SINCE`, `SESSION_CHAT`, `COVERAGE`, `SCENARIOS`, `QA_CHECKLIST`,
  `AGENTS_REPORT`, `ROUTES_SCOPE`. `NEW_SINCE` returns exactly the events after a cursor, also when the log
  is truncated or replaced; the App polls it every 3 s while an agent runs, every 10 s when idle and never
  while hidden, in place of reading everything every 10 s. An unreadable `events.jsonl` is now an error in
  `GET /api/events` too, not an empty list. `LLM_USAGE` applies `PARITY_PRICES`, and `COMPONENT_CARD`
  reads the PR state, like their routes. See `docs/hub.md`.
* **Hub: people sign in with deco Studio (`parity hub --sign-in-org <id> --admins <list>`), off by default.**
  Only members of that one organization get in; membership is confirmed again within 5 minutes, and access
  stops when Studio cannot confirm it. Admins are the people the operator names; everyone else reads. With it on,
  the shared token and the admin token open nothing (MCP clients and `parity chat say` included) and the side by
  side is off unless it has an address of its own, because the compared sites would run with the person's session. See `docs/hub.md`, "Sign in with
  Studio".
* **Hub: every migration belongs to one organization (`orgId` in `hub.json`), and `--sign-in-org` takes
  several.** Each organization sees only its own migrations; another's answers the same 404 as one that does not
  exist. A launched migration gets the launcher's active organization; **with sign-in on, a migration without an
  `orgId` is visible to nobody**, so add it to the entries you already have. Launching, the general chat and the
  Claude accounts are the operators' (`--admins`) until organizations have their own machines. Without sign-in
  nothing changes. The MCP tool `RUN_REPORT` no longer accepts a run id with a path in it.
* **Hub: the side by side works with sign-in, from an address of its own (`--compare-url`,
  `PARITY_HUB_COMPARE_URL`).** The compared sites are served on another hostname that never receives the session
  and answers no hub route, behind a one-use grant tied to the session, its organization and the migration.
  `https://*.compare.example.net` gives each migration its own host, and is required with several organizations.
  An address that would share the hub's cookies refuses to start. *Annotate* stays off with sign-in. Without the
  flag the side by side stays refused, as before; without sign-in nothing changes. See `docs/hub.md`, "The side
  by side with sign-in".
* **Hub settings redone on the design system, and four ways to add a Claude account.** `/settings` is now
  three tabs (Contas do Claude, Máquinas, Hub) built from `@decocms/ui` (surfaces, dialogs, sheets,
  confirmations instead of `window.confirm`/`prompt`), with the admin token behind a lock in the header.
  An account is added by **Login** (the hub runs `claude setup-token` under a PTY and relays the link
  and the code), a pasted **token**, an **API key** (leased into `ANTHROPIC_API_KEY`), or **imported**
  from the hub computer's own Claude Code login. Each row shows when and on which machine the account was
  last used, never a secret. Per-account **caps** on the estimated 5h and weekly allowance (default 100%).
* **`parity eval score` and `parity eval report`: measure two agents on the same fixed tasks.** A task
  file pins the start, the reference, the pages and a frozen production. `score` checks a finished
  commit out in a clean directory, builds and serves it, runs `parity run --golden` with the task's own
  parity config, runs the acceptance test taken from the reference, and fails a candidate that proxies,
  embeds or pastes production. `report` gives median, spread and cost per page that reached the target,
  and decides: a difference smaller than the spread is a tie, missing data is `inconclusive`. Neither
  runs an agent or calls a model. See `docs/eval.md`.
* **`parity eval score` scores a commit once more when its server answered 5xx.** The same build runs on a
  fresh server. A second clean attempt is the result; a second 5xx is a `fail` that names the requests. Both
  scores stay in the result (`retry`, `serverErrors`), a 5xx that production gives too does not count, and
  `parity eval report` shows how many results needed a retry.
* **`parity eval run`** runs one side's agent on an eval task and scores the commit it ends in. The agent
  starts from a fresh clone of the start commit with no path to the reference, in a session with none of
  the machine's settings, memory, skills or MCP servers, and with the task's model, budget, turns and
  minutes. Every started run is recorded with its tokens, cost, wall time, dispatches and interventions. A
  run with no commit is a fail, and a session that broke is inconclusive. Side `hub` cannot run fix tasks
  yet and says so. See docs/eval.md. (#911)
* **Prices for `claude-opus-5-6` and `claude-sonnet-5-6`** in the default price table (list prices of
  2026-12-29), so `parity usage` and `parity agents` no longer report their dispatches as unpriced.
* **Claude accounts managed from the hub (`/settings`, "Contas do Claude").** The hub keeps the accounts
  (token write-only, 0600, plus a no-secret `.accounts.json`): add, edit, park, remove; a plan type
  per account; time windows, role and model restrictions; an estimated usage meter. Sandboxes lease an
  account per process from `POST /api/claude-accounts/lease` with a per-machine credential (issued once,
  stored hashed, revocable, last seen; "Usar nesta máquina" for the same-host case) and report limits and
  usage, so a limit seen on one machine counts on all. `on-limit`, `resume-when-ready` and the Agent SDK
  provider use it when `PARITY_HUB_URL` is set; unset, the local pool behaves exactly as before. See
  `docs/hub.md`.
* **`parity probe`: one question about one page, in seconds, instead of a throwaway browser script.**
  `--sections` (section tops/heights per side, pairing, deltas), `--links` / `--images` / `--text`
  (multiset diff naming WHICH differ, normalised, scopable with `--within`), `--console --match`,
  `--requests --match`, `--select` / `--text-anchor` (box, computed style, ancestors, screenshot) and
  `--click` (what `elementFromPoint` hits, then a real click: URL, dialog, overlay, new errors). Both
  viewports per call; prod from `--golden` for everything a recording can answer. Every mode prints what
  it read; nothing-matched, a silent side, zero items and an empty diff on an infinite page are exit 2,
  never a pass. `html-structural-diff` now lists the first 10 links only on prod / only on cand in
  `details`. The orchestrator's fixer/porter dispatch checklist now carries `cand_url`, `pages`,
  `golden_dir` and the rule "measure with `probe`, verify with `gate`, never script a browser"; the
  fixer, porter and qa say the same and report `probeGap` when `probe` could not answer; the triager
  locates source files by name instead of reading them.

### Added

* **Autonomous migrations: confirm once, then run in a loop (plugin).** `discovery` now ends with a
  single run contract (source, target, scope, definition of done, budgets, where the candidate is
  measured, out of bounds, and who settles `as-is` / `upgrade`), persisted as `autonomy` in
  `.parity/migration.json`. Once confirmed, the orchestrator never ends a turn with a question: every
  former "ask the user" in the phase files is tagged `[ask:contract]`, `[ask:judgement]` (decided by
  the policy and logged as `delegated`, or parked) or `[ask:hard-stop]` (parked). Parked questions
  live in `.parity/questions.jsonl`; `/parity:decide` answers them; `/parity:status` lists them with
  the delegated decisions taken. A new `Stop` hook (`hooks/autonomy-loop.mjs`) keeps the session
  working while the contract is confirmed and work is left, with anti-spin rules: `stop_hook_active`,
  three continuations with no progress event (then `stalled`), background agents, parked-only,
  fix-round budget, usage-limit pause, and fail-open. Supervised mode and runs with no contract behave
  as before. Agents report choices in `PARITY_RESULT.decisions` and return `blocked` instead of
  asking. Round summaries are short and go to `.parity/rounds/<n>.md`; long waits are one blocking
  `runner` command.

### Added

* **`parity run --timings`: where a run's time went.** Prints one line per capture (navigation,
  load, networkidle, settle, probes, scroll with its skeleton wait, post-scroll, screenshot, box
  tree, HTML), the stage totals, the concurrency reached, the slowest flow steps and the slowest
  checks. Always recorded, additive: `PageCapture.timings`, `report.json` `timings.captures[]`, a
  `cand-health` phase split out of `checks`, and `CheckResult.syncMs` (a check's own synchronous
  time: `durationMs` of a check that does not await also contained the work of every check started
  after it, so a 1 ms check read as 57 s).
* **`parity run --flows none`: capture no flow.** For a fix loop that names its pages. The checks
  that read a flow report `skipped` (never pass) and the run carries a `flows-skipped` caveat. An
  empty `--flows` is still a typo. The fix-loop command and what each flag costs are in
  `docs/cli.md` ("The migration fix loop").


* **`parity timeline`: where a migration's time and tokens went.** Reads `<dir>/events.jsonl` and
  prints wall-clock per phase and round; per agent type the count, total, median and share of
  wall-clock, with the five longest runs; concurrency (time with 0, 1, 2, 3+ agents running);
  `parity run` / `gate` measurement time; pauses and token switches; score against elapsed time;
  and token use by agent type and run, kind (fresh input, cache read, cache creation, output), phase,
  round and tool, read from the Claude Code transcripts the events point at. `--json`, `--since`,
  `--round`, `--transcripts`, `--prices` (cost only when given). A start with no stop is listed as
  "still running or never reported", a run whose transcript cannot be read is "not measured" (never 0),
  and an empty or missing log exits 2 with "nothing recorded".
* **Agent lifecycle events (plugin hook `emit-agent-lifecycle`).** `agent-start`, `agent-backgrounded`
  and `agent-stop` are appended to `.parity/events.jsonl` during an active migration, from
  `PreToolUse`/`PostToolUse`/`PostToolUseFailure` on the Agent tool and `SubagentStop`. Only a short
  redacted task description is recorded, never the prompt. `parity run` and `parity gate` also append
  a `measure` event when `.parity/` already exists (they never create it).
* **Opt-in account-token failover for usage limits (plugin hooks).** With `PARITY_CLAUDE_TOKEN_DIR`
  set to a directory of two or more token files (one per label, `active` symlink), a usage-limit
  `StopFailure` marks the running label limited in `<dir>/.limits.json` (labels and reset times only,
  mode 600), repoints `active` atomically to the next unlimited label in name order and resumes the
  session at once with that token in the child's environment, emitting `token-switched`
  (`{from, to, limitedUntil}`). A limited label is not reused before its reset, at most one switch
  per label per hour, and when every label is limited the resumer waits for the earliest reset.
  Without a pool nothing changes. Not used for Conductor cloud resumes.
* **`parity gate`: a fast pre-commit regression gate.** Loads each page x viewport once (one browser,
  sequential, primed like `run`) and compares status, server HTML size, new section-crash / hydration /
  uncaught errors, page height after the scroll, interactive element count, server-rendered
  first-viewport sections and click-blocking overlays against `<dir>/gate-baseline.json`, a baseline of
  the candidate itself. Exit 0 no regression with at least one page compared, 1 regression, 2 could not
  judge (no baseline, cold or degraded candidate, nothing compared). `--update-baseline` accepts the
  current state and refuses when a page is unjudgeable. `capturePage` gains an additive `lean` option
  (skips vitals) and `PageCapture.gateProbe`; `fixer` and `porter` run the gate before every commit.
* **`parity run` notices a local candidate that degrades mid-run.** Priming records each URL's
  status, document bytes and time; after the passes the same URLs are re-requested once, in order,
  and compared (tolerances in `TOLERANCES.candHealth`). When the server is found degraded, a
  `cand-degraded` run caveat names the URLs with before/after numbers, one summary line is printed,
  `report.json.candHealth` records it, and every candidate capture that carries its own evidence
  (`PageCapture.candDegraded`, also in recordings) is withheld from all checks as `inconclusive`
  (`withHealthyCand`, applied in `runAllChecks`, so `parity replay` agrees). Captures without such
  evidence are judged live, and a consistent 404/500 is never treated as degradation. A local
  candidate also gets 2 simultaneous capture contexts in the extra-vitals and visual passes (prod
  keeps 4), and the link/SSR probes of `nav-links-health`, `footer-links-health`, `ssr-no-js`,
  `favicon-parity`, `plp-sorting` and `plp-pagination` wait 60s on a local URL instead of aborting
  after 8-15s, since an aborted request is what wedges a dev server's loader de-duplication.

* **`parity capacity`** answers "may one more heavy agent start on this machine now, and how many
  more?" so the orchestrator admits parallel fixers/porters by what the machine can carry instead
  of a fixed 5. Measures cores, 1-minute load, available memory (macOS `vm_stat`, because
  `os.freemem()` reads 2.0 GB where 5.3 GB is available; Linux `MemAvailable`, cgroup-capped),
  swap and free disk, then `slots = min(max, memory, cpu, swap, disk)`. An unreadable input caps at
  1 and is named, never read as headroom. Read-only; exit 0 admit, 1 no headroom, 2 could not
  measure enough. The orchestrator checks it before each additional agent and removes a fixer's
  worktree once its PR is merged or closed (disk was the binding constraint).

* **`first-viewport-ssr` check (html module)** answers "is what the user sees in the first viewport
  already in the server response, or does it arrive later?". A deferred header (a skeleton in the
  server HTML that client JS fills in) passed `ssr-no-js` (the rest of the page carried the text)
  and `lazy-section-presence` (the final DOM has the section on both sides). `capturePage` now
  compares, per top-level section, the final DOM with the navigation response's raw HTML (text,
  links, images, form fields; `<script>` payloads never count), matched by manifest key / landmark.
  Cand defers a first-viewport section prod server-renders: `high`. Both sides defer it: `medium`
  `first-viewport:improve:*`, worded as an improvement and left to the owner's `as-is` / `upgrade`
  call; no cap, never critical. A localhost cand whose every judged section is deferred (the page
  rendered client-side) is inconclusive. New optional `PageCapture.firstViewport`; older
  recordings and `--golden` files parse unchanged and judge inconclusive. Tolerances in
  `TOLERANCES.firstViewportSsr`.
* **`click-blocker-parity` check (visual module)** answers "can the user click the page on the
  candidate where they can on prod?". `capturePage` now samples a 5x5 grid of viewport points
  with `elementFromPoint` (one `page.evaluate`, at first-visit state, before the autoscroll and
  before any consent dismissal) and records the overlay each hit belongs to, whether it paints,
  and what sits beneath it. An overlay that swallows clicks on cand only is `high` when it paints
  nothing (a transparent layer is invisible to every pixel check), and also `high` when it is a
  visible modal or scrim blocking at least half the grid (`visibleBlockHighShare`); `medium` below. New optional `PageCapture.clickProbe`; older recordings and `--golden` files
  parse unchanged and judge inconclusive for this check. Tolerances in `TOLERANCES.clickProbe`.
* **`parity run --record <dir>`** saves the exact input the checks ran on (captures with
  html, resolved config, visual probes, screenshots incl. the prod noise-floor frame, and the
  fetches the checks made) as a versioned recording, the input a later replay needs. The run's
  result is unchanged. Contains full page HTML and screenshots: do not commit. See
  `docs/reports.md`.
* **Compared / passed counts per check and per module.** `CheckResult` gains optional `unit`,
  `compared`, `passed` and `inconclusive`; `moduleVerdicts[]` gains `counts` (one row per unit) and
  `checksCounting`. Populated for http-status-parity, html-structural-diff, network-summary-delta,
  image-loading-health, lazy-section-presence, web-vitals-mobile, banner-aspect-ratio,
  visual-regression-keyframes, purchase-journey-flow (and lighthouse-scores in `parity vitals`).
  Rendered in the CLI summary, the HTML checks and **Why NN?** tables and the `parity pr` modules
  table; `—` where a check or module does not count, `nothing compared` where it counted zero.
  Reporting only: scores, statuses and findings are unchanged. Old `report.json` files still parse.
* **`src/checks/tolerances.ts`** — one table of the pass/fail tolerances that were file-local
  constants and inline literals across `src/checks` and `src/diff`, each with a unit, a basis
  (`measured` / `spec` / `assumed`) and a note. No value changed.
* **Route discovery without a sitemap.** With no usable `/sitemap.xml` and no
  `--pages`, capture follows same-origin links (nav and footer first, then content,
  two levels, `robots.txt`-respecting), groups them into templates and captures one
  representative per template, capped. `migration-plan.json` gains `discovery`
  (`sitemap` | `links` | `explicit`, profile + evidence, templates with example
  URLs, what the cap left out). All plan additions are optional, so existing plans
  still load and `parity plan merge` carries them.
* **`parity replay <dir>`** re-runs the checks on a `--record` recording with no browser and scores
  them with the same code as `parity run`. `--expect` / `--update-expected` pin the outcome (check
  statuses, issue ids, verdict status) in `<dir>/expected.json`; exit 2 means nothing could be
  judged (never a pass). A request the recording never saw fails the check and is named. A corpus
  suite (`tests/corpus/corpus.test.ts`, `PARITY_CORPUS_DIR`) replays a directory of reviewed
  recordings kept in a separate private repository. See `docs/reports.md`.
* **Determinism test**: the same recording replayed twice must give identical checks, issues
  (ids, severity, details, evidence), verdict and score, order included; the corpus suite repeats
  that for every case.
* **`parity run --golden <dir>`** uses the prod half of a `--record` recording as the reference
  and captures only cand (`--prod` optional). Prod is not contacted at all: pages, flows, visual
  probes and the resolved config come from the recording, cand is captured at exactly the
  recording's page keys, and prod-origin `fetch` calls made by checks are served only from its
  fetch log. A prod request the recording never saw is reported as `golden.staleRequests` in
  `report.json` and exits 2. Validation (other prod origin, missing viewports, uncovered check
  selection, empty golden, `--pages` outside the golden) exits 2 before any browser work. Recordings
  now also carry the detected `platform` (optional; older recordings still load). See
  `docs/cli.md`.
* **`parity run` primes a local dev candidate** (`--cand` on localhost) before each capture pass:
  every distinct candidate URL is requested once, sequentially, in a real page (90s cap, nothing
  measured), so a dev server's first-request compile no longer happens under 4 concurrent
  captures. A capture that still never answered (status 0) is retried once, sequentially, after
  the pass (`PageCapture.retried`). When most warm-up/priming loads fail, the run warns at once and
  adds a `cand-cold` run caveat. The priming cost is its own `prime-cand` timing line;
  `report.json.candPrime` is new and additive. `--no-prime-cand` turns priming off. Remote
  candidates and prod behave as before. See `docs/cli.md`.

### Fixed

* **Hub: a host name that starts with `127.` is no longer taken for loopback.** `127.example.com` passed the
  `Host` check that guards a hub without a token against DNS rebinding.
* **A module that measured nothing no longer scores 100 (score v4).** A module whose checks were all
  `skipped`, or compared nothing, entered the average as a `pass` with 100 and lifted the score:
  `seo` at 50 beside an all-skipped `e2e` read 75, and `scenarios` did it on every run without
  `--scenario`. It is now out of `moduleVerdicts` and of the average, and named in the new
  `verdict.modulesNotMeasured` and on every surface that prints modules. Scores are equal or lower than
  before; `scoreVersion` is 4, so they are not compared with v3 runs. A run in which every module
  measured nothing is `inconclusive`.
* **A capture no longer waits out skeleton placeholders that never clear.** The autoscroll waited up
  to 1.5 s per step for any placeholder in the document, and the screenshot wait 5 s: a page with a
  few permanent placeholders (an image overlay) paid the whole cap on every step of every capture
  (22-35 s of a 50 s capture on the storefront profiled). It now waits for placeholders that are
  rendered and in the viewport, gives up on a kind that has used the cap more often than one of its
  elements was seen to clear, spends at most 20 s per page, and ends the screenshot wait once nothing
  is in flight and the page has not changed for 1.5 s; a resolving placeholder (request in flight, or
  the page still changing) is waited for in full. A full `parity run --golden` took a median 287 s
  against 404 s before. **Re-record a golden made before this**: a listing that used to be cut at the
  45 s scroll budget now reaches the growth cap, so its pair is reported as not compared instead of as
  a height difference between two captures cut at the same wall-clock.
* **`plp-pagination` no longer files "page 2 identical to page 1" for a requested PLP that already
  carries `?page=N`.** `--pages /category?page=2` handed the check a URL that was page 2 already, so
  "page 1" was page 2 and a healthy site got a critical.

* **`parity gate` was slow and reported regressions on an unchanged storefront.** Measured on a real
  production build served locally (8 cells, no code change between runs): ~200 s per run, and three
  cells `regressed` on page height (a listing and a search that append products on scroll read
  15 102, 28 498 or 41 564 px depending on how many batches landed). Two causes. (1) The scroll
  waited up to 1.5 s per step for "skeleton" placeholders, matched document-wide; a placeholder that
  never clears (an image overlay) made every step cost the cap: ~30 s on a home page that does not
  grow. (2) Height and element count were read after a walk that stopped on "the height stopped
  rising", plus a visit to the bottom that requested one more batch which landed after the reads.
  The gate now scrolls to a FIXED depth (`TOLERANCES.scrollGrowth.gateDepthViewports`, 4 viewport
  heights), skips the skeleton wait and the bottom visit, and reads height and counts there, so the
  reading does not depend on what the page would append or how fast it answers. Same build: 5 of 5
  readings identical on 7 of 8 cells (the eighth within 0.5%), 8 cells in ~27 s. A baseline recorded
  before this (no `scroll.depth`) is not comparable: height and element count come out
  `inconclusive` ("re-record the baseline"), never `regressed`. New rule: rendered controls in the
  first viewport (`viewportDropRel` / `viewportDropMin`), which catches a header that is still in the
  DOM but hidden. Additive: `ScrollGrowth.stoppedBy` gains `depth`, `ScrollGrowth.depthViewports`,
  `gateProbe.viewportInteractive`, baseline `scroll.depth` and `viewportInteractive` (all default
  null). The full `run` capture is unchanged.

* **Pages that append content on scroll no longer make two captures of the same page disagree.**
  Infinite-scroll listings gave different heights, element counts, srcset tallies and request volumes
  on every run (batches landing depends on timing), so `visual:height` (up to `high`),
  `html-structural`, `image-loading-health`, `network-summary-delta` and `parity gate` reported
  regressions on an unchanged candidate, and a listing at mobile cost 45 s while the scroll chased
  a page that kept growing. The autoscroll now counts growth events (rises of at least half a
  viewport while scrolled to the bottom), records `PageCapture.scrollGrowth`, and stops after a
  fixed number of them (6; 3 in `gate`): events, not time, so both sides stop after the same number
  of batches. A pair with an unbounded side gets no height finding and its count deltas are
  inconclusive; `gate` compares the height and interactive count read at the stop only when both
  captures stopped at the cap, else the cell is `inconclusive`. Older recordings and baselines
  without the field are judged as before (gate: those two rules are not judged against an
  unbounded capture).
* **`html-structural-diff` no longer reports `scripts: 81→7` as `high` on a staging/local candidate
  without the tag manager.** The inline `<script>`s prod has and the candidate lacks (written by the
  tag manager and pixels) are set aside and listed in `html-structural:staging-vendors`, as the
  third-party scripts already were; scripts with a first-party `src` and inline scripts the candidate
  has more of still count. `--cand-is-production` is unchanged.

* **A dev-server candidate no longer fails the run on numbers the dev server itself produces.**
  `cache-coverage` ("22 cacheable requests are not cached", hit rate down 54 points),
  `network-summary-delta` (request volume 7x prod) and `web-vitals-mobile` were filed live against
  a Vite dev server, while the `cand-dev-server` caveat said those numbers were not representative.
  When cand is on a loopback host AND its captures show the dev toolchain (`/@vite/client`,
  `/@react-refresh`, `/@id/`, `/node_modules/.vite/`, Next/webpack HMR, raw `/src/*.tsx` requests,
  or the dev client tag in the HTML), the cand-derived findings of those checks, of
  `lighthouse-opportunities`, of `lighthouse-scores` (performance category only) and of
  `cookie-cep-modal-cls` are `inconclusive`: kept with a note, out of the score, check `warn`
  rather than `fail`, pairs counted as inconclusive. A request that 404s, a lost deco section, an
  accessibility score drop etc. stay live. A production build served on localhost is NOT a dev
  server and keeps every finding (it now gets an info `cand-local-build` caveat instead of
  `cand-dev-server`). The verdict is derived from the recorded captures, so `replay` / `--golden`
  agree; no new recorded field.

* **The compared / passed counts agree across checks again.** Three changes that each assumed
  the others were already in: a pair a not-captured guard (`withCapturedPairs`) withholds now
  lands in the check's `inconclusive` count (a check that does not count stays uncounted);
  `visual-regression-keyframes` counts a height-differs page as compared-and-not-passed and every
  other `failed` page as inconclusive, even when a live `visual:sections` finding names it, so the
  check agrees with the "N not compared" split line; and the page-height severity scale moved
  into `TOLERANCES.visual` (`heightLowMaxPx`, `heightLowMaxPct`, `heightHighMinPct`). No tolerance
  value changed.

* **A candidate page that was never captured is no longer a status divergence.**
  A capture that recorded no HTTP answer (status 0: timeout, refused connection)
  made `http-status-parity` file a critical `prod=200 cand=0`. It is now one
  inconclusive `http-status:not-captured:<page>` finding naming the side and the
  capture's duration, the pair is not counted as compared and the check is `warn`.
  Pair-diffing checks with no HTML guard (console, network summary, web vitals,
  redirects, third-party scripts, analytics beacon) withhold such a pair through
  `withCapturedPairs`. The run gains a `cand-pages-not-captured` /
  `prod-pages-not-captured` caveat listing the paths. A real 404/500 is unchanged.
* **A section crash is no longer labelled `[hydration]`.** The console classifier
  matched `/hydrat/` and the `useDevice`/`usePlatform` hook names anywhere in the
  message. Hydration now means React's own messages (and minified #418/#423/#425);
  an error-boundary crash is `[section-crash]`, same severity, with the section
  and thrown error in the summary and a note that stack line numbers come from the
  capture-time build. Issue ids are unchanged.
* **A page-height difference is a finding.** Same width, different height was an
  inconclusive low issue that cost nothing, so a candidate missing half a page
  could out-score one that matched. It is now `visual:height:<page>` (low under
  50 px and 2%, high from 10% of prod's height), still without a pixel diff, and
  `visual:inconclusive:<page>` is no longer emitted for those pages. The run
  summary splits not-compared pages (`height differs` / `not captured` / `other`).
  Scores of runs with such pages go down; that is intended.
* **`Issue.page` is the `path::viewport` key everywhere.** plp-pagination,
  plp-sorting, not-found-parity, pdp-breadcrumbs, pdp-gallery-related,
  cookie-cep-modal-cls, footer-links-health and http-status orphans filed a full
  URL; it moved to `details`.
* **`parity capture` no longer inventories placeholders as if they were the page.**
  On a deco (Fresh + htmx) content site the plan listed 4 of the home page's 10
  sections, 2 pages of a 13-route site, one section twice, and names that
  contradicted the markup (an about-us block named `cta-banner`, video embeds
  `testimonials-carousel`, a blog listing typed `plp`). Four causes, each fixed:
  - Sections are found by what the page declares: `data-manifest-key` /
    `data-section` give the component its name and a `liveType`, with
    `nameFrom: "manifest"`; guessed names are `nameFrom: "heuristic"` and the LLM
    relabel pass never touches a declared one.
  - One component per live section: a lazy wrapper holding only the section is
    recorded as `wrapperSelector`, and the list/slides inside a section become its
    `children` rather than sibling rows.
  - Deferred sections are resolved before inventory (scroll, then a direct request
    of the `hx-get` URL, nested, depth-capped). Each component records
    `deferred: rendered | fetched`; each page records a `deferral` with counts and
    the unresolved selectors, and `complete: false` marks a partial inventory.
    `parity html` resolves them too (`--no-resolve-deferred` opts out).
  - Per-component screenshots cropped the shared full-page capture at
    viewport-relative coordinates after scrolling the component into view, so every
    component below the first screen showed the wrong region (a neighbouring
    section). The crop now uses page coordinates.
* **Page kind has evidence.** A storefront kind (`plp`, `pdp`) is only assigned on
  a `commerce` site profile; a content site's listing or about page is `other`.
  `pages[].kindEvidence` records the decision. `category-auto` no longer hard-codes
  `plp`.
* **`checks[]`, and the `issues[]` derived from it, are in registration order** instead of
  completion order, so `report.json` and the JSONL stream no longer reorder between runs of the
  same input. Results still land in the crash-safety array as each check finishes.

### Changed

* **A missing tag manager is one finding per page, not four checks' worth.** `analytics-beacon-parity`
  reports `analytics-beacon:tag-manager-absent:<page>` when prod loaded the GTM container and cand did
  not, naming the container and the tags that go with it (replaces the per-tag
  `analytics-beacon:missing:*` ids on that page; with the container present on cand they are
  unchanged). `third-party-scripts-parity` lowers analytics/marketing vendor origins explained by it
  to `low` + `inconclusive` (other missing origins keep `high`), and `html-structural-diff`
  discounts those vendors' `<script>` tags from the script count and lists them once in
  `html-structural:tag-manager-scripts`. Shared helper: `checks/lib/tag-manager.ts`.
* **A local dev server counts as a staging host** (`localhost`, `127.0.0.0/8`, `[::1]`,
  `*.localhost`, prod not local), so the existing staging leniency applies there without a noindex
  signal; `--cand-is-production` turns it off. On a dev server the consolidated tag-manager finding
  is `low` + `inconclusive`.

* **`parity run`'s visual module runs on the `parity heatmap` engine — no LLM.**
  The old pass sent screenshot pairs to a vision model and filed what it said.
  On real runs it invented findings — a stat card on neither side, prod and cand
  swapped, a "section empty" that was a lazy load mid-flight — and a different set
  each run, so the score was not reproducible. Now every visual issue is a
  measured region: zero-tolerance pixel diff with prod's own motion masked out,
  named by the box-tree delta under it (`[offset] button "Grab Yours Now!" sits
  18px further down than prod (rect.offsetY: 572px → 590px)`). Same pages in,
  same findings out. Severity per region: `horizontal-overflow` high,
  `image-source` low, otherwise high ≥ 50,000 differing px, medium ≥ 2,500,
  low below; a uniform horizontal shift of several items of one list (a
  carousel track at a different position) is low. A page that cannot be compared (different heights, fonts loading,
  too much motion) is `failed` → an inconclusive issue, never a pass; a pass
  that compared nothing is flagged as such, and `parityOk` needs ≥ 1 page.
* **Visual Diff tab** shows prod · cand · diff and the element/property/px list,
  with a `parity heatmap` command per page. Its visual prompt is the heatmap's
  findings in `parity heatmap`'s report shape. Visual Diff and Prompt LLM tabs
  are no longer hidden without an LLM.
* `report.json` is additive: `visualDiff.results[]` gains `engine`, `findings`,
  `diffPixels`, `noiseFloorPixels`, `maskedCoverage`, `reason`; old reports with
  LLM `differences` still render.
* The visual pass captures at `deviceScaleFactor: 1` (what `parity heatmap`
  compares) and no longer turns itself off when no LLM provider is configured.
* `parity heatmap` attributes the cand-side region of a moved element (where cand
  put it) instead of reporting it `unattributed`.

### Removed

* The vision-model visual diff (`src/llm/visual-semantic-diff.ts`) and its
  cross-run verdict cache. `--no-cache` / `--clear-cache` are kept as no-ops so
  existing scripts still parse.

## [0.28.1] — 2026-08-24

### Fixed

* **`PARITY_STUDIO_URL` accepts a full MCP endpoint.** Studio deployments are
  org-scoped (`https://studio.decocms.com/api/<org>/mcp/self`), and the client
  appended `/mcp/self` to whatever was set — hitting the root path instead, which
  404s on a real deployment. It now uses the value as-is when it already points at
  an `/mcp/` endpoint and only appends for a bare host. Note that on an org-scoped
  URL the **organization comes from the URL**, not only from the token.

## [0.28.0] — 2026-08-24

The Studio board stops being a one-way report: the client can now see the fixes
that landed and talk back on a card, and what they say enters the flow.

### Added

* **`parity plan notes` — the client's input channel.** Reads the comments the
  client leaves on a page's card (`TASK_BOARD_COMMENT_LIST`), so *"this product
  card should match the Brazil site, not Ecuador"* becomes a proposed
  `set-reference` + `set-status upgrade` — exactly what those exist for. `--post`
  writes a confirmation back on the card so the client sees their note became a
  decision; our comments are prefixed and skipped on the next read, so a
  confirmation never returns as fresh input. Notes are **proposals**: `as-is` and
  `upgrade` still need the user, since only they get to say "stop working on this".
* **Fix cards (`parity plan board --fixes <file>`).** Mirrors the fixes a client
  would recognise as their own cards, with the PR URL in the description and
  `closed` rendering as `done` — "we fixed X" without them reading GitHub. Scoped
  on purpose: lint, bundle and infra findings bury the board that is supposed to
  show progress.
* **`--repo <owner/name>`** stored on each card, so the board knows where the work
  lives.

### Changed

* **Cards are anchored by id, not title.** The card id is stored on the page
  (`PlanPage.boardItemId`) and carried across a re-capture by `mergePlanDecisions`.
  Without it, renaming a card orphaned the client's comments and the next sync
  built a second board. Titles are now the plain page path — the previous
  `[host] /path` prefix existed only because the item was thought to have no repo
  field; it does.
* **Orchestrator: a `client-notes` step** at the start of each page cycle when the
  board goes to the Studio — read notes, propose the plan change, ask, apply,
  confirm on the card. A note that cannot be acted on is answered, never left
  silently unread: the client is watching that card to know they were heard.
  (`migration-orchestrator`)

## [0.27.0] — 2026-08-21

### Added

* **`parity plan board` — the migration as a per-page kanban.** Every sampled page
  sits in a lane (`triage` | `backlog` | `building` | `review` | `done` | `skipped`)
  with the components blocking it. Lanes are **derived** from `pagePlan`, never
  stored, so a page cannot read as done while a component it needs is missing —
  the failure mode of the hand-typed page status. Two lists sit outside the lanes:
  `shell` (global components, reported once because they block every page instead
  of repeated per card) and `no page` (components the code defines that no sampled
  page uses — common on `deco-fresh`, whose source inventory walks `sections/*.tsx`
  with no page association; listed rather than hidden). `--json` for the
  orchestrator. Plans predating page/component edges degrade to `triage` rather
  than claiming false readiness.
* **`--board studio` — mirror the board into the deco Studio task board.** One card
  per page in the client's org, so progress is visible without a terminal. Lanes map
  onto the board's five fixed columns; `skipped` gets no card. Talks to the Studio's
  `/mcp/self` endpoint with plain JSON-RPC over `fetch` (the MCP SDK would be a
  dependency for one POST). The token decides the org — the task board tools take no
  org parameter. Re-running does not duplicate: the sync lists first and matches on
  title, then updates. **It never fails a run** — unset or unreachable Studio prints
  the terminal board and exits 0.

### Changed

* **Orchestrator + plugin integration.** `reconcile` now shows the board next to the
  inventory and uses it to pick what to work on (the page furthest along that is not
  done — finishing a page beats starting three); the per-page cycle refreshes the
  board when a page closes and holds to one page at a time. `discovery` asks where
  the board goes (`terminal`/`studio`) and **always** asks which stage the run is in
  rather than silently defaulting, which is how a team building components ended up
  with a queue of bundle-size and analytics issues. It also asks for `target.dir`
  when it cannot resolve one. New `--stage` and `--board` arguments on
  `/parity:migrate`. (`migration-orchestrator`, `commands/migrate`)

## [0.26.0] — 2026-08-21

Fixes the failure mode found running the plugin on a mature FastStore target
(a FastStore POC): the run filed 13 issues and opened 5 stacked PRs — i18n,
`:global()`, `rgba()` tokens, GA4 analytics, JSON-LD — and **zero** about the
work actually in progress (missing components, pages without content). Root
cause: `.parity/migration-plan.json` was never persisted, so the triager had
nothing to compare against, reported no missing components, and the orchestrator
degenerated into a CSS/perf linter over whatever the repo contained — while
reconcile imported the target's whole polish backlog as issues.

### Added

* **`parity plan status`** — the migration inventory. Prints components settled
  (no work needed) vs remaining, and pages done vs **awaiting CMS content**,
  with `--json` for the orchestrator. This is the "what's actually left?" view
  that was missing.
* **Page readiness tracking.** `pages[]` rows now carry a `status`
  (`pending` \| `code` \| `done` \| `skipped`) flipped by **`parity plan
  set-page-status <path> <status>`**. `code` means the route/sections exist but
  the CMS has no published content — on FastStore the most common real state,
  and previously not modeled at all (code-complete was indistinguishable from
  page-complete). Plans written before this read as `pending`.
* **`partial` component status.** A half-wired section (CMS schema with no
  `index.tsx` registration, or the reverse) is neither pending nor done;
  reporting it as `pending` sent a porter to redo finished work.
* **Stage scoping (`state.stage`: `components` \| `pages` \| `polish`).** Scopes
  what `triage` reports and what gets imported from the target's backlog, so a
  run works on the current goal. In `components`/`pages`, CSS tokens, i18n, CLS,
  perf/bundle, analytics/GTM, SEO and a11y contrast are **deferred, not filed**
  (listed as deferred so nothing is silently dropped). (`migration-orchestrator`,
  `triager`)

### Changed

* **Reconcile hard-gates on the plan.** The orchestrator must verify
  `<target.dir>/.parity/migration-plan.json` exists before `porting`/`triage`,
  classify every page's readiness, and report `parity plan status` to the user
  before doing any work. Backlog import is now stage-filtered instead of
  wholesale. (`migration-orchestrator`)
* **`triager` is stage- and platform-scoped.** Runs only the checks the stage
  allows, returns a `deferred` list for the rest, refuses to survey when the plan
  is absent (returns one critical issue instead of lint findings), and skips the
  deco-fresh-only checks (`.deco/blocks/`, `.deco/sections.gen.ts`) on
  `faststore-v4` where those paths do not exist. Missing-section detection now
  matches by concept and distinguishes `partial` from missing. (`triager`)

## [0.25.1] — 2026-08-20

### Fixed

* **FastStore v4 target skill: Content Platform, not legacy Headless CMS.** The
  `target-faststore-v4` skill (and the orchestrator's discovery blurb) only knew
  the legacy `faststore cms-sync` → Headless CMS flow. On FastStore v4 today
  Headless CMS is LEGACY; the current content path is the **Content Platform**
  (`vtex content` / `yarn cms:content` to upload schemas), and real content
  previews locally via **`/api/preview`** against a CP branch. Corrected both
  files to lead with CP (legacy path kept, labeled), and clarified that
  `faststore dev` runs locally with **no** account access — only real CONTENT
  needs the account, not the app. Fixes misleading "faststore needs cms-sync to
  render" guidance. (Skill/knowledge only; `porter`/`triager` inherit it via
  `target_skill_path` — no agent change.)

## [0.25.0] — 2026-08-20

### Added

* **Stacked-PR fix mode (`budget.stackPrs`).** The `fix` phase can now chain fix
  PRs instead of merging them: each fix branches off the PREVIOUS fix's branch
  (`fixer` takes a `base_branch` and opens the PR with `gh pr create --base`), so
  the **top of the stack accumulates every fix and its per-PR preview deploy
  shows all fixes together** — one combined preview to review before landing
  anything. Nothing is merged; a new `stack-review` terminal reports the ordered
  stack + the top PR's preview URL and hands off (merge bottom-up, delete
  branches last). Default stays **merge mode** (independent PRs off `main`, one
  at a time, with the `fix → parity` re-score loop). Set at `discovery` when the
  user asks to stack fixes / see one preview with all fixes / not auto-merge.
  Orchestration-only change — no CLI behavior change (version kept in lockstep).

## [0.24.0] — 2026-08-20

### Added

* **Live-capture sanitization (`sanitizeDetectedComponents`).** `parity migrate`
  against a live-only site (no source repo — e.g. a VTEX IO storefront) used to
  emit DOM plumbing as migratable components: `main-wrapper`, `portal-root`,
  `overlay-container`, `modal-overlay`/`modal-dialog`, plus a separate row for
  every spelling of the same shell (`header` + `site-header`; `navigation-menu` +
  `main-navigation` + `navigation-mega-menu`; `footer` + `site-footer` +
  `footer-content`). A post-detect pass now (1) drops roles built entirely from
  structural-wrapper tokens and (2) canonicalizes global synonyms to one
  `header`/`nav`/`footer` each — so `isGlobalRole` scopes them correctly and the
  plan stops listing ~11 phantom/duplicate components. Content in a wrapper
  (`newsletter-modal`, `product-hero`) is preserved; only all-structural roles
  are dropped. Runs for both the heuristic and the LLM-refine path.

### Changed

* **Orchestrator: reconcile-only mode when the target already exists.** When
  `scout` classifies the repo the user points at as an already-scaffolded
  `faststore-v4`/`tanstack-deco` target, `repo-setup`/`template-bootstrap` are
  now explicitly skipped (re-scaffolding would clobber real work) and the source
  is the legacy live site. (`skills/migration-orchestrator`)
* **Discovery: never use the target's own staging as the parity `prod`.**
  `find-prod-url` now rejects `*.vtex.app`/`*.myvtex.com`/`*.deco.site`/
  `*.workers.dev` hosts (that's the candidate, not the legacy source), scans
  `.env(.example)` for a legacy-gateway URL, and flags locale/currency/country
  config that disagrees with the live host's market. Reconcile guidance now
  says to match plan rows to target sections by CONCEPT, not just string, so a
  mature target isn't misread as ~2 done / 25 pending. (`skills/migration-discovery`)

## [Unreleased]

### Added

* **Deco page-discovery fallback.** When a site ships no `/sitemap.xml` (404) — common on deco storefronts — `resolveSitemapUrls` falls back to the deco pages loader (`/live/invoke/website/loaders/pages.ts`) to discover CMS-configured content pages instead of collapsing to just the home page. Page-discovery callers (vitals/run/cache/benchmark) get it automatically; the SEO audit opts out (`decoFallback: false`) so it still sees — and reports — the true sitemap state. (#264)
* **SEO absolute-gap insights** in `seo-deep-audit`, surfaced even when prod and cand share the gap (a migration is the moment to fix): `seo:sitemap-absent` (neither side serves `/sitemap.xml`), `seo:robots-no-sitemap-directive` (robots.txt declares no `Sitemap:`), `seo:llms-txt-absent` (no `/llms.txt` manifest for AI crawlers). SPA `index.html` fallbacks served for these routes are correctly treated as absent, not present. (#264)

### Changed

* **`parity vitals` now measures via Lighthouse by default** (Slow 4G + 4× CPU throttle), so its numbers match PageSpeed instead of the optimistic warm Playwright collector — the root cause of "run says 100 but PageSpeed fails". Runs in two ordered phases: a fast parallel Playwright pass (HTML/cache/network structure) then a low-concurrency Lighthouse pass (Lighthouse *measures* CPU, so parallel runs contend and inflate results). `--no-lighthouse` restores the fast unthrottled collector for iteration; `--lighthouse-concurrency <n>` tunes the cap (default cores/2, capped 2). (#264)
* **Lighthouse category scores.** `parity vitals` (Lighthouse mode) now runs `accessibility`, `best-practices` and `seo` alongside `performance` (same run, cheap static audits) and surfaces all four as 0–100 PageSpeed-style chips (prod vs cand) in the Vitals tab + `report.json` `lhScores` + `vitals.json` `scores`. Previously it captured performance only. (#264)
* **`lighthouse-scores` check — parity-or-better on every category.** Flags when a cand Lighthouse category score drops below prod (beyond 3-point jitter), not just performance — e.g. accessibility 90→76. Enforces the migration goal of equal-or-better across performance/accessibility/best-practices/seo. New `a11y` issue category. (#264)
* **Vitals report polish.** Category scores now render as PageSpeed-style SVG ring gauges (cand as the gauge, `prod N · ▲/▼Δ` beneath so "equal or better" reads at a glance), matching the benchmark report's visual language. (#264)
* **`agentic-nav` check + "Navegação agêntica" report panel.** A composite mirroring PageSpeed's in-development category: (1) agent accessibility — Lighthouse accessibility-tree audits an AI agent relies on (`button-name`, `link-name`, `label`, `image-alt`, `aria-*`), with failing elements listed; (2) llms.txt quality — a well-formed `/llms.txt` per llmstxt.org (H1 + sections/links; SPA HTML fallbacks rejected). Renders a passed/total tally + per-pillar detail in the Vitals tab. (#264)
* **Lighthouse opportunities are now preserved and surfaced.** The actionable audits Lighthouse already computes (render-blocking, unused JS, oversized images, lazy LCP…) are deduped across cand pages, persisted on each `PageCapture.lhOpportunities` + in `vitals.json`, and rendered in the report's Vitals tab (biggest savings first) — reaching both the user and the `perf-optimizer` agent. TBT is now carried on `WebVitals` and shown when present. (#264)

## [0.22.0] — 2026-08-19

### Added

* **`parity benchmark` — User Navigation Benchmark.** A client-facing before/after story for a Fresh→TanStack migration: a scout validates a PLP + PDP that work on **both** sites, each side warms the edge + browser cache (returning-visitor model), then a real journey (home → hamburger menu → PLP → paginate → PDP → product→product SPA shelf hop → optional colour-variant switch) is measured N× (median), timed by wall-clock from the click to the first product image rendering. Emits **one self-contained HTML report** (PT/EN, mobile/desktop tabs, per-page/per-technology pagination, scrollable full-page prints, an `(i)` methodology panel, and an error banner for broken steps) plus Lighthouse Web Vitals and a full HAR per side. (#219)
* **Reusable Lighthouse runner** (`src/engine/lighthouse.ts`) — real mobile/desktop devtools throttling with NO_FCP retry, extracted from the store-g vitals spike. (#219)

## [0.21.0] — 2026-08-17

### Added

* **`parity migrate` now covers the whole store, not just the home page.** It samples extra pages per kind from the classified sitemap (`--sample`, default `plp=2,pdp=2,other=3,search=1`, capped at 15) — including **institutional** pages (`other`, which prefers real about/contact/policy URLs over deep categories) — and reads the **VTEX block tree + content on every captured page**, merged by treePath. On store-h this took the captured content from home-only to home + PLP + PDP + institutional (`store.home`/`store.product`/`store.search`). (#214)
* **Report organized per page.** `index.md` / `index.html` / `report.html` show a "Global components" section (captured once) plus one section per captured page — a single report separated by page. (#214)

### Fixed

* **Exact-duplicate VTEX blocks are collapsed** (a `product-summary` per product, repeated layout wrappers) into one representative with a `repeated` count, keeping distinct-content blocks — `blocks.json` went from 5242 to 883 on store-h without losing content. (#215)
* **`category-auto` no longer lands on an institutional page** (institutional keywords filtered from the PLP pick). (#214)

## [0.20.0] — 2026-08-17

### Added

* **`parity migrate` now captures the VTEX CMS content + all its images.** Each block's `props` (the merchant's registered content — banner images, texts, links, shelf config) is kept in `blocks.json`; content-image references (site-relative `/arquivos/ids/…`, `/img/…`) are resolved to absolute URLs, and the images — from block props **and** the Apollo `__STATE__` (product/catalog imagery) — are downloaded to `assets/content/` with a `content-assets.json` url→file map (up to 150/run). (#209, #211)
* **Quality pass:** robust logo capture (screenshots the element, so sprite `<use>` logos aren't blank), web-font download from `@font-face` (`assets/fonts/`), scroll-before-screenshot (lazy footers render), and a self-contained **`report.html`** (every image inlined) to share as a single link. (#209)

### Fixed

* **Header/footer are now detected on sites without semantic tags** (e.g. VTEX IO, which renders both as plain `<div>`s) via a geometry/anchor fallback that only fires when no `<header>`/`<footer>` matched. Shared by `extract` + `migrate`. (#212)
* **Theme election cleanups:** primary skips translucent overlays and considers opaque colors across all usages; breakpoints kept by frequency (real tiers, not 100+ media-query one-offs); background falls back to the most frequent opaque color; implausible motion durations dropped. (#209)
* Ignore `parity-migrate/` / `parity-extract/` output dirs so scraped store data can't be committed. (#210)

## [0.19.0] — 2026-08-17

### Added

* **`parity migrate` HTML visual report + `--open`.** A self-contained `index.html` (theme color swatches + tokens, per-viewport screenshots, brand assets, component table, VTEX IO → FastStore block map) written alongside `index.md`; `--open` launches it in the browser (same `open` package `parity run`/`audit` use). (#207)

### Fixed

* **`migrate` theme primary election skips translucent overlays.** Primary/secondary are now elected from the most frequent non-neutral, **opaque** color across all usages (text/border/bg + interactive) instead of interactive backgrounds only — a translucent hover overlay could otherwise win (e.g. store-h came out `rgba(123,138,156,0.24)` instead of the brand navy). (#206)

## [0.18.0] — 2026-08-17

### Added

* **`parity migrate` — phased, target-agnostic migration capture (new command).** Single-site (no prod×cand) pipeline that produces a token-lean, agent-ready bundle + prompt for migrating a live storefront to a new stack. Three resumable phases: **theme + assets** (color/typography/spacing/radii token election, breakpoints from `@media`, motion tokens, plus brand assets — logo/favicon/apple-touch/OG/manifest/fonts — downloaded **through the browser** to bypass Akamai/CF bot 403s, and an icon inventory); **sitemap** (browser-routed page discovery + classification); **components** (reusing `extract`'s detector, structural dedupe, deterministic **Tailwind IR** + raw-CSS fallback, light interaction hints via CSSOM, and suggested e2e selectors). Token economy is first-class (lean tier vs full `manifest.json`, `×N` collapse, per-component files). (#194)
* **`--target faststore` playbook + `custom-theme.scss`.** Appends a FastStore v4 playbook (CLI commands, doc links, section/CMS structure, Phosphor icons) and emits a deterministic `custom-theme.scss` mapping brand tokens → `--fs-*` global tokens. FastStore v4 styles with SCSS design tokens + `data-fs-*` (not Tailwind). (#196)
* **Multi-viewport theme + per-viewport site screenshots** (`--viewports mobile,desktop`). (#197)
* **VTEX IO block-tree source + deterministic FastStore mapper.** For VTEX IO stores, reads the real declarative block tree from `window.__RUNTIME__` → `blocks.json` + `component-map.json` (`product-summary→ProductCard`, custom blocks → `custom-component`). Verified live on storetheme.vtex.com. (#198)
* **Platform-aware PDP discovery** for `migrate` — Salesforce Commerce `.html`/`Product-Show` product pages, with an action-endpoint rejection guard (Wishlist-Add/Cart-Add never treated as a PDP). (#200)
* **`salesforce-commerce` (Demandware) platform detection**, checked before the loose `fs-`/`vtex-` class heuristics (fixes an SFCC store mis-detected as `vtex`). (#199)

### Fixed

* **403 hardening: `migrate` Phase 2 discovery routes through the browser** instead of a bare node fetch that bot-protected stores 403 (was silently degrading to home-only). (#195)
* **`--fail-on` now gates the exit code on its own (issue #178).** The blocking-issue exit-1 check was gated behind `--ci`, which had no other effect in the codebase — a run with double-digit criticals exited 0 unless the caller also remembered `--ci`, even though `--fail-on` (default `critical`) was already parsed and ready. The check now always runs; `--ci` has been removed as dead weight (`parity audit` never had it and always gated on `--fail-on` alone, which is the pattern `parity run` now follows too).
* **`--pages`/`--pages-file` scoping documented, and no longer silently disable visual-diff in no-LLM environments (issue #178).** These flags only ever scoped the visual-diff/vitals-extra-pages passes, never the `flows` crawl — now documented in `--help`/`docs/cli.md`, and `parity run` prints a one-line warning when both an explicit page list and a flows crawl are active. Separately, `applySmartDefaults` (issue #71) used to force `noVisualDiff = true` whenever no LLM provider was configured, even when `--pages`/`--pages-file` was explicitly set — making the flag silently inert. Explicit page selection now still gets the prod/cand screenshot + pixelmatch heatmap capture without an LLM verdict.
* **`banner-aspect-ratio` no longer double-counts carousel boundary clones (issue #178).** Images marked `aria-hidden="true"` or `data-slider-clone` (or nested inside such a wrapper) — the decorative clones a hydration-safe infinite carousel renders at its boundaries — are now excluded from the banner census in `src/diff/dom.ts`, which previously produced false "candidate has N extra banners" findings.
* **`lazy-section-presence` no longer reports a spurious "missing: render" on every page of a TanStack Start site (issue #178).** The last-path-segment fallback in `extractSectionIds` (used when a lazy-render network entry has no `x-deco-section` header) now ignores known infra/admin route names (`render`, `meta`, `invoke`) that carry no real section-identifying information as a bare fallback id.
* **Visual-diff LLM prompt now hedges on small-text/count reads (issue #178).** Numeric counts and small text read off a (possibly downscaled) full-page screenshot were occasionally misread by the vision model and reported as confident high-severity regressions. The prompt now caps such claims at `low` severity and requires an explicit hedge in the description; `LLM_PROMPT_VERSION` bumped to invalidate cached verdicts from the old prompt.
* **`--vitals-pages` noise/scoping trade-off surfaced in `--help`/`docs/cli.md` (issue #178).** `--vitals-pages 0` can dramatically cut unrelated auto-sampled noise (one run went from 53 to 13 `high` findings) but was previously discoverable only by reading source — now called out in both the flag's help text and a `docs/cli.md` callout.

## [0.17.3](https://github.com/decocms/parity/compare/v0.17.2...v0.17.3) (2026-07-28)

### Fixed

* **`open-minicart` fallback click when already-open drawer is empty (issue #159).** Sites that use a react-query on-demand cart (query `enabled` only when a cart-intent signal is `true`) never hydrate the drawer when it opens via an add-to-cart toast side-effect — the intent signal is only set on an explicit cart-icon click, so the panel renders empty and `validateCartContainsTitle` finds 0 items. When `cartOpenMethod === "already-open"` and validation returns `found=false`, parity now looks up the `minicartTrigger` and clicks it explicitly (mirroring what the user does), waits for cart hydration, then re-validates. The fallback is skipped entirely when the drawer hydrates normally via the initial validation.

## [0.17.0](https://github.com/decocms/parity/compare/v0.16.0...v0.17.0) (2026-07-28)

### Added

* **`open-minicart`/`add-to-cart` reveal-failure diagnostics fed to LLM recovery.** A poll-based step (waiting for the minicart drawer or an add-to-cart confirmation to appear) previously reported a bare "not found"/"no signal" on timeout, with no evidence of *why*. Failed polls now attach a structured `diagnostics` object to the step (`timedOut`, `budgetMs`, `elapsedMs`, `pollCount`, and a per-selector `probes` snapshot distinguishing "present in the DOM but stayed hidden" from "never matched at all") — surfaced in `report.json` and rendered in the HTML report's step cell. When `open-minicart` fails with this evidence available, parity now spends one LLM recovery attempt passing the diagnostics as concrete context (`RecoverInput.diagnostics`) instead of a bare failure, and the recovery prompt is told not to re-suggest a selector already confirmed present-but-hidden.
* New `cartRevealTimeoutMs` (issue #149 follow-up) tunes how long `waitForCartReveal` polls for the drawer before giving up. Defaults to 4000ms (8000ms on localhost dev servers, which are slower).

### Fixed

* **`waitForCartReveal` polls instead of snapshotting once.** `openMinicart`'s reveal check (via `isCartRevealed`/Playwright `isVisible()`) was a one-shot read of the drawer's *current* state right after a fixed wait, not an actual wait. Drawers that reveal asynchronously — a CSS `allow-discrete` visibility/opacity transition, a data-gated render (react-query cart), or a slow click handler — can stay `visibility:hidden` (often positioned off-screen) for well over a second after the click, so the single snapshot landed inside the hidden window and wrongly reported the cart never opened, even with the correct selector, no overlay, and no console error. `openMinicart` now polls every 200ms up to an adaptive budget instead.
* **`open-minicart` re-checks for a blocking overlay before giving up.** `dismissOverlays` only ran once at the very top of `openMinicart`, before the trigger was clicked. Confirmed live against a production deploy: a newsletter popup can appear *after* the add-to-cart click and silently intercept the minicart-trigger click (`force: true` clicks whatever is topmost at the coordinates, not necessarily the intended target), so the drawer never opens even though the selector and reveal-polling logic are both correct. `openMinicart` now detects this structurally (mirroring `dismissBlockingOverlay`, issues #145/#146) and retries the click once after clearing it.

## [0.16.0](https://github.com/decocms/parity/compare/v0.15.1...v0.16.0) (2026-07-28)

### Added

* **Configurable `minicartPanel` selector for open-minicart reveal detection (issue #149).** `isCartUiVisible` and the title-scope sweep in `validateCartContainsTitleQuick` used a hardcoded list of name-based patterns (`[role='dialog']`, `[class*='minicart']`, etc.) to detect that the cart drawer was open. Any site built with utility-CSS (Tailwind) and `data-qa-*` testing attributes — a common modern stack — has no class/attribute those patterns can match, so detection always returns `null` and the step reports "failed" even when the drawer is genuinely open. The new `minicartPanel` selector key (`.parityrc.json`) is tried first, ahead of all hardcoded patterns. Built-in defaults cover `[data-qa-minicart]`, `[data-minicart]`, `[data-minicart-drawer]`, `[data-testid='minicart']` and common class patterns — so the `data-qa-*` case is handled out-of-the-box. Override with a single selector that matches the drawer root for your specific site.

### Fixed

* **`dismissOverlays` stall in `openMinicart` (issue #151).** The named-selector sweep inside `dismissOverlays` used a 400ms per-selector cap; with 12+ selectors none of which match, that's ~5s minimum before `openMinicart` could proceed — and on heavy pages the CDP calls could stall much longer, causing 50-100s gaps with zero debug output. Fixed by: (1) tightening the per-selector probe to 80ms (fast-failing `count()=0` before any `isVisible` call), (2) adding `dlog` at the entry of `dismissOverlays` and `openMinicart` so slow sweeps show up in `DEBUG_PARITY=1` output, and (3) wrapping the `dismissOverlays` call inside `openMinicart` with a 4s hard cap so it degrades gracefully instead of silently consuming the step budget.

## [0.15.0](https://github.com/decocms/parity/compare/v0.14.0...v0.15.0) (2026-07-27)

### Added

* **Structural overlay interception detection + configurable overlay selectors (issues #145, #146).** A "no-signal" add-to-cart failure is often not a broken cart but a newsletter/discount modal intercepting the click — classically one that pops on the very `mousemove` Playwright's `.click()` dispatches, in a cookie-less session (e.g. a `div.fixed bg-black/50 z-9999` backdrop over the buy button). Instead of name-matching every popup shape (whack-a-mole), parity now detects interception **structurally**: before retrying, it checks whether the buy button is still the topmost element at its click point (`document.elementFromPoint`) and, if something covers it, dismisses it least-destructive-first — Escape → a named close button → an icon/geometry close control inside the overlay (catches unnamed `<button><svg/></button>` X's) → a corner backdrop click → and, guarded, hiding the confirmed interceptor as a last resort (never an ancestor of the target, and it can't fake success — the step still needs a real confirmation signal) — then retries once. What was detected/dismissed is recorded in the step's `detail.overlayDismissed` and surfaced in the action text, so a report shows *why* a click was intercepted even when dismissal succeeded. Separately, `.parityrc.json` `overlaySelectors` adds explicit site-specific overlay selectors, merged with the built-in cookie/toast/newsletter defaults (never replacing them), as a fast-path override.

## [0.14.0](https://github.com/decocms/parity/compare/v0.13.0...v0.14.0) (2026-07-27)

### Added

* **Configurable add-to-cart confirmation deadline (issue #143).** The purchase-journey / `e2e` add-to-cart step polled a hardcoded 3000ms for a success signal (URL→cart, minicart count increase, drawer open, success toast). On sites whose success toast is short-lived, or with slow TTFB / popup overlays, that could race the deadline and report a false "no signal" failure on an add-to-cart that actually worked. Now tunable via `.parityrc.json` `addToCartConfirmMs` or `--add-to-cart-timeout <ms>` (on `parity run` and `parity e2e`); a non-positive/NaN override is ignored and falls back to the 3000ms default.

## [0.13.0](https://github.com/decocms/parity/compare/v0.12.0...v0.13.0) (2026-07-27)

### Added

* **`parity e2e` now automates selectors like `parity run` (issue #141).** Single-site runs previously saw only `DEFAULT_SELECTORS` + hand-written `.parityrc.json` — `e2e` never detected the platform, never ran LLM selector discovery, and never learned from its flow runs (so `learned-selectors.json`, keyed by platform, never applied). It now detects the platform, runs the same grounded LLM discovery + live-validation pass, threads the platform into every flow, and promotes selectors learned from real successful interactions. New flags mirror `run`: `--no-auto-selectors`, `--refresh-selectors`, `--no-learn`. The discovery pass is now shared code (`src/engine/selector-discovery-pass.ts`) used by both commands.
* **Discovery covers the journey variant/quantity keys.** LLM selector discovery now infers `variantRow`, `quantityIncrement`, `quantityInput`, `sizeSwatch`, and `colorSwatch` (grounded on the real PDP and live-validated) — exactly the keys single-site users kept hand-writing in `.parityrc.json`.

### Fixed

* **`purchase-journey-flow` now works in single-site mode.** The check was comparison-only: with no prod baseline it emitted a spurious "prod não produziu captura" issue per viewport instead of evaluating the journey. It now has a single-site branch (prod slot empty) that fails on a failed step or a skipped *critical* step, evaluating the checkout journey on its own terms — while still keeping the "cand crashed" critical signal for real prod↔cand comparisons.

### Changed

* **`parity run` without `--prod` now points you at `parity e2e`.** `--prod` is no longer a hard `requiredOption`; omitting it exits with code 2 and a hint to use `parity e2e --url <cand>` for single-site validation, instead of forcing a wasteful `--prod X --cand X` self-comparison (issue #141).

## [0.12.0](https://github.com/decocms/parity/compare/v0.11.17...v0.12.0) (2026-07-27)

### Known issues

* **A full `parity run` (multiple viewports/sides concurrently) has been observed to hang indefinitely in at least one resource-constrained sandboxed environment**, after selector discovery's own throwaway browser launch+close already succeeded. Isolated components (`launchBrowser`, `capturePage`, `parity journey`, sequential/concurrent browser launches) all completed correctly in the same environment, so this reads as environment resource contention rather than a confirmed code defect — but it was not fully root-caused. If a run seems stuck at "Launching browser…", try `--max-viewport-concurrency 1` or a narrower `--only`/`--viewports` scope, and please report reproduction steps.

### Fixed

* **The health score was stuck at 0 on every real run — now it actually rises as you fix issues.** The old formula (`100 - crit·20 - high·8 - med·3 - low·1`) had no dynamic range for real workloads: 13 high issues alone zeroed it, and checks emit one issue per occurrence (per page × viewport, per robots.txt user-agent, per broken link), so mid-migration runs carry 40–120 issues. Empirical evidence: across 15 real runs of the store-e migration, issues fell 122 → 39 (criticals 18 → 0) and the score sat at **0 the entire time**. The new formula (score v2) normalizes the severity-weighted penalty by the number of analyzed page-pairs and applies exponential decay — `round(100·e^(-density/35))` — so the same 15 runs now read **20 → 7 (regression caught) → 35**, moving with every fix. Any FAIL verdict (critical issue or failed check) caps the score at 79 so "FAIL · score 91" can't happen. Status logic (pass/warn/fail), `--fail-on`, and exit codes are unchanged. Verdicts now carry `scoreVersion: 2` and `pagesAnalyzed`.

### Added

* **Score trend vs previous run.** `parity run` now records `previousRun: { id, timestamp, score, scoreDelta }` in `report.json` (most recent non-partial run against the same prod/cand host pair and same scoreVersion) and surfaces the delta in the CLI summary (`score 64/100 (+23 vs run anterior)`), the HTML dashboard (chip under the health ring), and the `parity pr` Markdown comment (header + score-trend line).
* **Root-cause grouping in issue displays.** New display-only grouper (`src/report/group-issues.ts`) collapses issues that share check + severity + normalized summary (paths/URLs/viewports/digits stripped), so "description ausente" on 10 pages reads as one row with an affected-pages note instead of 10 near-identical rows. Applied to the HTML Top issues card, the CLI Top issues list, and the PR comment. Issue IDs and baselines are untouched.
* **Module selection: `--only`/`--skip`/`--why`.** `parity run` now groups its ~30 checks into 8 named modules (`e2e`, `seo`, `visual`, `vitals`, `cache`, `console`, `html`, `network`). Scope a run with `--only e2e,seo` (or single-check granularity via `check:<name>`), subtract with `--skip`; unselected flows/sitemap-crawl/visual-diff passes are skipped entirely rather than run-and-discarded, making scoped runs genuinely lighter and faster. `--why <text>` records the scoping rationale in `report.json`. No selection at all = full back-compat (every check runs, exactly like before). `parity list modules [--json]` discovers the taxonomy programmatically. A TTY with no explicit selection shows an interactive prompt; non-TTY just gets a one-line heads-up and proceeds with everything.
* **Adaptive, per-module scoring.** The verdict score now reflects only the modules that ran: `--only e2e` scores purely on e2e; `--only e2e,seo` blends both, weighted by pages actually analyzed per module. `report.json` carries the full breakdown (`moduleVerdicts`), `verdict.modulesRun` lists contributing modules, and score-trend comparisons only match runs that scored the *same* module set.
* **Cart interactions overhauled.** Multi-item add + validation (`add-second-item`/`validate-multi-item`), cart persistence across reload (`verify-cart-persistence`), direct quantity input (`set-qty-input`), configurable coupon codes (`rc.coupon`) with an opt-in valid-coupon assertion (`apply-valid-coupon`), and a VTEX-only informational probe (`seller-code-null`, issue: typing the literal string `"null"` into a seller-code field is accepted by VTEX and resolves the seller itself) — always `ok`/`skipped`, never fails the run.
* **Interactive PLP pagination.** The `plp` flow now drives pagination like a user would — clicking a next-page link, clicking "load more", or scrolling — instead of only fetch-probing `?page=N`. Catches load-more/infinite-scroll sites the old fetch-only check couldn't, while keeping the fetch probe as a fallback for classic paginated PLPs.
* **New checks:** `pdp-breadcrumbs` (breadcrumb trail or JSON-LD `BreadcrumbList` still renders), `plp-sorting` (a sort query param actually reorders products), `spa-navigation-flow` (F5 vs client-side `<Link>` navigation — catches CMS sections/site-globals silently dropping on SPA nav, a real bug class from a production Fresh→TanStack migration post-mortem), `serverfn-hover-flood` (hovering product cards shouldn't flood the worker with more than a configurable budget of server-fn/preload requests).
* **Selector discovery v2.** Discovery now sees up to 3 labeled HTML sources (home + PLP + PDP) instead of home alone, so PDP-only and PLP-only selector keys are grounded in the page they actually live on. The model also flags low-confidence guesses (`low_confidence_keys`). A live-validation pass (`page.locator(sel).count() > 0`) runs before a selector is trusted or promoted to the learned-selectors library — a selector that validates AND wasn't flagged low-confidence is promoted directly as `origin: "verified"`; one that fails validation is dropped from the run entirely rather than silently misfiring later. `parity learned validate --url <url>` exposes this as a standalone diagnostic. Selector cache gained TTL + structural-fingerprint invalidation (previously cached forever until manually refreshed).
* **`parity extract`** — a new single-site command (no prod×cand comparison) that captures AI-ready structured data about a site's UI components (header, footer, nav, shelves, hero, minicart, …) for migrations where there's no source code to read: HTML, computed styles, cropped screenshots, asset/link inventories. Heuristic component auto-detection (semantic markup + Deco `data-section` convention + geometry, with an optional LLM relabeling pass) plus pluggable exporters (Markdown for pasting into an agent's context, JSON manifest).

### Changed

* **`computeVerdict` is now a single shared module** (`src/engine/verdict.ts`) — `run.ts`, `vitals.ts`, and `cache.ts` previously carried three drifting copies.
* **`src/engine/flows.ts` (3.9k lines) split into `src/engine/flows/`** (one file per flow + shared helpers) — no behavior change, just a maintainability split ahead of the M2 feature work above.
* Learned-selectors gained a lifecycle: entries now carry `origin: "verified" | "llm-guess"`, staleness decay based on `lastValidated` (previously stored but never read), and verified-first ranking.

### Fixed

* **`lazy-section-presence` false positive for Fresh→TanStack/Vite chunk naming** (issue #118) — Fresh names a lazy-loaded section chunk `render`, Vite names the same chunk `render.ts`; the check now strips bundler extensions before comparing, so it stops reporting a false "missing section" on every page with lazy sections.

## [0.11.16](https://github.com/decocms/parity/compare/v0.11.15...v0.11.16) (2026-06-17)

### Changed

* **All checks now run in parallel.** `runAllChecks` previously walked the ~27 checks sequentially with `for (const check of ALL_CHECKS) await check(ctx)`, taking ~4m26s on store-b. Almost every check is a pure CPU aggregation over already-captured `PageCapture[]` data (string diffs, regex matches, console-entry filtering); the 3 network-bound ones (`seo-deep-audit`, `footer-links-health`, `plp-pagination`) are I/O-bound and parallelize cleanly too. Now uses `Promise.all` — the whole checks phase is dominated by the slowest single check. **Expected speedup: ~4m26s → ~30-60s** on store-b.
* **Console errors now dedupe across pages.** Previously the same error message ("A chave utilizada não corresponde ao domínio…") that appeared on 4 pages produced 4 separate top-level issues, crowding the report. Now `consoleErrorsBaseline` groups by normalized error key across all page pairs and emits ONE issue per unique error with the affected-pages list inline:
  ```
  [high] [generic] novo erro de console em 4 páginas (/ · /s · /search · /:::desktop): A chave utilizada não corresponde…
  ```
  Direct response to user feedback ("console log não deveria ter um teste pra ele … fazer o dedup e descrever quais páginas tiveram aquele error"). The schema-level Issue shape is unchanged (page = first affected, details = full list).

## [0.11.15](https://github.com/decocms/parity/compare/v0.11.14...v0.11.15) (2026-06-17)

### Changed

* **Viewports now run in parallel during collect.** Building on 0.11.14's parallel-sides change, the outer `for (const viewport of viewports)` loop is now wrapped in `runWithConcurrency` so the default `mobile,desktop` set runs fully concurrent — 4 BrowserContexts simultaneously (mobile/prod + mobile/cand + desktop/prod + desktop/cand). **Expected collect speedup: another ~40% on top of 0.11.14** (~9min → ~5–6min on store-b).
* **New `--max-viewport-concurrency <n>` flag (default 2).** Lets memory-constrained machines fall back to serial-viewport behavior, and caps concurrency for runs that add a 3rd viewport (e.g. `--viewports mobile,tablet,desktop`).
* **LLM call concurrency cap.** With 4 sides running, recovery-budget × side count could push 8–12 simultaneous LLM calls — past Anthropic tier-1's 4 RPS. Added a process-global semaphore in `src/llm/client.ts` (3 concurrent slots, queue thereafter) so calls never blow up with 429s — they queue. Default of 3 leaves headroom for the post-collect aggregate call.

## [0.11.14](https://github.com/decocms/parity/compare/v0.11.13...v0.11.14) (2026-06-17)

### Added

* **Always-visible elapsed counter.** A 1-second ticker rewrites the spinner with `⏱ 04:32 · <current label>` from the moment "Launching browser…" appears until the report writes. No more "is it stuck?" minutes of silence — the user knows exactly how long the run has been going at any moment. Cleared in `finally` so it can't survive past `runCommand`.
* **Per-flow timing in the bottom summary.** New `flows breakdown` block lists each flow's `max` time (the parallel-wall-clock contribution) plus per-side detail:
  ```
  flows breakdown (sides run in parallel within viewport)
    purchase-journey  max 1m32s · mobile/prod 52s · mobile/cand 58s · desk/prod 89s · desk/cand 90s
    search            max 1m48s · …
  ```
  Driven by the existing `FlowCapture.totalDurationMs` (already populated by `finalize` — just wasn't surfaced).

### Changed

* **Prod + cand now run in parallel within each viewport.** `parity run`'s collect loop was 100% sequential: `for viewport { for side { for flow {…} } }`. The two sides for a given viewport are already independent (separate BrowserContexts, separate HAR/trace paths), so the same `Promise.all([prod, cand])` pattern that `parity journey` has used for months now applies to `parity run` too. Extracted a `runOneSide(viewport, side)` helper, replaced the inner side loop with `Promise.all`, and deferred `promoteStepsFromFlow` (which mutates the shared `learned` object) until after `Promise.all` resolves so there's no race on selector promotion. **Expected speedup: ~50% on collect phase** (25m → ~17m total on store-b). Viewports still serialize for now — PR #2 will parallelize those too.

## [0.11.13](https://github.com/decocms/parity/compare/v0.11.12...v0.11.13) (2026-06-17)

### Fixed

* **`parity run` no longer crashes when a flow's `newPage()` errors.** A single rejected inner-flow promise (most commonly `browserContext.newPage: Target page, context or browser has been closed` raised from `flowSearch` when a prior flow corrupted the context) was bubbling through `Promise.race` in `runFlow` and aborting the entire run, throwing away 25+ minutes of work. The `.catch(() => undefined)` on the inner promise only silenced the unhandled-rejection warning — it didn't stop `Promise.race` from seeing the rejection. Wrapped the inner switch in a try/catch that returns a `flow-error` `FlowCapture` instead of throwing, so the surviving viewports/sides finish and the report still renders.

### Added

* **Live per-step progress in `parity run`.** Previously the terminal went silent for tens of minutes after "Launching browser…" with no feedback until the run ended or crashed — devs were stuck guessing whether the tool was making progress. Now the spinner updates on every step (`[mobile/prod] purchase-journey 5/9 add-to-cart…`) and prints a permanent per-flow summary line as each side finishes:
  ```
  ✓ [mobile/prod]  purchase-journey 9/9                       58.2s
  ✓ [mobile/cand]  purchase-journey 9/9                       62.4s
  ✗ [desk/prod]    purchase-journey 6/9 stopped at open-minicart  118s
  ▴ [desk/cand]    purchase-journey 3/9 ended at enter-pdp        45s
  ```
  Glyphs: `✓` reached target, `✗` explicit failure at a step, `▴` early exit (e.g. PDP not found so journey never started checkout). Wires the existing `onStep` callback from `runFlow` (already used by `parity journey`) into `run.ts`.

## [0.11.12](https://github.com/decocms/parity/compare/v0.11.11...v0.11.12) (2026-06-17)

### Fixed

* **Zero warnings on `npm install -g @decocms/parity`.** Verified end-to-end: a clean global install produces no `ERESOLVE` peer-dep warning and no `deprecated` notices. From 161 packages down to 137.
* **Migrated to zod 4** to eliminate the `ERESOLVE overriding peer dependency` warning. `@anthropic-ai/claude-agent-sdk@0.3.x` peer-deps `zod@^4.0.0` and we were pinned to `zod@^3.24.1`. Both sibling deps (`@anthropic-ai/sdk@^0.100.1` and `@modelcontextprotocol/sdk`) already accept `^3.25.0 || ^4.0.0`, so zod 4 was the safe direction. Migration touched two files (`src/types/schema.ts`, `src/learned/repo.ts`): `z.record(value)` → `z.record(z.string(), value)` (zod 4 requires explicit key type), and `z.record(enum, value)` → `z.partialRecord(enum, value)` (zod 4 made enum-keyed records require all enum members by default). All 701 tests still pass.
* **Bundled cheerio inline to drop the deprecated `whatwg-encoding@3.1.1` warning.** `npm overrides` only applies to the consumer's root project, so even with `overrides: { "encoding-sniffer": "^1.0.0" }` end users still saw `npm warn deprecated whatwg-encoding@3.1.1`. The fix: switched the build from `--packages=external` (everything external) to an explicit `--external` list that excludes cheerio. cheerio + its transitives (`parse5`, `htmlparser2`, `domutils`, `domhandler`, `encoding-sniffer`, etc.) are now bundled inline in `dist/cli.js`, and cheerio moved from `dependencies` to `devDependencies`. Net cost: `dist/cli.js` grew from 0.76 MB → 2.16 MB. Net benefit: end users no longer install cheerio or any of its transitives, eliminating the deprecation warning at its source. Live-validated.

## [0.11.11](https://github.com/decocms/parity/compare/v0.11.10...v0.11.11) (2026-06-17)

### Fixed

* **Runtime auto-install was incomplete in 0.11.10.** The 0.11.10 install path ran `npx --yes playwright install chromium` and reported success, but Playwright 1.49+ launches `chromium-headless-shell` for `headless: true` — that's a *separate* binary download. The retry still failed with `Executable doesn't exist at .../chrome-headless-shell` and the user saw the friendly fallback message even though we tried to fix it. Live-reproduced against store-b.
* **Now installs both `chromium` AND `chromium-headless-shell`** so `parity run` works headless without manual intervention.
* **Uses the bundled Playwright CLI, not `npx --yes playwright`.** `npx --yes` may fetch a *different* Playwright version into its cache, and the binaries it downloads may not match the version `parity` actually launches — so even a successful install can leave the retry failing. We now resolve `playwright/cli.js` via `createRequire` against the local `node_modules` and spawn `node <local-cli> install chromium chromium-headless-shell` — guaranteed version-matched. Falls back to `npx` only if the local resolution fails.
* **Validated locally end-to-end**: cleared `~/Library/Caches/ms-playwright`, ran `parity audit`, both binaries downloaded (`chromium-1217` + `chromium_headless_shell-1217`), audit completed successfully — no manual `npx playwright install` needed.

## [0.11.10](https://github.com/decocms/parity/compare/v0.11.9...v0.11.10) (2026-06-17)

### Fixed

* **Runtime auto-install of Chromium when `postinstall` didn't run.** The 0.11.7 `postinstall` hook works when npm runs it — but plenty of installs skip lifecycle scripts (`npm config set ignore-scripts true`, `npm 11+` global-install default, monorepos with `--ignore-scripts`). Users saw a friendly "run `npx playwright install chromium`" message but still had to run a second command before `parity` worked. Now `launchBrowser` catches the missing-browser error and runs `npx --yes playwright install chromium` inline (with stdio inherited so the download progress is visible), then retries the launch once. The original "you must run X" path is preserved via `PARITY_SKIP_PLAYWRIGHT_INSTALL=1` for CI / Docker / monorepos that want explicit control. Net effect: a fresh `npm i -g @decocms/parity && parity run …` works in one command even when lifecycle scripts are disabled.

## [0.11.9](https://github.com/decocms/parity/compare/v0.11.8...v0.11.9) (2026-06-17)

### Fixed

* **Re-publish to refresh `@latest` and let the Publish workflow create the GitHub release.** All the 0.11.x manual `gh release create` calls collided with the CI Publish job's `gh release create --generate-notes` step (it gets `HTTP 422: Release.tag_name already exists` and exits non-zero), which made the workflow look red even though npm publish succeeded each time. This bump has no code changes — it triggers a clean end-to-end publish so the workflow can prove green and `@latest` carries the same artifact as 0.11.8 with a fresh install signature. From now on no manual release creation — the workflow does it.

## [0.11.8](https://github.com/decocms/parity/compare/v0.11.7...v0.11.8) (2026-06-17)

### Fixed

* **CI on `main` was broken across the 0.11.x patch series.** Three issues converged: (a) the new `postinstall` script in 0.11.7 used CommonJS `require()` but the package is `"type": "module"`, so every fresh `bun install --frozen-lockfile` (including the CI install step) threw `ReferenceError: require is not defined`. (b) Several lint errors carried over from PRs that used `--admin` to bypass CI (template-literal-as-string, assign-in-while-conditions in the new `plp-pagination` check, `delete attrs[name]` flagged by `noDelete`). (c) The earlier `0.11.4` HTML-compaction code in `discover-selectors`/`recover-step` triggered the same `noDelete` rule.
* **`postinstall.js` renamed to `postinstall.cjs`** so it runs as CommonJS regardless of the package's `"type"`. `package.json` `files` list and the `postinstall` script invocation updated accordingly.
* **Lint clean across the repo.** `bun run lint` returns zero errors. Loop patterns rewritten from `while ((m = re.exec(s)))` to `for (;;)` + early-break (biome's `noAssignInExpressions`). Two intentional `delete` calls on cheerio attribs get a scoped `biome-ignore` with the rationale (cheerio serializes `undefined`-valued attrs as empty strings; only `delete` actually removes them).

## [0.11.7](https://github.com/decocms/parity/compare/v0.11.6...v0.11.7) (2026-06-17)

### Fixed

* **First-run UX after `npm install -g`.** Two papercuts:
  1. **Playwright Chromium wasn't auto-installed.** A fresh global install left users with `browserType.launch: Executable doesn't exist at ...` plus a stack trace on the first `parity run`. Now there's a `postinstall` script that runs `npx playwright install chromium` automatically (one-time, ~140 MB). Skippable via `PARITY_SKIP_PLAYWRIGHT_INSTALL=1` for CI / Docker / monorepos that manage browsers separately. Failures during postinstall (offline, corp proxy) are downgraded to a warning so the global install itself still completes.
  2. **`launchBrowser` now catches the missing-browser error** and prints a single clear instruction (`npx playwright install chromium`) instead of Playwright's ASCII banner + stack trace. Original error is preserved on `.cause` for debugging.

### Known cosmetic warning

The `@anthropic-ai/claude-agent-sdk` peer-dep on `zod@^4.0.0` clashes with parity's `zod@^3.x`. The warning is harmless — npm nests the two versions and everything works. A migration to zod 4 is tracked separately (lots of schema API differences).

## [0.11.6](https://github.com/decocms/parity/compare/v0.11.5...v0.11.6) (2026-06-17)

### Added

* **New `plp-pagination` check.** Tests that `?page=2` and `?page=3` of every captured PLP return 200 AND show different products than page 1. Catches the classic migration regression: the new site silently ignores `?page=N` and returns the first page on every request (or caps pagination). Live tested against store-b TanStack — surfaces a real critical bug (`page=2` shows the same 10 products as `page=1`, 100% overlap). Falls back to scraping the home page for a category link when running standalone (`parity check plp-pagination`).
* **Cross-side count divergence detection.** When prod and cand both serve a paginated PLP but cand's `?page=2` product count differs from prod's by more than 30%, flag as medium-severity (likely sort-order or index pruning regression).

## [0.11.5](https://github.com/decocms/parity/compare/v0.11.4...v0.11.5) (2026-06-17)

### Fixed

* **Variant clicks now wait for navigation.** Deco TanStack PDPs render size/color pickers as `<a href="<product>/p?skuId=N">` links — clicking navigates to a different SKU URL. The previous `click + waitForTimeout(400)` ran add-to-cart against the pre-nav page where the variant was still "unselected". New `clickAndMaybeWait` helper races the click with `page.waitForNavigation` so the flow runs against the post-navigation page when it happens, and falls through when it doesn't (button-radio case).
* **`validateAddToCart` now uses `cartOpenedIndicator` selectors.** The new selector key from 0.11.4 (`[aria-label='Fechar notificação']` / `[aria-label='Fechar carrinho']` + generic role fallbacks) is now actually wired into the post-click drawer-open probe, so Deco TanStack notifications correctly mark add-to-cart as `ok` via the `drawer-open` signal.

### Added

* **Landing-page detection before LLM recovery on missing buy button.** When step 6 (add-to-cart) can't find a buy button, the runner now checks whether the page even looks like a PDP (schema:Product JSON-LD, `<form>` with button, price text, variant inputs). If fewer than 2 PDP signals fire, the step is skipped with `PDP appears to be a landing page (...)` instead of burning LLM recovery budget on a page that has nothing to recover. Reasons are surfaced in the skip note so the user immediately knows why.

### Verification (live against store-b)

| Version | Steps reached on cand |
| --- | --- |
| 0.11.2 and earlier | 3/9 (stops at enter-pdp) |
| 0.11.3 | 4/9 (stops at select-variant) |
| 0.11.4 | 6/9 (stops at add-to-cart) |
| **0.11.5** | **9/9** (reaches go-checkout) |

## [0.11.4](https://github.com/decocms/parity/compare/v0.11.3...v0.11.4) (2026-06-17)

### Added

* **`cartOpenedIndicator` selector key.** Used by the upcoming post-add-to-cart validator — list of selectors that, when matched and visible after clicking buy, confirm the cart actually opened (notification toast, drawer, etc). Default candidates include `[aria-label='Fechar notificação']` / `[aria-label='Fechar carrinho']` patterns from Deco TanStack plus generic role/`[role='dialog']` fallbacks.

### Fixed

* **Deco TanStack selectors covered before the LLM is even called.** Defaults extended for the store-b-class storefront — patterns observed live against `acme-tanstack.deco-cx.workers.dev`:
  - **buyButton:** lowercase `comprar` variants + `button[type='button']:has-text('comprar')` (the CSS renders uppercase via `text-transform`; the markup is lowercase).
  - **minicartTrigger:** `[aria-label='Sacola']` + lowercase aria substring.
  - **cepInputPdp:** `input[name='postalCode']`, `#postalCodeInput`, `input[inputMode='numeric'][maxLength='8']`.
  - **sizeSwatch:** `[aria-label*='Tamanho '][aria-label*='Disponível']` — the " - Disponível" suffix means in-stock; sold-out variants don't carry it.
* **HTML compaction passed to the LLM is now actually useful.** Both `compactHtmlForSelectors` and `compactHtmlForRecovery` now:
  - Strip the Tailwind utility-class soup (`class="w-full h-12 flex items-center bg-primary ..."` becomes `class=""`) so the LLM sees semantic anchors (`data-*`, `aria-*`, `role`, semantic class names) instead of drowning in token noise.
  - Strip URL-encoded JSON in `data-event` / `data-track` / `data-analytics` attrs (Deco sites carry multi-kb analytics blobs there).
  - Drop inline `style=""`.
  - Add `data-product-list` and `[aria-label]` to the kept-element whitelist so the Deco TanStack patterns survive the compaction.
* **LLM prompts know about Deco TanStack now.** `discover-selectors` and `recover-step` system prompts both document the store-b-class patterns explicitly (product card via `aria-label='view product'`, lowercase CTA text, `[aria-label='Sacola']` minicart, `[aria-label='Tamanho X - Disponível']` size swatches, `name='postalCode'` CEP input) so when defaults miss the LLM has structured guidance instead of having to re-discover the pattern each time.

### Verification (live against store-b)

Before this PR: journey stopped at step 3 (`enter-pdp` — fixed in 0.11.3) and again at step 4 (`select-variant`).
After this PR: journey completes steps 1-5 (`visit-home`, `navigate-plp`, `enter-pdp`, `select-variant`, `shipping-calc-pdp`). Step 6 (`add-to-cart`) now surfaces a real bug — "Selecione um tamanho" is still visible after the variant click, meaning the variant selector matched a tab/expand element instead of the actual radio. Follow-up tracked separately.

## [0.11.3](https://github.com/decocms/parity/compare/v0.11.2...v0.11.3) (2026-06-17)

### Fixed

* **`productCard` defaults now match Deco TanStack PLPs (#102).** Live testing against `acme-tanstack.deco-cx.workers.dev` showed every purchase-journey aborting at step 3 (`enter-pdp` → "no product card found, recovery exhausted"). Root cause: the Deco TanStack PLP uses `<a aria-label="view product" href="/<product>/p">` (no `/p/` subpath, no `[data-product-card]` attr) — none of the seven baked-in candidates matched. Added five new defaults covering the Deco TanStack pattern: `[data-product-list] a[aria-label='view product']`, `[data-product-list] a[href$='/p']`, `[data-product-list] a[href*='/p?']`, `a[aria-label='view product']`, plus path-suffix variants. Journey on store-b now reaches step 6 (add-to-cart) where it surfaces a real bug — variant selection — instead of bailing at step 3.

### Changed

* **Default tier for selector-related features back to Sonnet.** PR #66 defaulted selector-discovery / step-recovery / plp-matching / pdp-matching to Haiku 4.5 for cost savings. Live testing showed Sonnet is the safer default for structural-reasoning calls — Haiku-discovered selectors didn't always match on real sites and Haiku-recovery couldn't find alternatives. `search-terms` (pure classification) stays on Haiku. Users who want the previous cheap behavior can opt in with `--llm-tier-default haiku`.

## [0.11.2](https://github.com/decocms/parity/compare/v0.11.1...v0.11.2) (2026-06-17)

### Added

* **Per-flow step timeline in the check detail panel.** When a check is backed by a flow (`purchase-journey-flow`, `cart-interactions-flow`, `search-*`, `login-flow`), the detail page now renders a prod vs cand step-by-step table with status pill, duration, used selector, screenshot link, and skip-reason note per step. Lets you see exactly where the runner stopped instead of just "3/3 ok".

### Changed

* **Journey tile no longer claims "completed in both" when steps were skipped (#100).** The dashboard tile now reads `${ok}/${maxSteps}` (against the actual recorded step count, not just matched steps) and surfaces skipped steps explicitly: `${n} step(s) skipped (recovery exhausted)`. Tile state goes `warn` when a journey aborted early instead of staying `pass`. Found via live testing against store-b where step 3 (enter-pdp) silently skipped on both sides and the tile still showed green.
* **`scripts/regen-report.ts`** — small dev utility for re-rendering `report.html` from a saved `report.json` without re-running the browser. Useful when iterating on the renderer.

## [0.11.1](https://github.com/decocms/parity/compare/v0.11.0...v0.11.1) (2026-06-17)

### Fixed

* **Claude Agent SDK provider — every call failed with `error_max_turns` (#98).** Live testing against `acme-store.deco.site` vs `acme-tanstack.deco-cx.workers.dev` showed `[llm-claude-sdk] call failed: error_max_turns` on every selector-discovery, step-recovery, and aggregation call when running with `--llm claude-code`. Root cause: `maxTurns: 1` in `baseSdkOptions` — Claude Code's harness counts the response emission as turn 2 even when `allowedTools: []` prevents any tool from firing. Removed `maxTurns`; the empty tool whitelist alone guarantees a single round-trip. The SDK provider now actually produces output.

## [0.11.0](https://github.com/decocms/parity/compare/v0.10.1...v0.11.0) (2026-06-17)

### Added

* **Claude Agent SDK as a third LLM provider (#66).** Reuses the local `claude` CLI auth via [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk). Auto-detected when no env key is set — devs with `claude` already logged in don't need to configure anything. Goes through the user's Claude plan instead of API billing.
* **Per-feature model routing.** Selector discovery / step recovery / classification → Haiku 4.5 (cheap), visual diff / aggregation → Sonnet 4.6, explain → Opus 4.7. Overridable via `--llm-model <feat>=<model>,...`, `--llm-tier-default <tier>`, or `--llm-model-default <model>`. Cuts ~70% of the LLM cost on a `--preset full` run.
* **`parity pr` CI/CD command (#79).** Compares a PR preview URL against prod and emits a Markdown comment ready to paste into a GitHub PR. With `--github`, writes to `$GITHUB_STEP_SUMMARY`. Thin wrapper around `parity run` with CI-tuned defaults (preset=ci, mobile-only, purchase-journey).
* **`parity report --section <name>` (#74).** Extracts one tab from a saved run as HTML or, with `--json`, as a tailored JSON projection (verdict, top-issues, checks, network, etc.). Lets agents pull the SEO/Network/Vitals slice without parsing the whole report or loading the full Run.
* **Per-page Network waterfall (#78).** SVG bar chart on the Network tab, positioned by `requestStart`, color-coded by resource type, faded for cached. `NetworkEntry` schema gets optional `startMs`/`endMs` (back-compat).
* **Clickable dashboard tiles → per-check detail panels (#76).** Tiles route to `#detail/<checkName>` showing status, duration, summary, issues, raw `data` payload, and a copy-pasteable reproduction command.
* **Side-by-side Home/PLP/PDP/Cart/Checkout buttons (#77).** SBS panel classifies captured paths by role and emits one button per role. URLs captured on one side only get a dashed border + warning chip.
* **`--pt` flag for LLM output language (#67).** Available on `parity run`, `audit`, `e2e`, `journey`, `fix`, `explain`. Affects only LLM-generated content — static report stays in English.
* **Tab descriptions / inline help (#73).** Every tab opens with a one-line description so new readers (and agents) immediately know what the tab covers.
* **Interactive selector prompt foundation (#72).** When parity hits a missing selector AND no LLM provider is available AND running in a TTY, the new prompt module guides the dev through writing a `.parityrc.json` override. Wiring into the runner is a follow-up.

### Changed

* **Report HTML now in English by default (#67).** Every user-facing PT-BR string in the report, audit HTML, and visual-diff prompt is translated. New regression test scans the output for PT-BR diacritics and a deny-list of common tokens.
* **`#diff` tab hidden when no baseline (#68).** The empty-state "Run executed without baseline" message that looked like a bug on every normal run is gone — the tab simply doesn't render unless `--baseline <name>` is loaded.
* **LLM-only tabs hidden when no LLM ran (#75).** Visual Diff and LLM Prompt tabs are omitted entirely from the nav + DOM when no LLM output exists. Single header banner explains why.
* **Side-by-side iframe forces mobile viewport via proxy (#70).** When `parity serve` is active, the proxy injects `<meta name="viewport" content="width=375">`, sets a mobile UA, and adds `Sec-CH-UA-Mobile: ?1` so cand renders in real mobile.
* **Smart `--visual-pages` default (#71).** Auto-zeroes when no LLM provider is available — the capture without analysis was just wasted seconds. Opt in with `--visual-pages N` if you want the raw screenshots anyway.
* **README rewrites around the agents-in-loop thesis (#80).** Three use cases (assisted migration, CI/CD PR review, continuous smoke) up front. New `docs/cli.md`, `docs/checks.md`, `docs/config.md`.
* **Report mobile-friendly + a11y focus rings + tabular numerics (#81).** Below 880px the sidebar becomes a horizontal chip strip; numeric values in tiles stay aligned across columns.

### Fixed

* **SDK provider image handling.** First implementation embedded base64 data URLs as text in the prompt — vision features (visual-diff, section-understanding) silently produced garbage. Now switches to the async-iterable `SDKUserMessage` form with proper `image` content blocks when `userImages` is set.
* **Timer leak in SDK provider abort handle.** `setTimeout` was created but never cleared. New `makeAbortHandle` returns a `clear()` callback that callers invoke in `finally`.
* **JSON repair reuse in SDK provider.** Bare `JSON.parse` was dropping fenced/wrapped output the OpenRouter provider would have salvaged. Now reuses the exported `tryRepairJson`.
* **`setForcedProvider` validates credentials before activating.** Returns a user-facing error string instead of failing with a 401 mid-run.
* **`disallowedTools: ["*"]` removed.** Was treated as a literal tool name, not a glob — misleading dead code.
* **Repo-wide lint sweep.** 9 biome errors carried over from in-flight PRs (template-literal-as-string, optional-chain, assign-in-expression) now fixed. `bun run lint` is clean.

## [0.10.1](https://github.com/decocms/parity/compare/v0.10.0...v0.10.1) (2026-05-30)

### Fixed

* **Adaptive `scrollFullPage` — actually reaches the bottom on long pages.** Previous fixed-step loop with a 10s outer race only covered ~15000px before bailing, so 25000-40000px e-commerce homepages were captured with half the content still as skeletons. New loop re-measures `scrollHeight` every tick, waits inline for in-view skeleton placeholders to clear (up to 1.5s per step), and exits once page height has been stable for 3 consecutive checks. On store-a home: 15 steps, 8862px reached, **0 skeletons at screenshot time** (was 7+ before). Race timeout bumped 10s → 45s, `capturePage` visual-diff `timeoutMs` 45s → 90s to fit the new scroll budget.

* **Silent `ReferenceError: __name is not defined` inside `page.evaluate`.** Took two debug rounds to isolate — `tsx`/esbuild injects a `__name` helper to preserve `.name` on arrow-function declarations (`const foo = () => ...`), but that helper doesn't exist in the page's browser context. The function threw immediately and `.catch(() => undefined)` swallowed it, making it look like a legitimate timeout. Fix: inlined the helper Promises inside `scrollFullPage`'s `page.evaluate`, and replaced silent `.catch` with one that logs the actual error message.

* **`SKELETON_DOWNGRADE_PCT_DIFF_CEILING = 0.25`.** The skeleton-vs-loaded downgrade was masking structural failures: any diff where the LLM mentioned "skeleton"/"placeholder" was forced to `low`, even when prod had a half-empty page (34%+ pctDiff). Now the downgrade only fires when pctDiff is under 25% — above that, the imbalance is treated as a real regression, not timing noise.

### Changed

* `waitForSkeletonsToResolve` budget reduced 10s → 5s. The new adaptive scroll does inter-step skeleton waits, so the global safety net is a last-resort for off-screen skeletons rather than the primary defense.

* New `pre-screenshot skeletons=N` diagnostic log (via `DEBUG_PARITY=1`) so anyone investigating "is the page actually ready when we capture it?" can answer in one run.

## [0.10.0](https://github.com/decocms/parity/compare/v0.9.0...v0.10.0) (2026-05-29)

### Added

* **skeleton-aware capture pipeline:** `capturePage` now waits up to 6s for skeleton/loader placeholders (`.skeleton`, `[aria-busy]`, `.animate-pulse`, `.shimmer*`, `react-loading-skeleton`, generic `[class*='skeleton' i]`) to resolve before the screenshot fires. Stops the visual-diff LLM from reporting phantom "missing-component" diffs because one side raced ahead. `DomSnapshot.skeletonCount` exposes residual skeletons to downstream consumers.
* **skeleton-vs-loaded downgrade post-process:** when prod and cand differ in skeleton count by ≥5, LLM-reported `missing-component`/`different-component`/`extra-component` diffs whose description mentions skeleton/placeholder/shimmer wording are downgraded to `low` with an explanatory `[downgraded: skeleton-vs-loaded — ...]` suffix. Mirrors the carousel safety net from issue #22.

### Fixed

* **scrollFullPage timing on heavy storefronts:** scroll step delay raised from 220ms → 400ms (gives shelf APIs time to dispatch before viewport moves past), bottom dwell from 400ms → 1500ms (footer + bottom carousels get to finish), plus a new 700ms settle after returning to the top (covers lazy frameworks that re-skeletonize on IntersectionObserver "leave"). This was the root cause of prod screenshots capturing 30-60% skeleton placeholders on the home and two campaign pages of store-a.
* **post-scroll networkidle wait:** added a 3s `networkidle` race after `scrollFullPage` in `capturePage`, plus 800ms (was 600ms) settle. Catches the lazy-fetch wave kicked off during the scroll-through before the screenshot fires.
* **visual-diff `settleMs` for the dedicated capture pass:** bumped from 1.8s → 4s and outer `timeoutMs` from 30s → 45s. These screenshots are the source of truth for the LLM verdict — flaky captures translate directly to flaky verdicts.

### Changed

* **`LLM_PROMPT_VERSION` → `v3-skeleton`:** prompt now includes an explicit "skeleton/loading is timing, not regression" rule plus the prod/cand skeleton-count imbalance context. Bump invalidates all v2-keyed cache entries so prior verdicts get re-judged under the new heuristic.

## [0.9.0](https://github.com/decocms/parity/compare/v0.8.1...v0.9.0) (2026-05-29)

### Added

* **e2e command:** new `parity e2e --url=<URL>` for single-site functional validation. Runs all functional flows (homepage, plp, pdp, purchase-journey, search, cart-interactions, optionally login) plus all checks in single-site mode. Use for pre-launch / partner-site verification when there's no prod baseline to compare against.
* **search flow:** new `flowSearch` (6 steps: visit-home → open-search → type-and-autocomplete → submit-results → search-no-results → search-empty-state). Resolves the search term inteligentemente via cascade (rc.search.terms → cache → LLM suggest → PT-BR fallbacks). Generates a deterministic unicode `no-results` term per run to exercise the empty-state UI without false matches.
* **cart-interactions flow:** new `flowCartInteractions` (7 steps: seed-cart → read-baseline → increment-qty → decrement-qty → apply-invalid-coupon → remove-item → verify-empty-state). Seeds via PJ-style navigation (home → PLP → PDP → add → minicart) then exercises each cart interaction with before/after qty+price validation.
* **login flow:** new `flowLogin` (5 steps, gated by `rc.login.enabled` + `PARITY_LOGIN_EMAIL` / `PARITY_LOGIN_PASSWORD` env vars). Validates invalid-credential error + valid-credential redirect + account area access. Credentials never read from `.parityrc.json` (env vars only).
* **10 new checks:** `search-presence`, `search-autocomplete`, `search-results`, `search-no-results`, `cart-interactions-flow`, `not-found-parity`, `cookie-cep-modal-cls`, `pdp-gallery-related`, `footer-links-health`, `login-flow`. All adapt to comparative (`parity run`) vs single-site (`parity e2e`) mode.
* **universal `findElement(page, ctx, { key, intent, budget })` helper:** unifies the override → learned → defaults → LLM-recovery cascade behind one call. Replaces ~80 lines of boilerplate across the new flows and is now the recommended pattern for any new selector-driven step.
* **21 new selector keys:** `searchTrigger`, `searchInput`, `searchSuggestions`, `cartItemRow`, `cartQuantityIncrement`/`Decrement`, `cartRemoveItem`, `cartCouponInput`/`Submit`, `cartTotalPrice`, `pdpGalleryThumbnail`/`Main`, `pdpRelatedShelf`, `loginTrigger`/`EmailInput`/`PasswordInput`/`Submit`/`ErrorMessage`, `accountMenuTrigger`. Defaults cover VTEX/Shopify/Deco patterns; LLM discovery extended to suggest them when missing.
* **`StepCapture` validations:** `searchValidation` (term/mode/resultCount/suggestionCount/hasEmptyState), `cartItemValidation` (action/before/after/succeeded), `loginValidation` (stage/errorMessage).
* **`ParityRc` blocks:** `search.terms` / `search.noResultsTerm`, `login.enabled`, `footer.maxLinks` / `followExternal`, `notFound.testUrl`.
* **preset `full`:** now includes `search,cart-interactions` alongside `purchase-journey`.

### Fixed

* **cache-coverage false positives:** assets with `cache-control: public, max-age=N≥60s` are no longer flagged as "MISS opportunities" just because `fromCache=false` (which is always the case on a cold Playwright session). New `cacheable` decision state recognizes properly-configured cache headers. On store-a this dropped flagged opportunities from 323 → 0 — the assets had 1-year `max-age` headers and weren't actually misconfigured.
* **http-status-parity in single-site mode:** the check no longer flags every captured page as "missing in prod" when `parity e2e` runs with an empty prod slot by convention. Returns `skipped` when prod is empty and cand has content.
* **audit-seo noindex exceptions:** `/search`, `/buscapagina` (VTEX legacy), `/s` (VTEX Intelligent Search), `/account`, `/checkout`, `/cart`, `/login`, `/404` and friends no longer trigger `noindex` high-severity issues — those routes SHOULD be noindex by SEO best practice.
* **search-no-results severity scaling:** unicode term returning 1-10 products is now `medium` "fuzzy fallback" rather than `critical` "matches everything"; only >10 products without empty state remains critical. Matches real VTEX Intelligent Search behavior on stores like store-a.
* **search empty-state detection:** waits for SPA hydration (`networkidle` + 800ms) before checking; combines `innerText` + captured HTML + proximity heuristic so VTEX Intelligent Search empty states are reliably detected.
* **cache-coverage wording in single-site mode:** says `"no site"` instead of `"em cand"` when running without a prod baseline.
* **e2e flow `runId` propagation:** `FlowContext.runId` is now plumbed from `e2e.ts` / `run.ts` so the deterministic no-results unicode term uses the actual run id (was previously taking the literal string `"screenshots"` from `outDir.split("/").pop()`).

### Fixed

* **ci:** publish workflow alignment with `decocms/deco-start` to unblock first-time OIDC publish (Node 22, job-level `id-token: write` permission). Includes the 0.5.0 changes that were stuck behind a non-OIDC publisher transition. ([PR #16](https://github.com/decocms/parity/pull/16))

## [0.5.0](https://github.com/decocms/parity/compare/v0.4.0...v0.5.0) (2026-05-27)

### Added

* **journey:** predictive variant selection (new step 4 `select-variant`) — picks a tamanho / cor / sabor before clicking COMPRAR on stores that gate add-to-cart on a SKU choice (stores with SABOR/COR tables). Heuristic-first with LLM fallback when `Selecione um produto` is detected. ([PR #13](https://github.com/decocms/parity/pull/13))
* **journey:** real `add-to-cart` validation — polls for success-toast (`produto adicionado`), minicart count increase, drawer open, or URL navigation. Eliminates the false ✓ class of bugs that masked broken checkouts.
* **journey:** generic `attemptStepAction(click | fill | press)` driver — tries selectors-then-LLM, returns what worked + `recoveredByLlm` marker for promotion. Used in the new steps.
* **journey:** new selector keys: `sizeSwatch`, `colorSwatch`, `variantRow`, `quantityIncrement`, `quantityInput`, `minicartCount`.
* **journey:** `parity journey` now persists learned-selectors across runs (was only `parity run` before). CLI logs `learned-selectors atualizado: X promovido(s), Y reforçado(s)`.
* **llm:** OpenRouter `callTool` retries once on transient failure (5xx / 429 / network abort / unrepairable JSON parse), doubling `max_tokens` on the retry so mid-object truncation completes. Respects the overall `timeoutMs` budget.
* **llm:** `discoverSelectorsFromUrl` prompt sharpened — `checkout_button` is optional + explicit "NEVER same as `minicart_trigger`"; CEP descriptions clarify "ADDRESS postal code, NOT coupon / newsletter / email". Sanity check drops `checkoutButton` when it collides with `minicartTrigger` (the cart-icon-as-checkout-button confusion).
* **ci:** swap `release-please` for a `publish-on-version-change` workflow modeled after `decocms/studio`. No PAT, no org-level pull-request permission, no PR creation step — bump `package.json` version and the workflow publishes + tags + releases. ([PR #14](https://github.com/decocms/parity/pull/14))

### Fixed

* **learned/promote:** deprecated-counter no longer overcounts. Snapshots state before `recordFailure` so already-deprecated entries failing again don't inflate the metric.
* **commands/journey:** `--no-auto-selectors` only disables LLM startup discovery, not learned-selectors persistence (the two are independent features).
* **commands/journey:** `saveLearned` wrapped in try/catch so a disk-full / permission-denied write surfaces as a warning instead of aborting the whole journey.

## [0.4.0](https://github.com/decocms/parity/compare/v0.3.0...v0.4.0) (2026-05-27)


### Added

* **journey:** extract product title on PDP and validate the same product appears in cart drawer (step 6) and on checkout page (step 8). 30+ selectors cover VTEX legacy, checkout6, FastStore, Wake. ([PR #11](https://github.com/decocms/parity/pull/11))
* **journey:** viewport-aware minicart open strategy — desktop tries hover first (popup-style minicarts on VTEX prod), mobile tries `tap()` first (real touch event bypasses overlay handlers that swallow synthetic clicks). Adds `force: true` click + goto-href fallback when interactive strategies fail.
* **journey:** `dismissOverlays` actively closes cookie banners, add-to-cart toasts and `[role=alertdialog]` before interacting with the minicart trigger.
* **journey:** `waitForCartHydration` waits for the orderForm XHR + first cart-item selector before validation runs after `page.goto('/checkout/#/cart')`.
* **journey:** step 8 advance-checkout mode — when URL is already on a checkout subpage, prepends 15 next-step selectors (`#cart-to-orderform`, `a.orange-btn`, `:has-text('Continuar para pagamento')`, etc.) and waits for URL change instead of a `/checkout` match.
* **journey:** empty-cart banner detection populates `step.cartValidation.reason` to distinguish "cart genuinely empty (session not persisting)" from "selectors don't match markup".
* **journey:** `DEBUG_PARITY=1` env var enables structured per-step + per-substep dlog output to stderr.
* **schema:** `StepCapture.cartValidation` (expectedTitle, found, method, observedTitles, reason) and `cartOpenMethod` (click | click-navigate | hover | already-open | failed) for report traceability.


### Fixed

* **journey:** `collectCandidateLinks` 15s budget + per-op `withCap` race — prevents indefinite hang when the page V8 main thread is wedged by memory leaks (CDP messages queue past `locator.count()` declared timeout).
* **journey:** page-close cap of 5s in the flow timeout cleanup — closes never block the next flow indefinitely on a wedged page.
* **journey:** flow-timeout step renamed from `visit-home` to `flow-timeout` so the summary shows honestly which step the deadline aborted.
* **journey:** isReachedCheckout regex accepts 13 checkout-flow URL markers (VTEX `/checkout`, Shopify `/checkouts`, Wake `/pedido`, Magento `/onepage`, Nuvemshop `/finalizar`, custom `/secure`, `/pagamento`, etc.) — no longer too strict to VTEX-only patterns.
* **journey:** `validateCartContainsTitle` scope-qualifies the `[data-product-name]` selector to cart/drawer/checkout/minicart context — prevents false positives where the PDP `<h1>` matched the cart-context selector.
* **journey:** `validateCartContainsTitle` retries after 2s on empty observation — catches in-flight cart-items XHR finishing slightly late.
* **journey:** `waitForCartHydration` uses Promise.race (not Promise.all) so the faster of orderForm-XHR / cart-item-selector signals wins, avoiding 8s stalls when one probe never matches.
* **llm:** `tryRepairJson` recovers from truncated/fenced tool-call arguments returned by some OpenRouter-backed models.
* **llm:** recovery prompt accepts `a[href*=checkout]` when qualified by text or scope (e.g. `:has-text('Finalizar')`, `[role=dialog] …`). Previous version was too strict and the LLM returned null even when the right element was findable.

## [0.3.0](https://github.com/decocms/parity/compare/v0.2.0...v0.3.0) (2026-05-26)


### Added

* **journey:** retry `go-checkout` via LLM recovery when the default selector clicks the wrong element and the URL never reaches `/checkout` ([5826d30](https://github.com/decocms/parity/commit/5826d309c6a910f8cf8017667cdcdcebd65f65d9))
* **journey:** LLM recovery on `cep-pdp` + `cep-cart` when defaults miss the CEP input ([624b0f5](https://github.com/decocms/parity/commit/624b0f5acbe1c50fce2bea69faa6906e29d36e64))
* **journey:** per-flow hard deadline so a single hung flow can't freeze the whole crawl ([e2d4a68](https://github.com/decocms/parity/commit/e2d4a681a5d4f0a9627251eceb1e733d12bdc68d))


### Fixed

* **journey:** abort in-flight Playwright ops when the deadline fires, instead of letting them mutate the next flow's shared BrowserContext ([a21aa78](https://github.com/decocms/parity/commit/a21aa78a4431e7a2cff9aac26ac34c4ca2fa768c))
* **journey:** seal the timeout FlowCapture synchronously so Promise.race can't pick up the inner rejection caused by closing pages ([d2a0f1e](https://github.com/decocms/parity/commit/d2a0f1e7a08bf95a28a951bace322c5baf062bea))
* **journey:** await timeout cleanup before runFlow returns so the next flow on the same context isn't racing in-flight close()s ([a2fd6c2](https://github.com/decocms/parity/commit/a2fd6c2e7e7a9eb493d2cb75d08f3d5cc7cc3f91))

## [0.2.0](https://github.com/decocms/parity/compare/v0.1.1...v0.2.0) (2026-05-26)


### Added

* **css-trace:** inspect CSS rules affecting a DOM element ([1e323fa](https://github.com/decocms/parity/commit/1e323fa17564045d5f55bfbc5cbf2fcdb0112877))


### Fixed

* **capture:** hard outer deadline so capturePage cannot exceed budget+10s ([966b9a5](https://github.com/decocms/parity/commit/966b9a59851536262b88510da6175a215c90d0b2))
* **capture:** hard outer deadline so capturePage cannot exceed budget+10s ([ea61116](https://github.com/decocms/parity/commit/ea61116c81fb1ec86e86ddb24216214380a81c81))
* **lint:** replace 3 template literals without interpolation with strings ([c60f19c](https://github.com/decocms/parity/commit/c60f19c4a56c8441ead829fca0998ee36a671872))

## [Unreleased]

## [0.1.1] — 2026-05-22

### Fixed

- `cache-coverage`: classify `decoims.com` (deco image proxy) and `assets.decocache.com` (deco edge cache) as first-party so they remain eligible for cache-opportunity reporting instead of being silently skipped as third-party. ([#5](https://github.com/decocms/parity/pull/5))
- `purchase-journey-flow`: never silently return `pass` when zero comparable steps were evaluated. The check now returns `skipped` when the flow wasn't requested, and `fail` (critical) when the flow was requested but neither side produced a capture or when capture arrays came back empty. Previously a fully broken cand home would still get a green verdict on the purchase-journey check. ([#6](https://github.com/decocms/parity/pull/6))

## [0.1.0] — 2026-05-12

First public release.

### Added

- `parity run` — full comparison between two URLs with 12 built-in checks
- `parity journey` — CI-friendly purchase journey runner with JUnit + GitHub annotations
- `parity vitals` — multi-page Web Vitals comparison
- `parity cache` — CDN cache analysis with opportunities
- `parity serve` — local HTTP proxy server so side-by-side iframes work for any site
- `parity baseline` / `parity compare` — track regressions over time
- `parity prompt` — export prioritized issues as LLM-ready Markdown
- `parity explain` — LLM root-cause analysis on a specific issue
- **Visual Diff tab** in the HTML report — galleries of prod / cand / pixelmatch heatmap with per-page Claude Vision analysis, missing-section detection from DOM, and dedicated export prompt
- **CLI presets** (`--preset smoke|full|ci`) bundling common flag combinations
- **Pre-flight check** — pings both URLs before the heavy capture phase, fails fast on dead URLs
- **Hard timeouts everywhere**: 120s per LLM Vision call, 60s per text call, 60s per page capture, 5s per response body read, 5s for the response flush. No more infinite hangs on streaming endpoints.
- Learned-selectors library with platform detection (VTEX, Shopify, Nuvemshop, Wake, Deco)
- LLM-driven selector discovery and step recovery
- Cross-site PDP matching via Claude (fingerprint comparison)

### Security

- `learned-selectors.json` is now gitignored and `.npmignored`. It may contain host names of sites you've tested.
- `.parityrc.json` and `.parityignore` are gitignored — they're per-user config that may reference private URLs.

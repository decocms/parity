# Judging a rollout from field data

**Load when:** someone asks "did the migration make it faster?", a before/after
table is about to go into a report, or field metrics moved after a staged
rollout and you have to say why.

Field data (CrUX) is the number the client and Google see. It is also easy to
misread. Four rules, from a staged rollout where the report and the underlying
series disagreed.

## 1. Validate the baseline against the series

A client-supplied "before" table turned out to match the **current**, post-rollout
period. Never accept a baseline as given: pull the underlying series and check
that the "before" window really predates the rollout.

## 2. CrUX windows are 28-day rolling, so no window is clean

CrUX data is a 28-day rolling aggregate (the API's `collectionPeriod` is always
28 days). A window cannot sit wholly between the end of a rollout and a later
regression: the "settled" window always contains rollout-tail days. Say so in the
report, and read the daily series rather than a single window.

## 3. URL-level data exists only for pages with enough traffic

Pages below CrUX's popularity threshold are not in the dataset. In one sample, 18
of 24 product pages had no URL-level data. Fall back to origin or to a category
aggregate, and **state which** each number is.

## 4. Report three periods and date the interventions

Report before, after the rollout, and after any regression began, not two. A
metric that improved and one that regressed can both be true at once (one rollout
ended with LCP about 25-28% better, INP 25-48% worse, CLS worse from a month
later). Put dated interventions (deploys, flag flips, CMS changes) on the same
timeline **before** assigning credit or blame: attributing a regression to "not
the migration" on timing alone, with no found cause, is a hypothesis.

## Check

For every number in the report, name its window, its level (URL, category,
origin) and the date range the nearest intervention fell in.

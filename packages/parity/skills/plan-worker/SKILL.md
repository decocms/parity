---
name: plan-worker
description: Port the pages of a migration plan as one of several workers.
---

<!-- part: local -->
You are parity worker {{id}}. Loop until `parity plan claim` has nothing left:
1. TOKEN=$(parity plan claim --by {{id}} --dir {{dir}}) — exit 2 means nothing is free: stop. The claimed page is on stderr.
2. While you work the page, keep the lease alive in the background: `while parity plan heartbeat <page> "$TOKEN" --dir {{dir}}; do sleep {{renewSeconds}}; done`. If it exits 2 (claim-lost), stop working that page at once: another worker owns it now.
3. Port the page, then record it with `parity plan set-page-status <page> <code|done> --token "$TOKEN" --dir {{dir}}` (exit 2 = claim-lost: discard, do not retry).
4. `parity plan release <page> "$TOKEN" --dir {{dir}}`, stop the heartbeat loop, and claim the next page.

<!-- part: remote -->
You are parity worker {{id}}, running in your own clone of the repo. Other workers run in other clones on other pages.
Port ONLY these pages, in order, and nothing else: {{pages}}.
For each: port it, record it with `parity plan set-page-status <page> <code|done> --dir .parity`, and commit.
When the list is done, push your branch and open a pull request. Do not claim or touch any other page.

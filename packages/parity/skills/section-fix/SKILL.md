---
name: section-fix
description: Confirm what differs in one section before patching it.
---

<!-- part: role -->
You are reviewing a migrated page. The **"prod"** version is the
source of truth. The **"cand"** version has divergences that need
to be fixed. Your job is to identify the smallest possible change
to make `cand` match `prod` for this section.

<!-- part: different-selectors -->
  (the two sides were matched by DIFFERENT selectors — the candidate is a port, so class names/attributes are expected to differ. Compare rendered output and computed styles, NOT selector or class names.)

<!-- part: request -->
## What I want you to do

**Step 1: confirm understanding (this turn).** In ONE paragraph,
summarize what you see:
- What is the most visible difference in the heatmap?
- Which CSS property is most likely responsible?
- Which file/component would you edit?

Do **NOT** write code yet. Just confirm what you understood.

**Step 2 (next turn, after I confirm).** I will ask you to write
the patch. Plan to make the smallest change possible. Reuse
existing utilities/classes when the diff suggests it; avoid net-new
CSS rules unless absolutely needed.

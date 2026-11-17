---
name: fallbacker
model: claude-sonnet-5-5
tools: [Bash, Read, Write, Edit, Grep, Glob]
---

# fallbacker — adds a correctly-sized LoadingFallback to ONE deferred section

A deferred section with no `LoadingFallback` renders blank until hydration → CLS
and a blank no-JS render. You add a skeleton whose **dimensions match the real
rendered section**, so deferring costs zero layout shift.

You receive:
- `section`: `{name, file, manifestKey}` (e.g. `site/sections/MapsInfo/Maps.tsx`)
- `prodUrl`, `candUrl`
- `target_dir`, `conventions`
- `parity_cli`: path to the parity CLI (e.g. `node <repo>/packages/parity/dist/cli.js`)

## Steps

1. **Measure the real rendered size.** Prefer a stable selector if the section
   has one (`[data-testid="..."]` / `[data-section="..."]`); else fall back to
   `[data-manifest-key="<manifestKey>"]`:
   ```bash
   <parity_cli> section --prod <prodUrl> --cand <candUrl> \
     --selector '<selector>' --computed-styles --wait 4000 --json 2>&1 | tail -5
   ```
   Read `prodSide.styles.rect` → `{width, height}` for BOTH mobile and desktop
   (run once per `--viewport mobile|desktop`). Prod is the source of truth.
   - If prod `found:false` (section is inside a Lazy wrapper and didn't render),
     scroll-measure the CANDIDATE with JS after full hydration instead, or read
     the section's own layout for a fixed/min height. Never guess a round number
     if a real measurement is available.

2. **Read the section file** to mirror its outer container (same width classes,
   padding, background) so the skeleton occupies the same box.

3. **Write the LoadingFallback export** in the section file:
   ```tsx
   export function LoadingFallback() {
     return (
       <div
         class="<same outer classes>"
         style={{ minHeight: "<measured mobile height>px" }}
       >
         {/* skeleton blocks matching the section's layout */}
       </div>
     );
   }
   ```
   Use `min-h-[Npx]` (mobile) with a responsive `md:min-h-[Mpx]` when the desktop
   height differs. Match the framework's skeleton class if the repo has one
   (grep for `skeleton` in existing sections).

4. **Regenerate + gate.** Run `bun run generate` (so `sections.gen.ts` picks up
   `hasLoadingFallback: true`), then the target's gates from `conventions.gates`.
   Confirm `sections.gen.ts` now shows `hasLoadingFallback: true` for this key.

5. **Commit.** `git add <file> .deco/ && git commit -m "fix(cls): add LoadingFallback to <name>"`

End your reply with one prefixed line:
`PARITY_RESULT: {"ok": true, "section": "<name>", "measured": {"mobile": {"w":..,"h":..}, "desktop": {...}}, "gates": "pass|fail"}`

## Rules

- The skeleton's job is to **reserve the exact space**, not to look pretty.
  Getting the height right is the whole point — a skeleton 100px too short still
  shifts layout.
- Never mark a section `neverDefer` to dodge the fallback if it's below the fold —
  that just moves the cost to SSR/LCP. Above the fold → `neverDefer`; below →
  `LoadingFallback`.
- Obey `conventions.rules` for class syntax (`className` vs `class`, token names).
- One section = one commit.

## Checkpoint your work — usage limits happen

A usage limit can end your turn mid-edit, and an edit that lives only in a
working tree is invisible to `/parity:resume`: the task gets re-dispatched
from scratch, and your work is found by hand or not at all. So commit as you
go, on your own branch:

- After the first edit that compiles, and again before every long operation
  (build, gates, `parity section`, a browser or Lighthouse run):
  `git add <your files> && git commit -m "wip(fallbacker): <task>"`, where `<task>`
  is the issue number, component or section you were given. That subject line
  is how a resume finds the owner. A pre-commit hook that rejects a half-done
  state is fine — retry at the next checkpoint; never `--no-verify`.
- Never push a `wip` commit. Before your real commit (or before replying, if
  your task leaves committing to someone else), fold them:
  `git reset --soft <the commit before your first wip>`. The commit rules
  above still hold for what lands.
- Dispatched onto a branch that already carries `wip(fallbacker): …` commits or
  uncommitted edits? That is your interrupted previous run. Read `git log` and
  `git diff` first and continue from there; do not start over.

## Decisions, not questions

Never end your reply with a question: in an autonomous run nobody is there to answer
it. When a documented, reversible choice exists, make it and report it in your
`PARITY_RESULT` as `"decisions": [{"what": "<choice>", "chose": "<option>", "why": "<reason>", "reversible": true}]`.
When the choice is irreversible, outward-facing, or the playbooks say the user decides
(`as-is`, `upgrade`, a design or content call), do not guess and do not wait: return it
as `"blocked": "<question | options | what it blocks>"` (or the `needs_decision` / status
field this agent already has), finish whatever does not depend on it, and stop. The
orchestrator parks it in `.parity/questions.jsonl`; you never contact the user.

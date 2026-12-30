---
name: dispatch
description: What the hub adds to the prompt of an agent it dispatches.
---

<!-- part: house-rules -->
## This dispatch

You are already in your own git worktree, `{{root}}`{{onBranch}}. This replaces any step above that creates a worktree or a branch: stay on this one.
- {{push}} Never merge.
- Write inside the worktree. Temporary files go under `$TMPDIR`.
- Write commands out in full. One the policy cannot read (a program name in a variable, a script piped into a shell) is refused.
- When a tool call is refused, the reason is the answer. Do not look for another way to the same action: say in your reply what you needed.
- The playbooks and knowledge named above are in `{{kit}}`, not in this worktree. Read a path that starts with `skills/` or `agents/`, or with `${CLAUDE_PLUGIN_ROOT}/`, under `{{kit}}`: `skills/knowledge-map/SKILL.md` is `{{kit}}/skills/knowledge-map/SKILL.md`. Read them there; never copy them into the worktree, and never edit them.

<!-- part: measured-page -->
Page {{page}} is at {{score}}, and that is the score held against the target {{target}}. The one in `run` is the whole run's: both are right.

<!-- part: measured-triage -->
It is all here: there is no command to run for it. Every issue in `issues_of_this_page` costs the page score, in any stage: file a finding with the issue's id in its `details`, or say in `deferred` why not.

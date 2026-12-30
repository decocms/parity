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

# Context budget (every agent)

Every turn re-reads the whole conversation, so what you pull in is paid once per
remaining turn. The long runs (a porter measured at ~70 turns, up to 230k context)
are where it adds up; the other agents run shorter, but the same reads cost the same.

- Never read `migration.json`, `migration-plan.json`, `cms-sweep-plan.json`, a
  `.gen.*` file, a lockfile or a `.output` log whole (60-80 kB each, one read cost
  ~20k tokens for the rest of the run). Extract what you need: `jq '.queue[] |
  select(.id=="X")' file`, `grep -n`, or `parity plan status`.
- Read source and docs by range (`sed -n 100,180p`, `grep -n pattern file`), not
  `cat` of a whole file you will need three lines of. Read a file once and keep the
  conclusion; do not re-open it.
- Bound command output: `| tail -40`, `git diff --stat` before `git diff -- <file>`,
  `deco check ... | head -40` plus the count (`| wc -l`), never a full dump.
- Final report: at most 40 lines. Put the rest in a file and give its path.

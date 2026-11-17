# /parity:decide

Answer a question the run parked, without the run having waited for you.

An autonomous migration (`autonomy.mode: "autonomous"`, see "Run contract" in
`skills/migration-orchestrator/SKILL.md`) never stops to ask: a judgement it cannot
settle, or a hard stop (creating a repo, publishing CMS content, a login only a person
can do), is appended to `.parity/questions.jsonl` and the run goes on. This command is
the smallest way to answer.

## Usage

- `/parity:decide` — list the open questions (id, question, options, the default the
  run applied or `blocked`, what it blocks).
- `/parity:decide <id> <answer>` — answer one. `<answer>` is one of its options or free
  text.

## Trigger

Resolve `.parity/migration.json` as the orchestrator does (the TARGET repo). Every shell
command goes through `runner`.

1. Read `.parity/questions.jsonl` (last line per `id` wins). No `<id>`: print the open
   ones and stop. Unknown or already answered id: say so and stop.
2. Append the answer, through `runner`, as one line (never edit the file):

   ```
   cat >> <target.dir>/.parity/questions.jsonl <<'EOF'
   {"id":"<id>","ts":"<iso>","status":"answered","answer":"<answer>","by":"user"}
   EOF
   ```

   then `parity event question-answered --dir <target.dir>/.parity --data '{"id":"<id>"}'`.
3. **Apply it**, so the answer unblocks the work and not just the file:
   - an `as-is` / `upgrade` / `vanished` answer on a component →
     `parity plan set-status <name> <answer> --note "<YYYY-MM-DD>: owner decision (<id>)" --dir <target.dir>/.parity`
     (an `upgrade` also needs `parity plan set-reference`), and an entry in
     `state.decisions` with `delegated: false`;
   - a hard stop approved (create the repo, create the site, promote, load the
     catalog) → add its authorisation to `autonomy.authorized` and let the phase that
     parked it perform it;
   - a client note (`client-notes`) → apply as `phases/reconcile.md` describes, then post
     the confirmation on the card;
   - a credential done by the user → re-dispatch what it blocked.
4. If the run is idle (it ended on `run-parked`), continue it now with `/parity:resume`
   semantics — the answer is the thing it was waiting for. Otherwise the running loop
   picks the answer up on its next step.

An answer that reverses a delegated decision (`parity plan set-status <name> pending`
and a note) is the same command: the decision log is for review, and this is how a
review changes something.

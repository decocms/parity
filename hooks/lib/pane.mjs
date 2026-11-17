// Reading a Claude Code terminal pane (tmux capture-pane text + cursor) to
// decide whether it is safe to type into. Conservative on purpose: "idle" needs
// a positive sign, so unknown screens are never typed into. An unreadable
// screen costs a skipped restart; a wrong guess types a slash command into a
// permission dialog or onto the end of a half-typed message.
//
// Calibrated on real Claude Code 2.1.x screens (tests/plugin/fixtures/panes):
//   - the input is a bare `❯ ` line between two `────` rules, with the mode
//     footer (`⏵⏵ accept edits on …`) under it. There is no `│ > │` box.
//   - an EMPTY input can still show dim placeholder text (`❯ Try "fix lint
//     errors"` on a fresh session), so the text after `❯` cannot say "empty".
//     The cursor can: it sits right after `❯ ` (x = 2) only when nothing is
//     typed; typed text and the slash-command menu move it right.
//   - a running turn keeps the same empty prompt, and says `esc to interrupt`
//     in the footer line.
//   - dialogs (`/help`, trust, permission) have no prompt line at all.

const BUSY = /esc to interrupt|ctrl\+c to interrupt|\(running \w+ hook|… \(\d+s/i;
const DIALOG =
  /do you want to|\(y\/n\)|❯\s*\d+\.\s|press enter to (continue|confirm)|enter to confirm|esc to cancel|select an option|allow (once|always)/i;
const RULE = /^─{10,}/;
const PROMPT_X = 2; // the width of "❯ "

/**
 * @param {string} text   `tmux capture-pane -p`
 * @param {{x:number,y:number}} [cursor]  `#{cursor_x} #{cursor_y}` (0-based, visible pane)
 * @returns {"idle"|"busy"|"dialog"|"unknown"}
 */
export function paneState(text, cursor) {
  const lines = String(text).split("\n");
  // A pane is as tall as the terminal: the screen's own last lines, not its blank padding.
  const used = lines.filter((l) => l.trim()).length ? lines.findLastIndex((l) => l.trim()) + 1 : 0;
  const tail = lines.slice(Math.max(0, used - 14), used).join("\n");
  if (DIALOG.test(tail)) return "dialog";
  if (BUSY.test(tail)) return "busy";
  if (!cursor) return "unknown";
  const line = lines[cursor.y] ?? "";
  const above = lines[cursor.y - 1] ?? "";
  return line.startsWith("❯") && cursor.x === PROMPT_X && RULE.test(above) ? "idle" : "unknown";
}

export function parseCursor(out) {
  const m = /^(\d+) (\d+)\s*$/.exec(String(out));
  return m ? { x: Number(m[1]), y: Number(m[2]) } : undefined;
}

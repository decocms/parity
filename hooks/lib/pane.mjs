// Reading a Claude Code terminal pane (tmux capture-pane text) to decide whether
// it is safe to type into. Conservative on purpose: "idle" needs a positive
// sign (an EMPTY prompt line and nothing busy or asking), so unknown screens
// are never typed into. An unreadable screen costs a skipped restart; a wrong
// guess types a slash command into a permission dialog.

const BUSY = /esc to interrupt|ctrl\+c to interrupt|\(thinking\)|… \(\d+s/i;
const DIALOG =
  /do you want to|\(y\/n\)|❯\s*\d+\.\s|press enter to (continue|confirm)|esc to cancel|select an option|allow (once|always)/i;
// An empty input line of the prompt box: "│ > │", "> ", "❯" with nothing after.
const EMPTY_PROMPT = /^[\s│|]*[>❯]\s*[│|]?\s*$/;

/** @returns {"idle"|"busy"|"dialog"|"unknown"} */
export function paneState(text) {
  const lines = String(text).split("\n");
  const tail = lines.slice(-14);
  const t = tail.join("\n");
  if (DIALOG.test(t)) return "dialog";
  if (BUSY.test(t)) return "busy";
  return tail.some((l) => EMPTY_PROMPT.test(l)) ? "idle" : "unknown";
}

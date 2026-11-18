/**
 * Wake an IDLE migration session after `parity task add`. A session sitting at
 * its prompt has no Stop to deliver the inbox on, so we type `/parity:resume`
 * into its tmux pane, the same way the context restart does — and under the
 * same rule: only a verified idle prompt is ever typed into. A busy session
 * gets the task from its next Stop; a dialog or half-typed message must never
 * receive keystrokes.
 *
 * `paneState` is a copy of `hooks/lib/pane.mjs` (the published CLI cannot import
 * the plugin's hooks); `tests/task/wake.test.ts` runs the real pane fixtures
 * through both and fails if they disagree.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BUSY = /esc to interrupt|ctrl\+c to interrupt|\(running \w+ hook|… \(\d+s/i;
const DIALOG =
  /do you want to|\(y\/n\)|❯\s*\d+\.\s|press enter to (continue|confirm)|enter to confirm|esc to cancel|select an option|allow (once|always)/i;
const RULE = /^─{10,}/;
const PROMPT_X = 2;

export type PaneState = "idle" | "busy" | "dialog" | "unknown";

export function paneState(text: string, cursor?: { x: number; y: number }): PaneState {
  const lines = String(text).split("\n");
  let used = lines.length;
  while (used > 0 && !lines[used - 1]?.trim()) used--;
  const tail = lines.slice(Math.max(0, used - 14), used).join("\n");
  if (DIALOG.test(tail)) return "dialog";
  if (BUSY.test(tail)) return "busy";
  if (!cursor) return "unknown";
  const line = lines[cursor.y] ?? "";
  const above = lines[cursor.y - 1] ?? "";
  return line.startsWith("❯") && cursor.x === PROMPT_X && RULE.test(above) ? "idle" : "unknown";
}

const NUDGE = "/parity:resume";

export type WakeResult = "woken" | "no-pane" | `not-idle:${string}` | "send-failed";

/** `pane.json` is written by the autonomy Stop hook: {pane, socket}. */
export function wakeSession(dir: string): WakeResult {
  const rec = join(dir, "pane.json");
  if (!existsSync(rec)) return "no-pane";
  let pane: { pane?: string; socket?: string };
  try {
    pane = JSON.parse(readFileSync(rec, "utf8"));
  } catch {
    return "no-pane";
  }
  if (!pane.pane) return "no-pane";
  const bin = process.env.PARITY_TMUX_BIN ?? "tmux";
  const base = pane.socket ? ["-S", pane.socket] : [];
  const tmux = (...a: string[]) => spawnSync(bin, [...base, ...a], { encoding: "utf8", timeout: 10_000 });
  const screen = () => {
    const r = tmux("capture-pane", "-p", "-t", pane.pane as string);
    if (r.status !== 0) return null;
    const c = tmux("display-message", "-p", "-t", pane.pane as string, "#{cursor_x} #{cursor_y}");
    const m = c.status === 0 ? /^(\d+) (\d+)\s*$/.exec(c.stdout) : null;
    return paneState(r.stdout, m ? { x: Number(m[1]), y: Number(m[2]) } : undefined);
  };
  // Idle on two consecutive reads: right after a Stop the UI can flash an empty prompt.
  for (let i = 0; i < 2; i++) {
    if (i) spawnSync("sleep", ["0.5"]);
    const st = screen();
    if (st !== "idle") return `not-idle:${st ?? "pane-gone"}`;
  }
  if (tmux("send-keys", "-t", pane.pane, "-l", NUDGE).status !== 0) return "send-failed";
  spawnSync("sleep", ["0.4"]);
  return tmux("send-keys", "-t", pane.pane, "Enter").status === 0 ? "woken" : "send-failed";
}

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

/**
 * "Entrar com a conta": the hub runs `claude setup-token` on its own machine and relays the two
 * things a person has to do — open the sign-in link, paste the code back. The token it prints never
 * leaves this process: `finish` hands it to the caller, which writes it to the pool.
 *
 * `claude setup-token` is an Ink TUI and will not run without a terminal. `script` is not enough:
 * on macOS it refuses a stdin that is a pipe or a FIFO (both are sockets there), and a pipe is the
 * only way to type the code in. So a dozen lines of python3 (`pty` is stdlib on macOS and Linux)
 * open the PTY and relay bytes both ways. The PTY is made 2000 columns wide before the CLI starts:
 * at the default 80 Ink wraps the link and the token across lines and neither regex below would
 * see them whole.
 */
const PTY_RELAY = `
import os, pty, sys, select, fcntl, termios, struct
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 2000, 0, 0))
    os.execvp(sys.argv[1], sys.argv[1:])
src = [fd, 0]
while True:
    r = select.select(src, [], [])[0]
    if fd in r:
        try:
            b = os.read(fd, 65536)
        except OSError:
            break
        if not b:
            break
        os.write(1, b)
    if 0 in r:
        b = os.read(0, 65536)
        if b:
            os.write(fd, b)
        else:
            src = [fd]
`;
export const SETUP_TOKEN_COMMAND: string[] = ["python3", "-c", PTY_RELAY, "claude", "setup-token"];

// Ink renders a link as an OSC 8 hyperlink and its text with cursor moves for spaces; the target
// of the hyperlink is the one copy that is never split.
// Each pattern needs the character AFTER its match, so a value cut between two reads never passes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the ESC and BEL bytes is the point
const OSC8_URL = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b]+)(?=[\x07\x1b])/;
const PLAIN_URL = /https:\/\/claude\.(?:ai|com)\/(?:cai\/)?oauth\/authorize\S+(?=\s)/;
// The CLI's own reason when it refuses the code. It never contains the secret; finish() still drops it if it echoes the submitted code.
// Needs the newline after it, so a line cut between two reads is never taken for the whole message.
const OAUTH_ERROR = /OAuth error:[^\n]*(?=\n)/;
const TOKEN = /sk-ant-oat\d*-[\w-]{20,}(?=[^\w-])/;
export const strip = (s: string) =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
    .replace(/\x1b\][^\x07]*\x07/g, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
    .replace(/\x1b\[(\d*)C/g, (_m, n) => " ".repeat(Number(n) || 1))
    // Ink also spaces words with an absolute column move (ESC[<n>G): deleting it glues "OAuth error:That code…".
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
    .replace(/\x1b\[\d*G/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
    .replace(/\x1b\[[0-9;?>]*[a-zA-Z]/g, "")
    .replace(/\r/g, "");

/** The last few lines the CLI printed, one line, with the submitted code and anything token-shaped masked. */
const lastLines = (out: string, code: string): string => {
  let t = out.replace(/sk-ant-[\w-]+/g, "sk-ant-…");
  for (const part of [code, ...code.split("#")]) if (part.length >= 8) t = t.split(part).join("…");
  const lines = t
    .split("\n")
    .map((l) => l.replace(/[\s─│╭╮╰╯✻✽✶✳✢·*]+/g, " ").trim())
    .filter((l) => l.length > 1);
  return lines.slice(-3).join(" / ").slice(-300);
};

interface Session {
  id: string;
  child: ChildProcess;
  out: string;
  timer: NodeJS.Timeout;
}

export interface Logins {
  start(): Promise<{ id: string; url: string } | { error: string }>;
  finish(id: string, code: string): Promise<{ token: string } | { error: string }>;
  cancel(id: string): void;
}

export function createLogins(
  o: { command?: string[]; ttlMs?: number; waitMs?: number } = {},
): Logins {
  const command = o.command ?? SETUP_TOKEN_COMMAND;
  const ttlMs = o.ttlMs ?? 10 * 60_000;
  // Minutes, not seconds: after the code the CLI exchanges it and checks the subscription, and a slow
  // answer used to end here as a refusal nobody could explain.
  const waitMs = o.waitMs ?? 120_000;
  // ponytail: one sign-in at a time; a second start cancels the first. Enough for one admin page.
  let current: Session | null = null;

  const stop = (s: Session) => {
    clearTimeout(s.timer);
    if (s.child.exitCode === null) s.child.kill("SIGKILL");
    if (current === s) current = null;
  };

  /** Resolves with the first match of `re` in the output, or null when the CLI exits or time runs out. */
  const waitFor = (s: Session, pick: (out: string) => string | null): Promise<string | null> =>
    new Promise((resolve) => {
      const check = () => {
        const v = pick(s.out);
        if (v) done(v);
      };
      const done = (v: string | null) => {
        clearTimeout(t);
        s.child.stdout?.off("data", check);
        s.child.off("exit", onExit);
        resolve(v);
      };
      const onExit = () => done(pick(s.out));
      const t = setTimeout(() => done(null), waitMs);
      s.child.stdout?.on("data", check);
      s.child.once("exit", onExit);
      check();
    });

  return {
    async start() {
      if (current) stop(current);
      let child: ChildProcess;
      try {
        // BROWSER: the hub may be a remote box; the person opens the link from the page, not here.
        child = spawn(command[0] as string, command.slice(1), {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, BROWSER: "true" },
        });
      } catch {
        return {
          error:
            "não deu para iniciar o `claude setup-token` no computador do hub (precisa de python3 e do Claude Code)",
        };
      }
      const s: Session = {
        id: randomBytes(6).toString("hex"),
        child,
        out: "",
        timer: setTimeout(() => stop(s), ttlMs),
      };
      child.on("error", () => stop(s));
      child.stdout?.on("data", (b: Buffer) => {
        s.out += b.toString("utf8");
      });
      child.stderr?.on("data", (b: Buffer) => {
        s.out += b.toString("utf8");
      });
      current = s;
      const url = await waitFor(
        s,
        (out) => OSC8_URL.exec(out)?.[1] ?? PLAIN_URL.exec(strip(out))?.[0] ?? null,
      );
      if (!url) {
        stop(s);
        return {
          error:
            "o `claude setup-token` não mostrou o link de login (o Claude Code está instalado no computador do hub?)",
        };
      }
      return { id: s.id, url };
    },

    async finish(id, code) {
      const s = current;
      if (!s || s.id !== id)
        return { error: "esse login expirou ou foi cancelado: comece de novo" };
      const clean = code.trim();
      if (!/^[\w#.~-]{8,400}$/.test(clean))
        return { error: "código inválido: cole exatamente o que a página da Anthropic mostrou" };
      const before = s.out.length;
      // Claude Code turns bracketed paste on (ESC[?2004h) and treats a long chunk as a paste: a `\r` inside
      // it becomes a newline in the field, not Enter, and the CLI waits forever. A short code (as in a
      // quick test) slips under that and submits, which is how this hid. So: the code as an explicit
      // paste, then Enter on its own write.
      s.child.stdin?.write(`\x1b[200~${clean}\x1b[201~`);
      await new Promise((r) => setTimeout(r, 300));
      s.child.stdin?.write("\r");
      // Only output after the code counts: nothing before it can be the token.
      // Stops at the token, or at the CLI's own refusal: it may not exit after one.
      const got = await waitFor(s, (out) => {
        const t = strip(out.slice(before));
        return TOKEN.exec(t)?.[0] ?? OAUTH_ERROR.exec(t)?.[0] ?? null;
      });
      // Still running here means the wait ran out, not that the CLI gave up.
      const timedOut = !got && s.child.exitCode === null;
      stop(s);
      if (got && TOKEN.test(`${got} `)) return { token: got };
      const said = got?.replace(/\s+/g, " ").trim();
      if (said && !said.includes(clean)) return { error: said };
      // Neither a token nor a refusal: say what the CLI did show, so the next failure has a cause on screen.
      // The code (each half of code#state) and anything token-shaped are masked; it is the admin's own sign-in.
      const tail = lastLines(strip(s.out.slice(before)), clean);
      return {
        error: `a Anthropic não aceitou o código (ele vale uma vez e expira rápido): comece de novo${timedOut ? " (sem resposta do Claude Code a tempo)" : ""}${tail ? ` — o Claude Code mostrou: ${tail}` : ""}`,
      };
    },

    cancel(id) {
      if (current?.id === id) stop(current);
    },
  };
}

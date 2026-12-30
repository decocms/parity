/**
 * A shell command → every simple command in it, for the dispatch policy to judge one by one.
 *
 * It follows quotes, chains, pipes, subshells, `$(…)`, backticks and heredocs. It does NOT run
 * anything: a word that depends on an expansion or a glob is marked `dynamic`, and the policy decides
 * what an unknown word means where it stands. What cannot be parsed throws, and a throw is a denial.
 */
export interface Word {
  text: string;
  /** Part of it is only known when the shell runs it (`$X`, `$(…)`, a glob, `{a,b}`). */
  dynamic: boolean;
}

export interface ShellCommand {
  words: Word[];
  /** Files it writes through `>`, `>>`, `&>`… */
  writes: Word[];
  /** Files it reads through `<`. */
  reads: Word[];
  /** What a heredoc or a here-string feeds it. */
  stdin?: Word;
}

export function parseShell(src: string): ShellCommand[] {
  const out: ShellCommand[] = [];
  let i = 0;

  /** From an opening `"` (already consumed) to the closing one. */
  const quoted = (w: Word): void => {
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '"') {
        i++;
        return;
      }
      if (c === "\\" && /["\\$`\n]/.test(src[i + 1] ?? "")) {
        if (src[++i] !== "\n") w.text += src[i];
      } else if (c === "$" || c === "`") {
        expansion(w);
        i--;
      } else w.text += c;
    }
    throw new Error("unclosed double quote");
  };

  /** At a `$` or a backtick: the word becomes dynamic, and a command inside is parsed too. */
  const expansion = (w: Word): void => {
    if (src[i] === "`") {
      const end = /(?<!\\)`/g;
      end.lastIndex = i + 1;
      const close = end.exec(src)?.index;
      if (close === undefined) throw new Error("unclosed backtick");
      out.push(...parseShell(src.slice(i + 1, close).replace(/\\([`$\\])/g, "$1")));
      i = close + 1;
      w.text += "$()";
    } else if (src[i + 1] === "(") {
      i += 2;
      list(")");
      w.text += "$()"; // the hole stays visible: `$(…)a.ts` is not the path `a.ts`
    } else if (!/[\w{*@#?!$'"-]/.test(src[i + 1] ?? "")) {
      w.text += src[i++]; // a lone `$` is a character
      return;
    } else w.text += src[i++];
    w.dynamic = true;
  };

  /** Commands up to `close` (or the end of the text when there is none). */
  function list(close?: ")"): void {
    let cmd: ShellCommand = { words: [], writes: [], reads: [] };
    let word: Word | null = null;
    let target: "write" | "read" | "stdin" | "heredoc" | null = null;
    const heredocs: Array<{ cmd: ShellCommand; end: string; quoted: boolean; tabs: boolean }> = [];
    let heredocTabs = false;
    let wasQuoted = false;
    const open = (): Word => {
      word ??= { text: "", dynamic: false };
      return word;
    };
    const endWord = () => {
      if (!word) return;
      if (target === "write") cmd.writes.push(word);
      else if (target === "read") cmd.reads.push(word);
      else if (target === "stdin") cmd.stdin = word;
      else if (target === "heredoc")
        heredocs.push({ cmd, end: word.text, quoted: wasQuoted, tabs: heredocTabs });
      else if (target === null) cmd.words.push(word);
      word = null;
      target = null;
      wasQuoted = false;
    };
    const endCommand = () => {
      endWord();
      if (
        cmd.words.length ||
        cmd.writes.length ||
        cmd.reads.length ||
        cmd.stdin ||
        heredocs.some((h) => h.cmd === cmd)
      )
        out.push(cmd);
      cmd = { words: [], writes: [], reads: [] };
    };
    while (i < src.length) {
      const c = src[i] as string;
      if (c === "\\") {
        if (src[i + 1] !== "\n") open().text += src[i + 1] ?? "";
        wasQuoted = true;
        i += 2;
      } else if (c === "'") {
        const end = src.indexOf("'", i + 1);
        if (end < 0) throw new Error("unclosed single quote");
        open().text += src.slice(i + 1, end);
        wasQuoted = true;
        i = end + 1;
      } else if (c === '"') {
        i++;
        wasQuoted = true;
        quoted(open());
      } else if (c === "$" || c === "`") expansion(open());
      else if (c === "\n") {
        endCommand();
        i++;
        for (const h of heredocs.splice(0)) {
          const lines: string[] = [];
          for (;;) {
            if (i >= src.length) break; // the shell takes the end of the text as the end of the body
            const nl = src.indexOf("\n", i);
            const line = src.slice(i, nl < 0 ? src.length : nl);
            i = nl < 0 ? src.length : nl + 1;
            if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.end) break;
            lines.push(line);
          }
          const body = lines.join("\n");
          h.cmd.stdin = { text: body, dynamic: !h.quoted && /[$`]/.test(body) };
          // An unquoted body is expanded: `$(…)` in it runs even when the text is only data.
          if (h.cmd.stdin.dynamic)
            out.push(...parseShell(`: "${body.replace(/"/g, " ")}"`).slice(0, -1));
        }
      } else if (/\s/.test(c)) {
        endWord();
        i++;
      } else if (c === "#" && !word) {
        const nl = src.indexOf("\n", i);
        i = nl < 0 ? src.length : nl;
      } else if (c === ")" && close) {
        endCommand();
        i++;
        return;
      } else if (c === "(") {
        endCommand();
        i++;
        list(")");
      } else if (c === "&" && src[i + 1] === ">") {
        endWord();
        i += src[i + 2] === ">" ? 3 : 2;
        target = "write";
      } else if (c === ">" || c === "<") {
        if (word && /^\d+$/.test((word as Word).text)) word = null; // `2>`
        endWord();
        const op = /^(?:<<<|<<-|<<|<&|<>|<|>>|>&|>\||>)/.exec(src.slice(i))?.[0] as string;
        i += op.length;
        if (src[i] === "(" && op.length === 1) {
          // `<(cmd)` / `>(cmd)`: a file name to its command, a command to us.
          i++;
          list(")");
          cmd.words.push({ text: "", dynamic: true });
        } else if (op === ">&" && /^(?:\d+-?|-)(?![^\s;&|)])/.test(src.slice(i))) {
          i += (/^[\d-]+/.exec(src.slice(i))?.[0] as string).length; // `>&2`: no file
        } else {
          heredocTabs = op === "<<-";
          target =
            op === "<<<"
              ? "stdin"
              : op.startsWith("<<")
                ? "heredoc"
                : op.startsWith("<") && op !== "<>"
                  ? "read"
                  : "write";
        }
      } else if (/[;&|)]/.test(c)) {
        endCommand();
        i++;
      } else {
        const w = open();
        w.text += c;
        if (/[*?[]/.test(c) || (c === "{" && /^\{[^\s}]*(?:,|\.\.)/.test(src.slice(i))))
          w.dynamic = true;
        i++;
      }
    }
    if (close) throw new Error("unclosed parenthesis");
    endCommand();
  }

  list();
  return out;
}

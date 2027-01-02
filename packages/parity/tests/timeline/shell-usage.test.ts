import { describe, expect, it } from "vitest";
import { namedCommands, readShell } from "../../src/timeline/shell-usage.ts";

const words = (cmd: string) => readShell(cmd).parity.map((p) => p.words.join(" "));

describe("reading one shell call by name", () => {
  it("finds the parity command past assignments and launchers", () => {
    expect(words("parity probe --selector .hero --json")).toEqual(["probe"]);
    expect(words("env X=1 timeout 60 npx parity route check --dir .parity")).toEqual([
      "route check",
    ]);
    expect(words("cd /w && parity gate --json | head -40")).toEqual(["gate"]);
    expect(readShell("cd /w && parity gate --json | head -40").purpose).toBe("parity");
  });

  it("false positive: `.parity/` in a path is not the command", () => {
    const r = readShell("cat .parity/steps/d-1.jsonl && ls ./.parity/parity");
    expect(r.parity).toEqual([]);
    expect(r.programs).toEqual(["cat", "ls"]);
    expect(r.purpose).toBe("read-code");
  });

  it("false positive: a command named inside a quoted text is not a call", () => {
    expect(words('echo "now run parity probe --json"')).toEqual([]);
    const g = readShell('grep -rn "parity section" agents/');
    expect(g.parity).toEqual([]);
    expect(g.hand).toEqual(["grep"]);
  });

  it("false positive: `--help` is a read of the manual, not a use", () => {
    const r = readShell("parity probe --help");
    expect(r.parity).toHaveLength(1);
    expect(r.parity[0]).toMatchObject({ words: ["probe"], help: true });
    // Its own share of the output: a read of the manual is not a use of the command.
    expect(r.purpose).toBe("parity-help");
    // With a real call beside it, the call is what the output was for.
    expect(readShell("parity probe --help; parity probe --json").purpose).toBe("parity");
    expect(readShell("parity help heatmap").parity[0]).toMatchObject({
      words: ["heatmap"],
      help: true,
    });
  });

  it("counts what `parity exec` runs as itself, from its heredoc or after `--`", () => {
    const heredoc = readShell("parity exec <<'EOF'\nparity gate --json\nEOF");
    expect(heredoc.parity.map((p) => [p.words.join(" "), p.viaExec])).toEqual([
      ["exec", false],
      ["gate", true],
    ]);
    const argv = readShell("parity exec -- parity heatmap --json");
    expect(argv.parity.map((p) => [p.words.join(" "), p.viaExec])).toEqual([
      ["exec", false],
      ["heatmap", true],
    ]);
    // An unquoted heredoc with an expansion is only known to the shell.
    expect(readShell('parity exec <<EOF\nparity gate --cand "$URL"\nEOF').unreadable).toBe(true);
  });

  it("names what the agent did by hand", () => {
    expect(readShell("python3 - <<'PY'\nimport json\nprint(1)\nPY").hand).toEqual(["own-parser"]);
    expect(
      readShell("node -e \"const { chromium } = require('playwright'); chromium.launch()\"").hand,
    ).toEqual(["browser-script"]);
    expect(readShell("node measure.mjs --url x").hand).toEqual(["script-file"]);
    expect(readShell("curl -s https://www.example.com/p/1").hand).toEqual(["fetch"]);
    expect(readShell("curl -s https://api.github.com/repos/acme/x/pulls").hand).toEqual(["gh"]);
    expect(readShell("gh pr view 3 && git log -3").hand).toEqual(["gh", "git"]);
    expect(readShell("curl -s https://www.example.com/").purpose).toBe("fetch-store");
  });

  it("tells reading production, measuring and a script whose aim is not read apart", () => {
    const py = (code: string) => readShell(`python3 - <<'PY'\n${code}\nPY`).purpose;
    expect(py("import requests\nr = requests.get('https://www.example.com/a.css')")).toBe(
      "read-production",
    );
    expect(
      py(
        "from bs4 import BeautifulSoup\nsoup = BeautifulSoup(open('page.html').read(), 'html.parser')",
      ),
    ).toBe("read-production");
    expect(
      py("import re\ncss = open('theme.css').read()\nprint(re.findall(r'\\.footer[^{]*{', css))"),
    ).toBe("read-production");
    expect(py("from PIL import Image\nprint(Image.open('shot.png').size)")).toBe("measure");
    expect(readShell("node -e \"const {chromium}=require('playwright')\"").purpose).toBe("measure");
    // Its code is not on record (a file on disk): what it does is not claimed.
    expect(readShell("python3 measure.py").purpose).toBe("measure-script");
    expect(py("import json\nprint(len(json.load(open('plan.json'))['components']))")).toBe(
      "measure-script",
    );
    // A script written to a scratch file and run in the same call is read from its heredoc.
    expect(
      readShell("cat > /tmp/m.py <<'PY'\nimport urllib.request\nPY\npython3 /tmp/m.py").purpose,
    ).toBe("read-production");
  });

  it("false positive: an agent writing the target's file with the shell is not a script made by hand", () => {
    const w = readShell(
      "cat > src/sections/Footer.tsx <<'EOF'\nexport default function Footer() { return <footer/> }\nEOF",
    );
    expect(w.purpose).toBe("write-code");
    expect(w.hand).toEqual([]);
    expect(w.writesFiles).toEqual(["src/sections/Footer.tsx"]);
    expect(readShell("echo 'export {}' > src/a.ts").purpose).toBe("write-code");
    expect(readShell("printf '%s' x | tee src/b.css").purpose).toBe("write-code");
    // Reading is still reading, and a scratch file is not the target's code.
    expect(readShell("cat src/sections/Footer.tsx").purpose).toBe("read-code");
    expect(readShell("echo x > /tmp/notes.txt").purpose).toBe("other");
    expect(readShell("cat a.log 2>/dev/null").purpose).toBe("read-code");
  });

  it("says unreadable instead of reading a broken command as nothing", () => {
    const r = readShell('echo "unclosed');
    expect(r.unreadable).toBe(true);
    expect(r.parity).toEqual([]);
  });
});

describe("the commands a text tells an agent to run", () => {
  it("reads code spans and fenced blocks only, with the same parser", () => {
    const md = [
      "Measure with `parity probe` (run `parity probe --help` first), verify with `parity gate`.",
      "In prose, parity section is not a command. Neither is `parity:runner`.",
      "```bash",
      "parity route check --dir .parity --json",
      "echo 'parity heatmap'",
      "```",
      "A placeholder: `parity <command>`.",
    ].join("\n");
    const got = namedCommands(md)
      .map((w) => w.join(" "))
      .sort();
    expect(got.length).toBeGreaterThan(0);
    expect(got).toEqual(["gate", "probe", "route check"]);
  });
});

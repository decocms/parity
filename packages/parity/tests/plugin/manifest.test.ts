import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");
const readJson = (rel: string) => JSON.parse(readFileSync(resolve(root, rel), "utf8"));

describe("plugin manifests", () => {
  const plugin = readJson(".claude-plugin/plugin.json");
  const marketplace = readJson(".claude-plugin/marketplace.json");

  it("plugin.json has required keys", () => {
    for (const key of ["name", "version", "description"]) {
      expect(plugin[key], key).toBeTruthy();
    }
  });

  it("uses the conventional hooks file, not an explicit manifest reference", () => {
    // Claude Code auto-loads hooks/hooks.json by convention. Referencing it via
    // manifest.hooks too triggers a "Duplicate hooks file" load error on install.
    expect(existsSync(resolve(root, "hooks", "hooks.json")), "hooks/hooks.json").toBe(true);
    expect(
      plugin.hooks,
      "plugin.json must NOT re-reference the conventional hooks file",
    ).toBeUndefined();
  });

  it("wires the PreToolUse(Bash) runner gate to an existing script", () => {
    const hooks = readJson("hooks/hooks.json").hooks;
    const bashGate = (hooks.PreToolUse ?? []).find(
      (h: { matcher?: string }) => h.matcher === "Bash",
    );
    expect(bashGate, "PreToolUse Bash matcher").toBeTruthy();
    const cmd = bashGate.hooks[0].command as string;
    expect(cmd).toContain("require-runner.mjs");
    expect(existsSync(resolve(root, "hooks", "require-runner.mjs")), "require-runner.mjs").toBe(
      true,
    );
  });

  it("marketplace.json matches the Claude Code catalog schema", () => {
    // owner object + non-empty plugins[] — without these, `claude plugin
    // marketplace add` registers the marketplace but finds zero installable
    // plugins. Guards against the "app-store listing" shape that shipped in #268.
    expect(marketplace.owner?.name, "marketplace.owner.name").toBeTruthy();
    expect(Array.isArray(marketplace.plugins), "marketplace.plugins is array").toBe(true);
    expect(marketplace.plugins.length, "marketplace.plugins non-empty").toBeGreaterThan(0);

    for (const entry of marketplace.plugins) {
      expect(entry.name, "plugins[].name").toBeTruthy();
      // source resolves to a dir holding a plugin.json
      const manifestPath = resolve(root, entry.source ?? ".", ".claude-plugin", "plugin.json");
      expect(existsSync(manifestPath), entry.source).toBe(true);
      // the entry's plugin.json declares the same name
      const declared = JSON.parse(readFileSync(manifestPath, "utf8"));
      expect(declared.name, `${entry.name} plugin.json name`).toBe(entry.name);
    }
  });

  it("agents/skills/commands dirs exist", () => {
    for (const dir of ["agents", "skills", "commands"]) {
      expect(existsSync(resolve(root, dir)), dir).toBe(true);
    }
  });

  it("every agent .md declares a name in front-matter", () => {
    const agents = readdirSync(resolve(root, "agents")).filter((f) => f.endsWith(".md"));
    expect(agents.length).toBeGreaterThan(0);
    for (const file of agents) {
      const text = readFileSync(resolve(root, "agents", file), "utf8");
      expect(text, file).toMatch(/^---[\s\S]*?\nname:\s*\S/m);
    }
  });

  // Without a description Claude Code lists every agent as "Agent from parity
  // plugin" and every /parity:* command blank in the menu — nothing to route by
  // outside the orchestrator. `claude plugin validate` only warns, so it is pinned here.
  it.each(["agents", "commands"])("every %s .md declares a description in front-matter", (dir) => {
    const files = readdirSync(resolve(root, dir)).filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const front = /^---\n([\s\S]*?)\n---/.exec(
        readFileSync(resolve(root, dir, file), "utf8"),
      )?.[1];
      expect(front, `${dir}/${file} has front-matter`).toBeTruthy();
      expect(front, `${dir}/${file}`).toMatch(/^description:\s*\S/m);
    }
  });
});

describe("subagent reply contract", () => {
  const agentsDir = resolve(root, "agents");
  const agents = readdirSync(agentsDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({ name: f, text: readFileSync(resolve(agentsDir, f), "utf8") }));

  it("finds the agent files", () => {
    expect(agents.length).toBeGreaterThan(10);
  });

  // Every agent returns a structured result to the orchestrator, and the
  // orchestrator has exactly one parse rule: the last line starting with
  // `PARITY_RESULT: `. Before the prefix existed the rule was "the last {…} in
  // the reply", which picked the wrong object whenever the agent's own output
  // carried JSON — `parity … --json` and `gh … --json` both do. An agent whose
  // prose forgets the prefix does not error; it silently hands back a value
  // nobody produced, which is why this is a test and not a convention.
  it.each(agents.map((a) => a.name))("%s documents the PARITY_RESULT prefix", (name) => {
    const { text } = agents.find((a) => a.name === name)!;
    expect(text).toContain("PARITY_RESULT: {");
  });

  it("no agent still instructs the old last-brace parse rule", () => {
    // Matches the instruction form ("the orchestrator parses the last {…}"),
    // not a historical mention of it — runner.md explains why the prefix
    // exists, and that explanation has to be allowed to name the old rule.
    const offenders = agents
      .filter((a) => /pars(?:e|es|ed) the last/i.test(a.text.replace(/\n/g, " ")))
      .map((a) => a.name);
    expect(offenders, "agents still instructing the old parse rule").toEqual([]);
  });

  it("the orchestrator router states the one parse rule", () => {
    const router = readFileSync(
      resolve(root, "skills", "migration-orchestrator", "SKILL.md"),
      "utf8",
    );
    expect(router).toContain("PARITY_RESULT: ");
  });
});

describe("porter source precedence", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

  // A run that ports from screenshots while the implementation sits on disk
  // produces something that looks close at one viewport in one state, and a
  // person then spends hours pointing at what is wrong. The porter used to be
  // handed `component.file` and never told to open it, so this asserts both
  // halves of the fix: the porter is told, and the orchestrator passes what it
  // needs to obey.
  it("porter is told to translate the source file, not the capture", () => {
    const porter = read("agents", "porter.md");
    expect(porter).toContain("source_dir");
    expect(porter).toMatch(/open that file and\s+translate it/);
    expect(porter, "the capture must be described as the oracle, not the source").toMatch(
      /the oracle/,
    );
  });

  it("every porter dispatch point passes source_dir", () => {
    for (const file of [
      ["skills", "migration-orchestrator", "phases", "porting.md"],
      ["skills", "migration-orchestrator", "phases", "pages.md"],
      ["skills", "migration-orchestrator", "SKILL.md"],
    ]) {
      expect(read(...file), file.join("/")).toContain("source_dir");
    }
  });
});

describe("stage defaults", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

  // A global queue means no page ever finishes: five issues from five places and
  // nothing to show anyone. `pages` was always the right posture and was the
  // opt-in one, so the default was quietly producing the failure mode the page
  // loop exists to prevent.
  it("the state schema defaults the stage to pages", () => {
    expect(read("skills", "migration-orchestrator", "SKILL.md")).toMatch(/"stage":\s*"pages"/);
  });

  it("the page loop marks pages as the default and says why", () => {
    const pages = read("skills", "migration-orchestrator", "phases", "pages.md");
    expect(pages).toContain("`pages` is the default");
    expect(pages).toContain("(default)");
  });

  // A fixed concurrency cap is the wrong axis: two porters editing different
  // section directories cannot collide however many there are, and two that both
  // touch the CMS whitelist collide even at two.
  it("porting parallelism is capped by write-target overlap, not a number", () => {
    const porting = read("skills", "migration-orchestrator", "phases", "porting.md");
    expect(porting).toContain("DISJOINT WRITE TARGETS");
    expect(porting).not.toContain("capped at 4 concurrent");
  });

  // Layout parity with dead hovers reads as finished and is not — it is the
  // complaint that arrives after sign-off, so both instruments gate the page.
  it("page closure is gated on evidence: box tree AND interactive states", () => {
    const pages = read("skills", "migration-orchestrator", "phases", "pages.md");
    expect(pages).toContain("closes on **evidence**");
    expect(pages).toContain("--box-tree");
    expect(pages).toContain("parity states");
  });
});

describe("content is a phase", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

  // `code` — route built, build green, page renders empty — is the most common
  // real end state of a migration and it is not done. As a footnote inside the
  // page loop it was the point where an otherwise automated run handed a human
  // a list of pages and a login.
  it("the phase machine routes `content` to its own file", () => {
    const router = read("skills", "migration-orchestrator", "SKILL.md");
    expect(router).toContain("phases/content.md");
    expect(router).toMatch(/build-green → content/);
  });

  it("the content phase runs per page and never publishes to main", () => {
    const content = read("skills", "migration-orchestrator", "phases", "content.md");
    expect(content).toContain("Per page");
    expect(content).toContain("Never `main`");
  });

  // A placeholder that reads plausibly is worse than an empty field: the empty
  // field gets filled, the plausible one ships.
  it("the content phase forbids inventing content", () => {
    const content = read("skills", "migration-orchestrator", "phases", "content.md");
    expect(content).toContain("Do not invent content");
  });

  it("the page loop points at the phase instead of inlining it", () => {
    const pages = read("skills", "migration-orchestrator", "phases", "pages.md");
    expect(pages).toContain("phases/content.md");
    expect(pages).not.toContain("dispatch `cms-writer`, one entry per call");
  });
});

describe("transpile phase", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

  it("the phase machine routes `transpile` before the porting fork", () => {
    const router = read("skills", "migration-orchestrator", "SKILL.md");
    expect(router).toContain("phases/transpile.md");
    expect(router).toMatch(/→ transpile → \[migrate-script \| porting\]/);
  });

  // "No mechanical path" is a legitimate outcome for three of the four pairs,
  // and it is not the same as nobody having looked — the same failure mode the
  // source hunt fixed one level up.
  it("names a path for every source, including the ones with none", () => {
    const t = read("skills", "migration-orchestrator", "phases", "transpile.md");
    for (const source of ["deco-fresh", "vtex-io", "live-only", "faststore"]) {
      expect(t, source).toContain(source);
    }
    expect(t).toContain("by design");
  });

  // Running deco-migrate at a FastStore target emits a TanStack/blocks scaffold
  // and produces a repo that is neither stack.
  it("forbids running deco-migrate at a FastStore target", () => {
    const t = read("skills", "migration-orchestrator", "phases", "transpile.md");
    expect(t).toMatch(/do not run\s+`deco-migrate` at a FastStore target/i);
  });

  it("points at the boundary decision instead of restating it", () => {
    const t = read("skills", "migration-orchestrator", "phases", "transpile.md");
    expect(t).toContain("docs/deco-migrate-boundary.md");
    expect(existsSync(resolve(root, "docs", "deco-migrate-boundary.md"))).toBe(true);
  });
});

describe("framework-upgrade phase", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");
  const phase = read("skills", "migration-orchestrator", "phases", "framework-upgrade.md");

  it("is routed from the phase table and the phase machine, for both entry points", () => {
    const router = read("skills", "migration-orchestrator", "SKILL.md");
    expect(router).toContain("phases/framework-upgrade.md");
    expect(router).toMatch(/framework-upgrade \(once\)/);
    expect(router).toContain('"framework": null');
    expect(router).toMatch(/frameworkMajor. < 8/);
  });

  it("commits the script output unedited, pins the script and parks the missing token", () => {
    expect(phase).toMatch(/unedited, on its own/);
    expect(phase).toContain("scriptRef");
    expect(phase).toContain("--vtex-invoke");
    expect(phase).toContain("blocksMajor");
    expect(phase).toMatch(/\[ask:hard-stop\][^\n]*site token/);
  });

  it("runs the manual-step cards as a parallel wave under the triage-fix admission", () => {
    expect(phase).toContain("parallel wave");
    expect(phase).toContain("Admission before every parallel agent");
    expect(phase).toMatch(/two cards touching the same file never run together/);
    expect(phase).toMatch(/Rebase on the current/);
  });

  it("has a source playbook that is listed in the knowledge map, and v8 rules in the agents", () => {
    expect(existsSync(resolve(root, "skills", "source-deco-tanstack", "SKILL.md"))).toBe(true);
    expect(read("skills", "knowledge-map", "SKILL.md")).toContain("source-deco-tanstack");
    for (const a of ["porter", "fixer"]) {
      expect(read("agents", `${a}.md`), a).toContain("Deco v8 hard rules");
    }
    expect(read("agents", "reviewer.md")).toContain("Deco v8 rules are blockers");
  });
});

describe("the QA gate", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

  // A PR can pass lint, pass types, pass review, and render a visibly wrong
  // page — the `reviewer` reads a diff, and a diff does not have pixels in it.
  // Both gates have to exist, and they have to be described as different jobs,
  // or the next person collapses them back into one.
  it("is a distinct agent from the code reviewer", () => {
    const qa = read("agents", "qa.md");
    expect(qa).toMatch(/^---[\s\S]*?\nname:\s*qa\b/m);
    expect(qa).toContain("PARITY_RESULT: {");
    expect(qa).toContain("parity heatmap");
  });

  it("fails CLOSED — the reviewer's fail-open posture is wrong for pixels", () => {
    // `reviewer.md` approves when it cannot read the diff, deliberately. An
    // approval the QA did not measure is the one outcome this agent exists to
    // prevent, so the opposite rule has to be written down where it is read.
    const qa = read("agents", "qa.md");
    expect(qa).toMatch(/fail closed/i);
    expect(qa).toMatch(/inconclusive/i);
  });

  it("is not granted the file-editing tools — a QA that can fix stops rejecting", () => {
    // Narrow on purpose: this asserts the TOOL GRANT, not that the agent cannot
    // write a file. It has `Bash`, so of course it can. The claim being pinned
    // is that nobody quietly adds Write/Edit to the front matter and turns the
    // gate into a fixer.
    const front = read("agents", "qa.md").split("---")[1] ?? "";
    const tools = /tools:\s*\[([^\]]*)\]/.exec(front)?.[1];
    expect(tools, "qa.md declares a tools list").toBeTruthy();
    const granted = (tools as string).split(",").map((t) => t.trim());
    expect(granted).toContain("Read");
    expect(granted).not.toContain("Write");
    expect(granted).not.toContain("Edit");
  });

  it("is dispatched at both gates: per component, and before a merge", () => {
    expect(read("skills", "migration-orchestrator", "phases", "pages.md")).toContain(
      'subagent_type: "qa"',
    );
    expect(read("skills", "migration-orchestrator", "phases", "triage-fix.md")).toContain(
      'subagent_type: "qa"',
    );
  });

  it("an inconclusive verdict is stated as a block, never a pass", () => {
    const triage = read("skills", "migration-orchestrator", "phases", "triage-fix.md");
    expect(triage).toMatch(/`inconclusive` is NOT a pass/);
  });
});

describe("every dispatched agent exists", () => {
  // `check-refs` validates PATHS, not agent names, and the assertions above
  // name two files literally — a typo in a third is not caught by either. A
  // `subagent_type` that resolves to nothing does not error at runtime: the
  // orchestrator dispatches into the void and the phase quietly does nothing.
  const agentFiles = new Set(
    readdirSync(resolve(root, "agents"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, "")),
  );

  function dispatches(): { file: string; agent: string }[] {
    const out: { file: string; agent: string }[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (entry.name.endsWith(".md")) {
          const text = readFileSync(resolve(root, rel), "utf8");
          for (const m of text.matchAll(/subagent_type:\s*"([a-z-]+)"/g)) {
            out.push({ file: rel, agent: m[1] as string });
          }
        }
      }
    };
    walk("skills");
    walk("commands");
    return out;
  }

  const found = dispatches();

  it("finds the dispatches at all", () => {
    // The floor. An empty scan would make the assertion below vacuous, and a
    // vacuous green is indistinguishable from a real one.
    expect(agentFiles.size).toBeGreaterThan(10);
    expect(found.length).toBeGreaterThan(5);
  });

  it.each(found.map((d) => [d.file, d.agent]))("%s dispatches %s, which exists", (_file, agent) => {
    expect(agentFiles.has(agent as string)).toBe(true);
  });
});

describe("catalog is a phase with its own writer", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

  // A replatform's PLPs render empty until the products exist in the new store, and the first load
  // of a large catalog takes hours: the phase has to start next to porting, not after it.
  it("the phase machine routes `catalog` to its own file and runs it alongside porting", () => {
    const router = read("skills", "migration-orchestrator", "SKILL.md");
    expect(router).toContain("phases/catalog.md");
    expect(router).toContain("`catalog-migrator`");
    expect(read("skills", "migration-orchestrator", "phases", "catalog.md")).toContain(
      "alongside porting",
    );
  });

  // A wrong grouping or spec mapping on tens of thousands of products is undone record by record.
  it("the catalog writer stops at the dry run until the plan is approved", () => {
    const agent = read("agents", "catalog-migrator.md");
    expect(agent).toContain("approved: true");
    expect(agent).toContain("The first write of a run needs approval");
  });
});

describe("package manager comes from the lockfile, stated once", () => {
  const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");
  const rule = "skills/migration-orchestrator/package-manager.md";

  // A pristine scaffold once failed to install because an agent trusted README prose over the
  // committed lockfile. The rule lives in one file; the readers that act on it must point there.
  it("the rule file exists and ranks the lockfile above prose", () => {
    const text = read(rule);
    expect(text).toMatch(/bun\.lock[^\n]*→ bun/);
    expect(text).toContain("loses to any lockfile");
    expect(text).toContain("never\ndefault to npm");
  });

  it("the agents and playbooks that act on it reference it by path", () => {
    for (const file of [
      ["agents", "runner.md"],
      ["agents", "scout.md"],
      ["agents", "builder.md"],
      ["skills", "target-tanstack-deco", "SKILL.md"],
      ["skills", "migration-orchestrator", "phases", "repo-setup.md"],
      ["skills", "migration-orchestrator", "phases", "porting.md"],
    ]) {
      expect(read(...file), file.join("/")).toContain(rule);
    }
  });

  it("the state schema records the decision", () => {
    expect(read("skills", "migration-orchestrator", "SKILL.md")).toContain('"packageManager"');
  });
});

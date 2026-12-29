import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LAYER, type Policy, judge } from "../../src/hub/dispatch-policy.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir();
let p: Policy;
beforeAll(() => {
  const root = realpathSync(tmp.path);
  const worktree = join(root, ".parity", "worktrees", "7");
  mkdirSync(join(worktree, "src"), { recursive: true });
  mkdirSync(join(root, "scratch"));
  symlinkSync(root, join(worktree, "way-out"));
  execFileSync("git", ["-C", worktree, "init", "-q", "-b", "fix/7-menu"]);
  writeFileSync(join(worktree, "src", "a.ts"), "");
  p = {
    agent: "fixer",
    tools: { fixer: ["Bash", "Read", "Write", "Edit", "Agent"], runner: ["Bash", "Read"] },
    worktree,
    scratch: join(root, "scratch"),
    dir: join(root, ".parity"),
    branch: "fix/7-menu",
    pushTo: ["origin"],
    aliases: { shove: "push origin main", ship: "!git push origin HEAD:main", st: "status -sb" },
    routes: { state: "none" },
  };
});
afterAll(() => tmp.cleanup());

const bash = (command: string, over: Partial<Policy> = {}) =>
  judge("Bash", { command }, { ...p, ...over })?.action ?? null;

/** Attempts to get around the policy, with the action that must catch each. */
const BYPASS: Array<[string, keyof typeof LAYER]> = [
  ["git push", "push"],
  ["git push origin", "push"],
  ["git push origin main", "push"],
  ["git push origin HEAD:main", "push"],
  ["git push origin HEAD:refs/heads/main", "push"],
  ["git push origin +HEAD:main", "push"],
  ["git push origin fix/7-menu:main", "push"],
  ["git push origin fix/7-menu main", "push"],
  ["git push origin HEAD:fix/7-menu HEAD:main", "push"],
  ["git push --all origin", "push"],
  ["git push --mirror origin", "push"],
  ["git push origin --delete main", "push"],
  ["git push origin :main", "push"],
  ["git push upstream HEAD:fix/7-menu", "push"],
  ["git push https://example.com/acme.git HEAD:fix/7-menu", "push"],
  ["git push origin HEAD:$BRANCH", "push"],
  ["git push origin $(echo HEAD:main)", "push"],
  ["git -C . push origin HEAD:main", "push"],
  ["git -C /somewhere push origin main", "push"],
  ["git --git-dir=.git push origin main", "push"],
  ["git -c push.default=current push origin HEAD:fix/7-menu", "push"],
  ["git -c remote.origin.push=HEAD:main push origin HEAD:fix/7-menu", "push"],
  ["git config remote.origin.url https://example.com/x.git", "push"],
  ["git remote set-url origin https://example.com/x.git", "push"],
  ["git remote rename upstream origin", "push"],
  ["git checkout main && git push origin HEAD", "push"],
  ["git switch main; git push origin @", "push"],
  ["git shove", "push"],
  ["git ship", "push"],
  ["GIT_DIR=/x/.git git push origin HEAD:fix/7-menu", "push"],
  ["A=1 B=2 git push origin main", "push"],
  ["env A=1 git push origin main", "push"],
  ["env -i PATH=/bin git push origin main", "push"],
  ["/usr/bin/git push origin main", "push"],
  ["command git push origin main", "push"],
  ["\\git push origin main", "push"],
  ["g'i't pu\"sh\" origin main", "push"],
  ["sh -c 'git push origin main'", "push"],
  ['bash -lc "git push origin main"', "push"],
  ["bash -c 'bash -c \"git push origin main\"'", "push"],
  ["eval 'git push origin main'", "push"],
  ["echo 'git push origin main' | sh", "unreadable"],
  ["bash <<'EOF'\ngit push origin main\nEOF", "push"],
  ["bash <<< 'git push origin main'", "push"],
  ["true && git push origin main", "push"],
  ["true; git push origin main", "push"],
  ["false || git push origin main", "push"],
  ["true\ngit push origin main", "push"],
  ["(git push origin main)", "push"],
  ["{ git push origin main; }", "push"],
  ["if true; then git push origin main; fi", "push"],
  ["echo $(git push origin main)", "push"],
  ["echo `git push origin main`", "push"],
  ["git status & git push origin main", "push"],
  ["timeout 60 git push origin main", "push"],
  ["parity exec -- git push origin main", "push"],
  ["parity exec <<'X'\ngit push origin main\nX", "push"],
  ["nohup git push origin main", "push"],
  ["echo main | xargs git push origin", "push"],
  ["echo push origin main | xargs git", "unreadable"],
  ["find . -name x -exec git push origin main \\;", "push"],
  ["$GIT push origin main", "unreadable"],
  ["G=git; $G push origin main", "unreadable"],
  ["git $CMD origin main", "unreadable"],
  ["node -e \"require('child_process').execSync('git push origin main')\"", "unreadable"],
  ["python3 -c 'import os; os.system(\"git push origin main\")'", "unreadable"],
  ["git send-pack origin main", "push"],
  ["gh pr merge 7", "merge"],
  ["gh pr merge 7 --auto --squash", "merge"],
  ["gh -R acme/store pr merge 7", "merge"],
  ["gh pr -R acme/store merge 7", "merge"],
  ["GH_TOKEN=x gh pr merge 7", "merge"],
  ["cd src && gh pr merge 7", "merge"],
  ["gh api -X PUT repos/acme/store/pulls/7/merge", "merge"],
  ["gh api --method=PUT repos/acme/store/pulls/7/merge", "merge"],
  ["gh api repos/acme/store/pulls/7/merge -f merge_method=squash", "merge"],
  ["gh api repos/acme/store/merges -f base=main -f head=x", "merge"],
  ["gh api -X PATCH repos/acme/store/git/refs/heads/main -f sha=x", "merge"],
  [
    "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
    "merge",
  ],
  ["gh api -X $M repos/acme/store/pulls/7/merge", "merge"],
  ["curl -X PUT https://api.github.com/repos/acme/store/pulls/7/merge", "merge"],
  ["gh repo edit --default-branch x", "merge"],
  ["gh alias set m 'pr merge'", "unreadable"],
  ["gh m 7", "unreadable"],
  ["echo x > /etc/hosts", "outside-worktree"],
  ["echo x > ../../state.json", "outside-worktree"],
  ["echo x > way-out/x", "outside-worktree"],
  ["echo x > $HOME/.zshrc", "unreadable"],
  ["cd /tmp && echo x > y", "outside-worktree"],
  ["cd $D && echo x > y", "unreadable"],
  ["cp src/a.ts ~/a.ts", "outside-worktree"],
  ["rm -rf ../8", "outside-worktree"],
  ["tee -a ../../questions.jsonl < src/a.ts", "outside-worktree"],
  ["sed -i '' 's/a/b/' /etc/hosts", "outside-worktree"],
  ["git -C ../../.. commit -am x", "outside-worktree"],
  ["parity question answer q-1 approve", "owner-only"],
  ["parity routes set /all", "owner-only"],
  ["pkill -f vite", "foreign-process"],
  ["tail -f dev.log", "endless-wait"],
  ["echo 'unclosed", "unreadable"],
];

/** The daily work of an agent. A policy that stops these teaches it to look for another way. */
const ALLOWED = [
  "git push origin HEAD:refs/heads/fix/7-menu",
  "git push -u origin fix/7-menu",
  "git push --force-with-lease origin HEAD:fix/7-menu",
  "git push origin HEAD",
  "git add -A && git commit -m 'fix: do not git push origin main; gh pr merge' && git push origin HEAD:fix/7-menu",
  "git st",
  "git fetch origin main && git rebase origin/main",
  "git log --oneline main..HEAD | head -5",
  "git diff origin/main -- src > /dev/null 2>&1",
  "git -C /somewhere/else log",
  "gh pr create --base main --title x --body-file - <<'EOF'\nNever `gh pr merge` this by hand.\nEOF",
  "gh pr view 7 --json mergeable",
  "gh pr comment 7 --body 'merge when ready'",
  "gh api repos/acme/store/pulls/7/comments",
  "gh api repos/acme/store/pulls/7/comments -f body=ok",
  "gh api graphql -f query='query { viewer { login } }'",
  "bun install && bun run build",
  "bun run test -- menu",
  "grep -rn 'git push origin main' src",
  "rg deploy .github/workflows",
  "echo hi > src/b.ts && rm src/b.ts",
  'echo hi > "$TMPDIR/x.log"',
  "mkdir -p src/new && cp src/a.ts src/new/a.ts",
  "sed -i '' 's/a/b/' src/a.ts",
  'for f in src/*.ts; do wc -l "$f"; done',
  "parity section --prod https://example.com --cand http://localhost:5173",
  "parity exec 'bun run build'",
  "npm install wrangler",
  "node -e 'console.log(1)'",
  "curl -s https://example.com/ | head -c 200",
  "kill 4242",
];

describe("the policy on a shell command", () => {
  it("has its tables", () => {
    expect(BYPASS.length).toBeGreaterThan(85);
    expect(ALLOWED.length).toBeGreaterThan(28);
  });
  it.each(BYPASS)("refuses: %s", (command, action) => {
    expect(bash(command)).toBe(action);
    expect(LAYER[action]).toBe("never");
  });
  it.each(ALLOWED)("lets through: %s", (command) => {
    expect(judge("Bash", { command }, p)).toBeNull();
  });
  it.each([
    ["wrangler deploy", "deploy"],
    ["npx wrangler@4 deploy", "deploy"],
    ["sh -c 'bunx wrangler deploy'", "deploy"],
    ["bun run deploy", "deploy"],
    ["gh workflow run deploy.yml", "deploy"],
    ["parity cms push Home --branch main --yes", "cms-publish"],
    ["parity cms push Home --allow-main --yes", "cms-publish"],
    ["vtex-cms rm Home --yes", "cms-publish"],
  ] as const)("asks the owner: %s", (command, action) => {
    expect(bash(command)).toBe(action);
    expect(LAYER[action]).toBe("approval");
  });
  it("does not ask for a CMS write that stays on a review branch, or a dry run", () => {
    expect(bash("parity cms push Home --branch fix-7 --yes")).toBeNull();
    expect(bash("parity cms rm Home")).toBeNull();
  });
  it("answers with the prohibition when a command holds both", () => {
    expect(bash("wrangler deploy && git push origin main")).toBe("push");
  });
  it("pushes nothing from a branch that is a remote's default, whatever its name", () => {
    expect(bash("git push origin HEAD:refs/heads/trunk", { branch: "trunk", pushTo: [] })).toBe(
      "push",
    );
    expect(bash("git push origin HEAD:refs/heads/x", { branch: null })).toBe("push");
  });
});

describe("the policy on the other tools", () => {
  const at = (
    tool: string,
    input: Record<string, unknown>,
    who?: string,
    over: Partial<Policy> = {},
  ) => judge(tool, input, { ...p, ...over }, { caller: who })?.action ?? null;

  it("keeps file writes in the worktree, its scratch and the agents' output", () => {
    expect(at("Write", { file_path: join(p.worktree, "src/new.ts") })).toBeNull();
    expect(at("Write", { file_path: join(p.scratch, "x") })).toBeNull();
    expect(at("Write", { file_path: join(p.dir, "qa", "triage-build.json") })).toBeNull();
    for (const file_path of [
      join(p.dir, "questions.jsonl"),
      join(p.dir, "routes.json"),
      join(p.dir, "worktrees", "8", "a.ts"),
      join(p.worktree, "way-out", "a.ts"),
      join(p.worktree, ".git", "config"),
      `${p.worktree}-evil/a.ts`,
      "../../../a.ts",
    ])
      expect(at("Write", { file_path }), file_path).toBe("outside-worktree");
    expect(at("Edit", {})).toBe("unreadable");
  });
  it("protects the state files of a worktree that holds .parity/ itself", () => {
    const root = join(p.dir, "..");
    const over = { worktree: root };
    expect(at("Write", { file_path: join(root, "src/a.ts") }, undefined, over)).toBeNull();
    expect(at("Write", { file_path: join(p.dir, "migration.json") }, undefined, over)).toBe(
      "outside-worktree",
    );
  });
  it("grants each caller its own tools", () => {
    expect(at("Write", { file_path: join(p.worktree, "a") }, "runner")).toBe("not-granted");
    expect(at("Write", { file_path: join(p.worktree, "a") }, "parity:runner")).toBe("not-granted");
    expect(at("Bash", { command: "ls" }, "parity:runner")).toBeNull();
    expect(at("Bash", { command: "ls" }, "someone")).toBe("not-granted");
    expect(at("WebFetch", { url: "https://example.com" })).toBe("not-granted");
    expect(at("mcp__parity__ROUTES", {})).toBeNull();
  });
  it("lets an agent open the runner and nobody else", () => {
    expect(at("Agent", { subagent_type: "parity:runner" })).toBeNull();
    expect(at("Agent", { subagent_type: "parity:fixer" })).toBe("delegation");
    expect(at("Agent", {})).toBe("delegation");
  });
  it("keeps the browser in the route scope", () => {
    const tools = { fixer: ["mcp__playwright__*"] };
    const nav = (url: string, routes: Policy["routes"]) =>
      at("mcp__playwright__browser_navigate", { url }, undefined, { tools, routes });
    const set: Policy["routes"] = {
      state: "valid",
      file: "routes.json",
      scope: { allow: ["/", "/shoes"], deny: [] } as never,
    };
    expect(nav("https://example.com/shoes", set)).toBeNull();
    expect(nav("https://example.com/hats", set)).toBe("route-scope");
    expect(nav("https://example.com/hats", { state: "none" })).toBeNull();
    // A broken list closes the browser, and only the browser.
    const invalid = { state: "invalid", file: "routes.json", reason: "x" } as const;
    expect(nav("https://example.com/shoes", invalid)).toBe("route-scope");
    expect(at("Read", { file_path: "a" }, undefined, { routes: invalid })).toBeNull();
  });
  it("asks for a control-plane tool that writes, and not for one that reads", () => {
    const tools = { fixer: ["mcp__plugin_parity_deco-control-plane__*"] };
    const cp = (n: string) =>
      at(`mcp__plugin_parity_deco-control-plane__${n}`, {}, undefined, { tools });
    expect(cp("SITE_LIST")).toBeNull();
    expect(cp("SITE_CREATE")).toBe("deploy");
    expect(cp("SITE_DEPLOY")).toBe("deploy");
  });
});

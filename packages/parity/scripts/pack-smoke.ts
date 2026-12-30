#!/usr/bin/env bun
/**
 * pack-smoke.ts — packs @decocms/parity, installs the tarball in an empty directory outside the
 * repository, and loads from there what a dispatch reads: every agent, the dispatch skill, the
 * playbooks and knowledge the prompts name, and the dispatch policy (#907). Fails when the package
 * loses any of them. Prints the tarball's size, which this check is also the place to watch.
 *
 * Needs both packages built first (`bun run --filter=./packages/catalog build`, then the same for
 * parity). Packs with `bun pm pack` because it pins `workspace:*` to a version, as publish.yml does
 * before `npm publish`; a tarball that keeps `workspace:*` cannot be installed at all. Catalog is packed
 * and installed from this checkout too, so the check does not depend on what npm has.
 *
 * Usage: bun run scripts/pack-smoke.ts [--keep]
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const pkg = resolve(import.meta.dirname, "..");
const repo = resolve(pkg, "../..");
const keep = process.argv.includes("--keep");

function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${args.join(" ")} (in ${cwd}) exited ${r.status}:\n${r.stderr}${r.stdout}`,
    );
  return r.stdout;
}

const fail = (msg: string): never => {
  console.error(`pack-smoke: ${msg}`);
  process.exit(1);
};

for (const f of ["dist/cli.js", "dist/agent-kit/agents/runner.md", "../catalog/dist/cli.js"])
  if (!existsSync(join(pkg, f))) fail(`${f} is missing: build catalog and parity first`);

// ---- what the package must carry, read from the repository -------------------------------------

const agents = readdirSync(join(repo, "agents"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => f.slice(0, -3));
const playbooks = readdirSync(join(repo, "skills"))
  .filter((d) => /^(source|target)-/.test(d))
  .map((d) => `skills/${d}/SKILL.md`);
const knowledge = (function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [relative(repo, join(dir, e.name))],
  );
})(join(repo, "skills/knowledge"));
// Every path a prompt names, plugin-relative or under ${CLAUDE_PLUGIN_ROOT}, that resolves in the
// repository: in the package it has to resolve too, or the agent reads nothing where it was told to.
const named = [
  ...new Set(
    agents.flatMap((a) =>
      [
        ...readFileSync(join(repo, "agents", `${a}.md`), "utf8").matchAll(
          /\b((?:skills|agents)\/[\w./-]+)/g,
        ),
      ].map((m) => (m[1] ?? "").replace(/[.]+$/, "")),
    ),
  ),
].filter((p) => existsSync(join(repo, p)));

// The floors: a scan that found little looked in the wrong place, and is not a pass.
if (agents.length < 15) fail(`found ${agents.length} agents in ${repo}/agents`);
if (playbooks.length < 5) fail(`found ${playbooks.length} source-/target- playbooks`);
if (knowledge.length < 20) fail(`found ${knowledge.length} files in skills/knowledge`);
if (named.length < 10) fail(`found ${named.length} paths named by the agent prompts`);

// Written into the empty directory and run there with node.
const PROBE = `
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { dispatchParts } from "@decocms/parity/dist/cli.js";

const want = JSON.parse(process.env.SMOKE);
const problems = [];
const check = (ok, what) => { if (!ok) problems.push(what); };
const { agentKitRoot, loadAgent, judge, skillPart } = await dispatchParts();

const kit = agentKitRoot();
const here = realpathSync(process.cwd());
check(realpathSync(kit).startsWith(join(here, "node_modules")), "the kit is not the installed one: " + kit);

// Every agent, and the runner each writer opens.
const defs = {};
for (const a of want.agents) {
  try { defs[a] = loadAgent(a); } catch (e) { problems.push("agent " + a + ": " + e.message); }
}
// The playbooks, the knowledge, and every path a prompt names.
for (const p of [...want.playbooks, ...want.knowledge, ...want.named])
  check(existsSync(join(kit, p)), "missing in the package: " + p);

// The package's own skill, as a dispatch fills it: it has to name the kit.
const rules = skillPart("dispatch", "house-rules", { root: here, onBranch: "", push: "This task pushes nothing.", kit });
check(rules.includes(kit + "/skills/knowledge-map/SKILL.md"), "the house rules do not name the kit");

// The policy, through the modules it takes from agent-runtime/.
const policy = {
  agent: "fixer",
  tools: { fixer: defs.fixer?.tools ?? [], runner: defs.runner?.tools ?? [] },
  worktree: here, scratch: join(here, "tmp"), dir: join(here, ".parity"),
  branch: "fix/1-acme", pushTo: ["origin"], aliases: {}, routes: { state: "none" },
};
const verdicts = [
  ["Agent", { subagent_type: "parity:runner" }, null],
  ["Agent", { subagent_type: "porter" }, "delegation"],
  ["Write", { file_path: "/etc/acme" }, "outside-worktree"],
  ["Bash", { command: "pkill node" }, "foreign-process"],
  ["Bash", { command: "tail -f server.log" }, "endless-wait"],
];
for (const [tool, input, action] of verdicts) {
  const v = judge(tool, input, policy);
  check((v?.action ?? null) === action, tool + " " + JSON.stringify(input) + ": " + (v?.action ?? "allowed") + ", expected " + (action ?? "allowed"));
}

if (problems.length) {
  for (const p of problems) console.error("  ✖ " + p);
  process.exit(1);
}
console.log("pack-smoke: ok — from " + kit + ": " + Object.keys(defs).length + " agents, " +
  want.playbooks.length + " playbooks, " + want.knowledge.length + " knowledge files, " +
  want.named.length + " paths the prompts name, the dispatch skill, " + verdicts.length + " policy verdicts");
`;

// ---- pack and install, away from the repository -------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), "parity-pack-smoke-"));
try {
  const tgz = join(tmp, "tgz");
  const tarball = (dir: string) =>
    resolve(
      tgz,
      run("bun", ["pm", "pack", "--destination", tgz, "--ignore-scripts", "--quiet"], dir)
        .trim()
        .split("\n")
        .pop() ?? "",
    );
  const catalog = tarball(join(pkg, "../catalog"));
  const parity = tarball(pkg);
  const files = run("tar", ["-tvzf", parity], tmp).trim().split("\n");
  // The size is the number before the date: GNU and BSD tar put it in different columns.
  const size = (l: string) => Number(l.match(/\s(\d+)\s+(?:[A-Z][a-z]{2}\s|\d{4}-)/)?.[1] ?? 0);
  const unpacked = files.reduce((n, l) => n + size(l), 0);
  const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
  console.log(
    `pack-smoke: ${parity.split("/").pop()} is ${mb(statSync(parity).size)} packed, ${mb(unpacked)} unpacked, ${files.length} files`,
  );

  const app = join(tmp, "app");
  mkdirSync(app);
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "smoke", private: true, type: "module" }),
  );
  run(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      "--cache",
      join(tmp, "npm-cache"),
      catalog,
      parity,
    ],
    app,
    {
      PARITY_SKIP_PLAYWRIGHT_INSTALL: "1",
    },
  );

  // The probe is plain node in the empty directory: nothing in it can reach this checkout.
  writeFileSync(join(app, "probe.mjs"), PROBE);
  const out = run("node", ["probe.mjs"], app, {
    SMOKE: JSON.stringify({ agents, playbooks, knowledge, named }),
  });
  process.stdout.write(out);
  run("node", ["node_modules/@decocms/parity/dist/cli.js", "--version"], app);
} catch (e) {
  console.error(`pack-smoke: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  if (keep) console.log(`pack-smoke: kept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}

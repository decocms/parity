#!/usr/bin/env bun
/**
 * pack-smoke.ts — packs @decocms/parity, installs the tarball in an empty directory outside the
 * repository, and loads from there what a dispatch reads: every agent, the dispatch skill, the
 * playbooks and knowledge the prompts name, and the dispatch policy (#907). Fails when the package
 * loses any of them. Prints the tarball's size, which this check is also the place to watch.
 *
 * Then it runs what V1 runs, from there and with nothing of this checkout: `parity hub` on a loopback port, whose
 * page and the script that page loads it reads, and one agent dispatch (`parity worker-task`, the entry the hub's
 * container worker runs) that has to reach a fake of the model API on loopback and end `done`. No real key and no
 * real model call: the agent's credential is the fake's address and a made-up token, and the agent's HOME is empty.
 *
 * Needs both packages built first (`bun run --filter=./packages/catalog build`, then the same for
 * parity). Packs with `bun pm pack` because it pins `workspace:*` to a version, as publish.yml does
 * before `npm publish`; a tarball that keeps `workspace:*` cannot be installed at all. Catalog is packed
 * and installed from this checkout too, so the check does not depend on what npm has.
 *
 * Usage: bun run scripts/pack-smoke.ts [--keep] [--drop <path in the installed package>]
 * `--drop dist/cockpit` removes that path after the install: how to see that the check fails when a file is missing.
 */
import { spawn, spawnSync } from "node:child_process";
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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const pkg = resolve(import.meta.dirname, "..");
const repo = resolve(pkg, "../..");
const keep = process.argv.includes("--keep");
const drop = process.argv.includes("--drop")
  ? process.argv[process.argv.indexOf("--drop") + 1]
  : undefined;
if (process.argv.includes("--drop") && !drop) throw new Error("--drop needs a path");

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

  if (drop) {
    const gone = join(app, "node_modules/@decocms/parity", drop);
    if (!existsSync(gone))
      throw new Error(`--drop ${drop}: the installed package has no such path`);
    rmSync(gone, { recursive: true });
    console.log(`pack-smoke: dropped ${drop} from the installed package`);
  }
  // The probe is plain node in the empty directory: nothing in it can reach this checkout.
  writeFileSync(join(app, "probe.mjs"), PROBE);
  const out = run("node", ["probe.mjs"], app, {
    SMOKE: JSON.stringify({ agents, playbooks, knowledge, named }),
  });
  process.stdout.write(out);
  run("node", ["node_modules/@decocms/parity/dist/cli.js", "--version"], app);
  await hubAndDispatch(app, tmp);
} catch (e) {
  console.error(`pack-smoke: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  if (keep) console.log(`pack-smoke: kept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}

// ---- the hub, and one dispatch -------------------------------------------------------------------

/** A child process and its output; resolves when it exits, or kills it at `ms`. */
function spawned(
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; stdin?: Buffer; ms: number },
) {
  const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => {
    out += c;
  });
  child.stderr.on("data", (c) => {
    err += c;
  });
  child.stdin.end(o.stdin);
  const timer = setTimeout(() => child.kill("SIGKILL"), o.ms);
  const exited = new Promise<{ code: number | null; out: string; err: string }>((done) =>
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, out, err });
    }),
  );
  return { child, exited, output: () => `${err}${out}`.slice(-2000) };
}

// Declared, not a const: the script's body above runs before a const down here would exist.
function listening(s: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((done) =>
    s.listen(0, "127.0.0.1", () => done((s.address() as AddressInfo).port)),
  );
}

async function hubAndDispatch(app: string, tmp: string): Promise<void> {
  const cli = join(app, "node_modules/@decocms/parity/dist/cli.js");
  const home = join(tmp, "home");
  mkdirSync(home);
  // Nothing of this machine's: no hub token, no model key, no ~/.claude. PATH only, for node and git.
  const env = { PATH: process.env.PATH ?? "", HOME: home };

  // The hub, on a free loopback port, over an empty migration.
  const parityDir = join(app, ".parity");
  mkdirSync(parityDir);
  writeFileSync(join(parityDir, "migration.json"), "{}");
  const free = createServer();
  const port = await listening(free);
  await new Promise((done) => free.close(done));
  const hub = spawned("node", [cli, "hub", "--dir", parityDir, "--port", String(port)], {
    ...{ cwd: app, env, ms: 120_000 },
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let page: string | undefined;
    for (let i = 0; i < 100 && page === undefined && hub.child.exitCode === null; i++) {
      page = await fetch(`${base}/`).then(
        (r) => (r.ok ? r.text() : undefined),
        () => undefined,
      );
      if (page === undefined) await new Promise((f) => setTimeout(f, 300));
    }
    if (page === undefined) throw new Error(`the hub never served its page:\n${hub.output()}`);
    // The cockpit, not the fallback page a hub without `dist/cockpit` serves, and the script it loads.
    const script = page.match(/<script[^>]+src="\.?\/?([^"]+\.js)"/)?.[1];
    if (!page.includes('id="root"') || !script)
      throw new Error(`the hub's page is not the cockpit:\n${page.slice(0, 400)}`);
    const js = await fetch(`${base}/${script}`);
    if (!js.ok || !(await js.text()).length)
      throw new Error(`the hub's page loads ${script}, which answers ${js.status}`);
    console.log(`pack-smoke: ok — the installed hub served its page and ${script} on ${base}`);
  } finally {
    hub.child.kill("SIGTERM");
    await hub.exited;
  }

  // The model API: a fake on loopback that answers one streamed turn and keeps what it was sent.
  const token = "smoke-not-a-key";
  const seen: Array<{ path?: string; auth?: string; model?: string }> = [];
  const api = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const b = (() => {
        try {
          return JSON.parse(body);
        } catch {
          return {};
        }
      })();
      seen.push({ path: req.url, auth: req.headers.authorization, model: b.model });
      const usage = {
        input_tokens: 10,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      };
      const msg = {
        id: "msg_smoke",
        type: "message",
        role: "assistant",
        model: b.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      };
      if (!b.stream)
        return void res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ...msg,
            content: [{ type: "text", text: "done" }],
            stop_reason: "end_turn",
          }),
        );
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: msg });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      });
      ev("message_stop", {});
      res.end();
    });
  });
  const apiPort = await listening(api);
  try {
    // The target: a bare repository with one commit, which the task clones and only reads.
    const remote = join(tmp, "remote.git");
    const seed = join(tmp, "seed");
    run("git", ["init", "-q", "--bare", "-b", "main", remote], tmp);
    run("git", ["init", "-q", "-b", "main", seed], tmp);
    writeFileSync(join(seed, "README.md"), "acme\n");
    run("git", ["add", "-A"], seed);
    run(
      "git",
      ["-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "commit", "-qm", "first"],
      seed,
    );
    run("git", ["push", "-q", remote, "main"], seed);
    const version = JSON.parse(
      readFileSync(join(app, "node_modules/@decocms/parity/package.json"), "utf8"),
    ).version;
    const task = {
      ...{ v: 1, version, base: "main", files: {}, remote, ttlMs: 150_000 },
      author: { name: "smoke", email: "smoke@example.com" },
      task: {
        ...{ id: "d-smoke", isolation: "gate", branch: null, write: false },
        job: { agent: "reviewer", prompt: "Say done.", maxTurns: 1, maxBudgetUsd: 0.01 },
      },
      // What the hub hands a container in place of a key (container-worker.ts), pointed at the fake. Claude Code's
      // other traffic is off, so nothing leaves this machine.
      claude: {
        ...{ ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`, ANTHROPIC_AUTH_TOKEN: token },
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    };
    const root = join(tmp, "worker");
    mkdirSync(root);
    const w = spawned("node", [cli, "worker-task"], {
      ...{ cwd: app, env: { ...env, PARITY_WORKER_ROOT: root }, ms: 180_000 },
      stdin: Buffer.from(`${JSON.stringify(task)}\n`),
    });
    const { out } = await w.exited;
    const line = out
      .split("\n")
      .filter((l) => l.startsWith("parity-worker ") && l.includes('"result"'))
      .at(-1);
    const result = line ? JSON.parse(line.slice("parity-worker ".length)).result : undefined;
    const reached = seen.filter(
      (s) => s.path?.startsWith("/v1/messages") && s.auth === `Bearer ${token}`,
    );
    if (result?.status !== "done" || !reached.length)
      throw new Error(
        `the dispatch did not reach the fake model API and end done: ${JSON.stringify(result ?? null)}, ${reached.length} call(s) of ${seen.length}\n${w.output()}`,
      );
    console.log(
      `pack-smoke: ok — one dispatch (reviewer) ran from the installed package and ended done, after ${reached.length} call(s) to the fake model API (${[...new Set(reached.map((s) => s.model))].join(", ")})`,
    );
  } finally {
    await new Promise((done) => api.close(done));
  }
}

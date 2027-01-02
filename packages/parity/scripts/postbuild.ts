import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const target = "dist/cli.js";
const shebang = "#!/usr/bin/env node\n";

const current = readFileSync(target, "utf8");
if (!current.startsWith("#!")) {
  writeFileSync(target, shebang + current);
}
chmodSync(target, 0o755);

// The cockpit app `parity hub` serves. `files: ["dist"]` is what puts it in the tarball; an
// absent build must fail the package build, not ship a hub that quietly falls back to /lite.
const cockpit = "../cockpit/dist";
if (!existsSync(`${cockpit}/index.html`)) {
  console.error(`postbuild: ${cockpit}/index.html is missing — build packages/cockpit first`);
  process.exit(1);
}
rmSync("dist/cockpit", { recursive: true, force: true });
cpSync(cockpit, "dist/cockpit", { recursive: true });

// The agent prompts and the knowledge they name (#907). They stay at the repository root while the
// plugin reads them from there, so the package gets a copy at build time, laid out like that root:
// the prompts' plugin-relative paths resolve under it (src/agent-kit.ts). The orchestrator skill is the
// plugin's own; the one file of it an agent prompt names is the package-manager rule.
const kit = "dist/agent-kit";
rmSync(kit, { recursive: true, force: true });
cpSync("../../agents", `${kit}/agents`, { recursive: true });
cpSync("../../skills", `${kit}/skills`, {
  recursive: true,
  filter: (f) =>
    !/[\\/]migration-orchestrator[\\/]./.test(f) || /[\\/]package-manager\.md$/.test(f),
});
if (!existsSync(`${kit}/agents/runner.md`) || !existsSync(`${kit}/skills/knowledge-map/SKILL.md`)) {
  console.error(
    `postbuild: ${kit} is incomplete — agents/ and skills/ must be at the repository root`,
  );
  process.exit(1);
}

// The commit this build is of, so `parity eval run` can tell a build of its pinned plugin commit from
// one left by another checkout (dist/ is not tracked). A tree with changes, untracked files included,
// is not that commit: "-dirty" never equals a pin. Outside a git checkout there is nothing to stamp.
rmSync("dist/build-commit", { force: true });
try {
  const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim();
  const dirty = git("status", "--porcelain") ? "-dirty" : "";
  writeFileSync("dist/build-commit", `${git("rev-parse", "HEAD")}${dirty}\n`);
} catch {}

console.log(
  `postbuild: shebang + chmod +x on ${target}; cockpit app → dist/cockpit; agents + skills → ${kit}`,
);

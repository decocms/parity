import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the agent prompts (`agents/*.md`) and the knowledge they name (`skills/…`) are: a root under
 * which the plugin-relative paths those prompts were written with resolve (#907).
 *
 * In this repository that is the repository root itself, where the plugin also reads them: one copy,
 * and an edit is live without a build. An installed package has no repository around it, so the build
 * copies them into `dist/agent-kit/` (scripts/postbuild.ts). The repository wins when both exist, so
 * a stale `dist/` from an earlier build never shadows the prompt being edited.
 *
 * This file sits directly under `src/`, and the bundle is `dist/cli.js`: both are one level below the
 * package root, so the same relative paths hold from either.
 */
export function agentKitRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = resolve(here, "../../..");
  // `../../..` of an installed `node_modules/@decocms/parity/dist` is `node_modules`: the package's own
  // path in the monorepo is what tells the repository apart from whatever directory that lands on.
  if (existsSync(join(repo, "agents")) && existsSync(join(repo, "packages/parity/package.json")))
    return repo;
  const bundled = join(here, "agent-kit");
  if (existsSync(join(bundled, "agents"))) return bundled;
  throw new Error(
    `agent prompts not found: looked in ${repo}/agents and ${bundled}/agents — reinstall @decocms/parity`,
  );
}

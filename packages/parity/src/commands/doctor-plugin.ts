import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";

export interface DoctorFinding {
  level: "warn";
  message: string;
}

const DATED_MODEL = /^\s*model:\s*(claude-[\w.-]*\d{8}\S*)\s*$/m;

/**
 * Stale installed copies of the plugin. Claude Code keeps every version it ever installed under
 * `plugins/cache/<marketplace>/<plugin>/<version>`, and a session that still resolves one of them
 * runs its agents, not this repo's. That is how `runner` kept answering as a Haiku 4.5 after the
 * repo moved to the `haiku` alias: the old copy pinned a dated model id and nobody saw it.
 * `installed_plugins.json` names the copy that is loaded; every other version directory is stale.
 */
export function checkPluginInstall(home: string = homedir()): DoctorFinding[] {
  const plugins = join(home, ".claude", "plugins");
  const cache = join(plugins, "cache", "parity", "parity");
  if (!existsSync(cache)) return [];

  // user and project scope can each name a copy: every one of them is "loaded", not just the first.
  const loaded = new Set<string>();
  try {
    const installed = JSON.parse(readFileSync(join(plugins, "installed_plugins.json"), "utf8")) as {
      plugins?: Record<string, { version?: string }[]>;
    };
    for (const e of installed.plugins?.["parity@parity"] ?? [])
      if (e.version) loaded.add(e.version);
  } catch {
    /* no registry: every cached version is then "unknown", still worth listing below */
  }

  const out: DoctorFinding[] = [];
  const versions = readdirSync(cache, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const stale = loaded.size ? versions.filter((v) => !loaded.has(v)) : versions;
  if (stale.length) {
    out.push({
      level: "warn",
      message: `old plugin copies in ${cache}: ${stale.join(", ")}${loaded.size ? ` (loaded: ${[...loaded].join(", ")})` : " (installed_plugins.json names none)"}. A session can resolve one of them and run its agents, not the current ones. Run \`/plugin update parity\`, then delete the old directories.`,
    });
  }
  // Every agent, not just runner: any of them can pin a dated id.
  for (const v of versions) {
    const agents = join(cache, v, "agents");
    if (!existsSync(agents)) continue;
    for (const f of readdirSync(agents).filter((n) => n.endsWith(".md"))) {
      const m = DATED_MODEL.exec(readFileSync(join(agents, f), "utf8"));
      if (m)
        out.push({
          level: "warn",
          message: `${join(agents, f)} pins ${m[1]}; the repo uses model aliases (\`haiku\`, \`sonnet\`), so this copy runs an older model than the plugin intends.`,
        });
    }
  }
  return out;
}

/** Exit 0 clean · 1 warnings. */
export function pluginDoctorCommand(opts: { home?: string; json?: boolean } = {}): number {
  const findings = checkPluginInstall(opts.home);
  if (opts.json) console.log(JSON.stringify({ findings }));
  else if (!findings.length) console.log(chalk.green("  ✓ plugin install: no stale copies"));
  else for (const f of findings) console.log(chalk.yellow(`  ⚠ ${f.message}`));
  return findings.length ? 1 : 0;
}

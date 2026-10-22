/**
 * The command tree, built onto whatever `Command` the caller hands in. The `catalog` bin mounts it at
 * the root; parity mounts the same tree under `parity catalog`, so the two can never drift apart.
 */
import { join } from "node:path";
import chalk from "chalk";
import { Argument, Command } from "commander";
import { runDir } from "./engine/io.ts";
import { extract, load, plan, readCatalog, rollback, transform, verify } from "./engine/pipeline.ts";
import type { Ctx, OptionSpec } from "./modules.ts";
import { sinks, sources, targets } from "./registry.ts";

export const DESCRIPTION =
  "Move a product catalog between commerce platforms. Sources and targets are independent modules joined only by a canonical model; pick the pair with --from <source> --to <target>. Phases extract → transform → plan → load → verify (`import` runs all five), each reading the previous one's files under .parity/catalog/<run>/. Idempotent: a second plan over an unchanged catalog is all `skip`. Writes (load, rollback) are dry runs unless --yes. `assets` moves storefront assets (banners, videos, swatches) to a sink. `modules` lists what is registered.";

const camel = (s: string) => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
type Raw = Record<string, unknown>;

/** A module's own options, read from its prefixed flags, parsed, defaults applied. */
function moduleOpts(prefix: "from" | "to", specs: OptionSpec[], raw: Raw): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of specs) {
    const v = raw[camel(`${prefix}-${s.name}`)];
    out[camel(s.name)] = v === undefined ? s.default : typeof v === "string" && s.parse ? s.parse(v) : v;
  }
  return out;
}

function ctxFor(kind: "source" | "target" | "sink", name: string, specs: OptionSpec[], raw: Raw): Ctx {
  const run = String(raw.run);
  return {
    run,
    dir: runDir(run),
    home: join(runDir(run), kind, name),
    yes: Boolean(raw.yes),
    resume: Boolean(raw.resume),
    concurrency: Number(raw.concurrency ?? 8),
    storefront: raw.storefront as string | undefined,
    opts: moduleOpts(kind === "source" ? "from" : "to", specs, raw),
  };
}

/** Every module's options, prefixed. Two modules sharing a name share the flag (descriptions joined). */
function withModuleOptions(cmd: Command): Command {
  const add = (prefix: string, specs: OptionSpec[]) => {
    const byName = new Map<string, OptionSpec[]>();
    for (const s of specs) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
    for (const [name, group] of byName) {
      const arg = group[0]!.arg;
      const desc = group.map((s) => s.description + (s.default !== undefined ? ` (default: ${JSON.stringify(s.default)})` : "")).join("; ");
      cmd.option(`--${prefix}-${name}${arg ? ` ${arg}` : ""}`, desc);
    }
  };
  add("from", Object.values(sources).flatMap((m) => m.options));
  add("to", [...Object.values(targets), ...Object.values(sinks)].flatMap((m) => m.options));
  return cmd;
}

const common = (cmd: Command) =>
  withModuleOptions(
    cmd
      .option("--run <id>", "Run id; names the directory under .parity/catalog/")
      .option("--from <source>", `Source module: ${Object.keys(sources).join(", ")}`)
      .option("--to <target>", `Target module: ${Object.keys(targets).join(", ")}`)
      .option("--storefront <url>", "Candidate storefront origin (verify: PDP status; assets: its sitemap)")
      .option("--concurrency <n>", "Records in flight during load", "8")
      .option("--resume", "load: skip records the manifest already holds", false)
      .option("--keep-superseded", "load: keep earlier records a merged product replaces", false)
      .option("--yes", "Actually write (load, rollback, asset uploads); without it they are dry runs", false),
  );

function pick<T>(registry: Record<string, T>, name: unknown, flag: string): T {
  if (!name) throw new Error(`${flag} <name> is required (${Object.keys(registry).join(", ")})`);
  const m = registry[String(name)];
  if (!m) throw new Error(`${flag} ${name}: unknown module (${Object.keys(registry).join(", ")})`);
  return m;
}

type Phase = "extract" | "transform" | "plan" | "load" | "verify" | "rollback" | "import";
const NEEDS_SOURCE: Phase[] = ["extract", "transform", "import"];

async function runPhases(phase: Phase, raw: Raw): Promise<number> {
  if (!raw.run) throw new Error("--run <id> is required");
  const source = NEEDS_SOURCE.includes(phase) ? pick(sources, raw.from, "--from") : undefined;
  const target = phase !== "extract" && phase !== "transform" ? pick(targets, raw.to, "--to") : undefined;
  const sctx = source && ctxFor("source", source.name, source.options, raw);
  const tctx = target && { ...ctxFor("target", target.name, target.options, raw), keepSuperseded: Boolean(raw.keepSuperseded) };
  const seq: Phase[] = phase === "import" ? ["extract", "transform", "plan", "load", "verify"] : [phase];
  let code = 0;
  for (const p of seq) {
    if (p === "extract") await extract(source!, sctx!);
    else if (p === "transform") await transform(source!, sctx!);
    else if (p === "plan") await plan(target!, tctx!);
    else if (p === "load") code = (await load(target!, tctx!)) ? 1 : code;
    else if (p === "rollback") code = (await rollback(target!, tctx!)) ? 1 : code;
    else if (p === "verify") {
      // a dry load wrote nothing, so verify could only report "nothing to compare"
      if (phase === "import" && !tctx!.yes) {
        console.log("verify: skipped — load was a dry run");
        continue;
      }
      code = (await verify(target!, tctx!)) ? code : 1;
    }
  }
  return code;
}

const ASSETS = ["banners", "videos", "swatches"] as const;
type AssetKind = (typeof ASSETS)[number];

async function runAssets(kind: AssetKind, raw: Raw): Promise<number> {
  const run = { ...raw, run: raw.run ?? "assets" };
  const source = pick(sources, raw.from, "--from");
  const sink = pick(sinks, raw.to, "--to");
  const sctx = ctxFor("source", source.name, source.options, run);
  const out = sink.open(ctxFor("sink", sink.name, sink.options, run));
  const extractor = source.assets?.[kind];
  const writer = out[kind];
  if (!extractor) throw new Error(`source ${source.name} cannot extract ${kind}`);
  if (!writer) throw new Error(`sink ${sink.name} cannot write ${kind}`);
  if (kind === "banners") {
    if (!out.pages) throw new Error(`sink ${sink.name} cannot list its pages`);
    const pages = await out.pages();
    if (!pages.length) throw new Error("banners: the sink listed no page");
    const banners = await source.assets!.banners!(sctx, pages);
    console.log(`banners: ${banners.length}/${pages.length} pages have a hero on the source`);
    await out.banners!(banners);
  } else if (kind === "videos") await out.videos!(await source.assets!.videos!(sctx));
  else {
    if (!raw.run) throw new Error("swatches: --run <id> is required (it joins the run's catalog)");
    await out.swatches!(await source.assets!.swatches!(sctx, readCatalog(runDir(String(raw.run)))));
  }
  return 0;
}

const fail = (err: unknown) => {
  console.error(chalk.red(`✖ ${(err as Error).message}`));
  return 1;
};

export function createProgram(version: string): Command {
  return registerCommands(new Command("catalog").description(DESCRIPTION).version(version).enablePositionalOptions());
}

export function registerCommands(cmd: Command): Command {
  const phases: [Phase, string][] = [
    ["extract", "Read the source platform into .parity/catalog/<run>/source/<name>/ (needs --from)"],
    ["transform", "Source raw files → the canonical catalog in canonical/ (needs --from)"],
    ["plan", "Map the canonical catalog onto the target store as it is now: create / update / skip per record (needs --to; reads only)"],
    ["load", "Apply the plan, level by level, recording every write in the manifest (needs --to; dry run without --yes)"],
    ["verify", "Read a sample of loaded records back, and request PDPs on --storefront (needs --to)"],
    ["rollback", "Delete what this run created, nothing else (needs --to; dry run without --yes)"],
    ["import", "extract → transform → plan → load → verify (needs --from and --to)"],
  ];
  for (const [phase, description] of phases)
    cmd.addCommand(
      common(new Command(phase).description(description)).action(async (raw: Raw) => {
        process.exit(await runPhases(phase, raw).catch(fail));
      }),
    );
  cmd.addCommand(
    common(
      new Command("assets").description(
        "Storefront assets: the source extracts them, a sink (--to, e.g. deco-tanstack) writes them where the storefront reads them",
      ),
    )
      .addArgument(new Argument("<kind>", "Asset kind").choices(ASSETS))
      .action(async (kind: AssetKind, raw: Raw) => {
        process.exit(await runAssets(kind, raw).catch(fail));
      }),
  );
  cmd.addCommand(
    new Command("modules").description("List the registered sources, targets and sinks").action(() => {
      const show = (title: string, mods: { name: string; description: string }[]) => {
        console.log(chalk.bold(title));
        for (const m of mods) console.log(`  ${m.name.padEnd(14)} ${m.description}`);
      };
      show("sources (--from)", Object.values(sources));
      show("targets (--to)", Object.values(targets));
      show("sinks (assets --to)", Object.values(sinks));
    }),
  );
  return cmd;
}

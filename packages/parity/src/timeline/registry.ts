/**
 * The CLI's commands, read off the commander tree itself, so the "commands nobody calls" list cannot drift from the
 * CLI the way a written table of 90 commands did (#1081).
 *
 * `cli.ts` hands its tree over at load (`setRegistry`) instead of being imported here: importing it builds every
 * command and their imports, and it imports the hub, which imports this. A process that never loaded `cli.ts` (a
 * test, a script) has no registry, and the report says so instead of calling every command unused.
 */
interface CommandLike {
  name(): string;
  readonly commands: readonly CommandLike[];
}

export interface RegistryEntry {
  /** `probe`, `route check`, `sweep run`. */
  path: string;
  hidden: boolean;
  /** Has subcommands of its own: a call names one of them, or its default action. */
  group: boolean;
}

let source: (() => RegistryEntry[]) | null = null;

/** Every command of a commander tree, parents before their subcommands. */
export function commandPaths(root: CommandLike): RegistryEntry[] {
  const out: RegistryEntry[] = [];
  const visit = (c: CommandLike, prefix: string[]) => {
    for (const sub of c.commands) {
      const path = [...prefix, sub.name()];
      // commander keeps it private; `.command(name, { hidden: true })` sets it.
      const hidden = (sub as unknown as { _hidden?: boolean })._hidden === true;
      out.push({ path: path.join(" "), hidden, group: sub.commands.length > 0 });
      visit(sub, path);
    }
  };
  visit(root, []);
  return out;
}

export function setRegistry(root: CommandLike): void {
  let cached: RegistryEntry[] | null = null;
  source = () => {
    cached ??= commandPaths(root);
    return cached;
  };
}

/** Null = this process loaded no CLI. */
export function registry(): RegistryEntry[] | null {
  return source?.() ?? null;
}

/**
 * The command a call's leading words name: the longest path in the registry they start with. Null = none (a typo,
 * a word that is no command). Without a registry, the first word stands for itself.
 */
export function resolveCommand(words: string[], paths: Set<string> | null): string | null {
  if (!words.length) return null;
  if (!paths) return words[0] as string;
  for (let n = Math.min(words.length, 3); n > 0; n--) {
    const path = words.slice(0, n).join(" ");
    if (paths.has(path)) return path;
  }
  return null;
}

/** The words of an argv before its first option, three at most: what `resolveCommand` reads a command from. */
export function leadingWords(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (const a of argv) {
    if (a.startsWith("-") || out.length === 3) break;
    out.push(a);
  }
  return out;
}

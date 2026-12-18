import { replaceGolden } from "../migrate/golden.ts";

/** `parity golden replace <recording>`: see replaceGolden. Exit 0 replaced/installed, 2 refused. */
export function goldenReplaceCommand(o: { dir: string; from: string; score?: number; json?: boolean }): number {
  try {
    const r = replaceGolden(o.dir, o.from, { score: o.score });
    if (o.json) console.log(JSON.stringify(r));
    else
      console.log(
        r.replaced
          ? `golden replaced: ${r.replaced} → ${r.pointer.recordedAt} (the old recording is deleted)`
          : `golden installed: ${r.pointer.recordedAt}`,
      );
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
}

import { type GoldenPointer, replaceGolden } from "../migrate/golden.ts";
import { measureProdVaries, readProdVaries } from "../migrate/prod-varies.ts";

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

/** `parity golden measure <recording>`: see measureProdVaries. Exit 0 measured and written, 2 could not. */
export async function goldenMeasureCommand(o: {
  at: string;
  outDir: string;
  /** What `parity ab-detect` said of production (`GoldenPointer.ab`), as JSON: named in the file, decides nothing. */
  ab?: string;
}): Promise<number> {
  try {
    const ab = o.ab === undefined ? undefined : (JSON.parse(o.ab) as GoldenPointer["ab"]);
    if (await measureProdVaries(o.at, o.outDir, ab)) {
      const v = readProdVaries(o.at);
      console.log(
        `measured: ${v?.pages.length ?? 0} page view(s), ${v?.findings?.length ?? 0} finding(s) production has against itself`,
      );
      return 0;
    }
    console.error(`${o.at} holds no readable recording`);
  } catch (err) {
    console.error((err as Error).message);
  }
  return 2;
}

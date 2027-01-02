/** A porting loop in its own process, for the test that kills it while a porter has half of the work on disk. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "../../src/hub/dispatch.ts";
import { runPorting } from "../../src/hub/porting.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { INIT, fakeSdk, success } from "./dispatch.rig.ts";
import { good } from "./porting.rig.ts";

const [dir = "", repoDir = ""] = process.argv.slice(2);
const no = () => {
  throw new Error("not in this test");
};
await runPorting(
  { dir },
  {
    ...{ repoDir, admits: () => true, github: { find: no, open: no } },
    worker: localWorker({
      ...{ dir, repoDir },
      dispatch: (i) => {
        const component = String(i.task?.component);
        const sdk = fakeSdk(async function* () {
          yield INIT;
          if (component === "Hero") {
            writeFileSync(join(i.cwd, "half.txt"), "half");
            console.log("working on Hero");
            await new Promise((ok) => setTimeout(ok, 600_000));
          }
          const file = /^target_file: (.*)$/m.exec(i.prompt)?.[1] ?? "";
          const said = await good({ cwd: i.cwd, prompt: i.prompt, component, file });
          yield success({ result: String(said) });
        });
        return dispatch(i, sdk.deps);
      },
    }),
  },
);

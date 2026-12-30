/** A page loop in its own process, for the test that kills it: its writer pushes half of the work and never ends. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "../../src/hub/dispatch.ts";
import { runPageLoop } from "../../src/hub/page-loop.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { INIT, fakeSdk, git } from "./dispatch.rig.ts";
import { roomyInput } from "./page-loop.rig.ts";

const [dir = "", repoDir = ""] = process.argv.slice(2);
const no = () => {
  throw new Error("not in this test");
};
const sdk = fakeSdk(async function* (o) {
  yield INIT;
  const cwd = String(o.cwd);
  const branch = git(cwd, "symbolic-ref", "--short", "HEAD");
  writeFileSync(join(cwd, "half.txt"), "half");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "wip");
  git(cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  writeFileSync(join(cwd, "loose.txt"), "loose");
  console.log(`working on ${branch}`);
  await new Promise((ok) => setTimeout(ok, 600_000));
});
await runPageLoop(
  { dir, page: "/" },
  {
    worker: localWorker({ dir, repoDir, base: "trunk", dispatch: (i) => dispatch(i, sdk.deps) }),
    github: { sync: async () => {}, find: async () => null, head: no, preview: no },
    parity: no,
    input: roomyInput,
  },
);

/**
 * The second computer, as its own process, for two-machines.drive.test.ts: the real `joinWorker` with a fake porter in
 * place of the model and a faked `parity capacity`: `DRIVE_SLOTS` tasks fit (0 = full). The porter works `DRIVE_MS`,
 * then commits the component's file, as a real one does.
 */
import { joinWorker } from "../../src/commands/worker-join.ts";
import { port, reading } from "./two-machines.porter.ts";

const env = process.env;
process.exit(
  await joinWorker({
    hub: env.DRIVE_HUB as string,
    migration: "acme",
    name: "second",
    root: env.DRIVE_ROOT,
    parallel: Number(env.DRIVE_PARALLEL) || undefined,
    capacity: () => reading(Number(env.DRIVE_SLOTS)),
    dispatch: port(
      "second",
      env.DRIVE_STATE as string,
      Number(env.DRIVE_MS),
      Number(env.DRIVE_TOGETHER || 1),
    ),
    probeBrowser: async () => true,
    // The agent is a fake: what this machine has installed (a CI runner has no bubblewrap) is not what is tested here.
    probeTools: () => ({ packageManagers: ["bun", "npm", "pnpm", "yarn"], sandbox: true }),
    ownAccount: !!env.DRIVE_OWN_ACCOUNT,
    waitMs: 500,
    log: (l) => console.error(l),
  }),
);

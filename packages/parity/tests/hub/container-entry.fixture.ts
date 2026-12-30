/**
 * What the fake `docker run` of container-worker.test.ts execs, under bun and in its own process: the real
 * entry point (`workerTaskCommand`), with the shared fake agent in place of the model.
 */
import { workerTaskCommand } from "../../src/hub/worker-task.ts";
import { fakeAgent } from "./fake-agent.fixture.ts";

const state = process.env.DOCKER_FAKE_STATE as string;
process.exit(
  await workerTaskCommand({ dispatch: fakeAgent(state, process.env.DOCKER_FAKE_AGENT) }),
);

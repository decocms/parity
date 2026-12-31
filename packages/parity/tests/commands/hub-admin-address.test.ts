import { afterEach, describe, expect, it, vi } from "vitest";
import { hubCommand } from "../../src/commands/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ADDRESS = "http://127.0.0.1:4400/admin/enter?once=secret";
let inherited: string | undefined = "unread";
vi.mock("../../src/server/hub.ts", async (original) => ({
  ...(await original<typeof import("../../src/server/hub.ts")>()),
  startHub: vi.fn(async () => {
    inherited = process.env.PARITY_HUB_ADMIN_TOKEN;
    return { port: 4400, url: "http://127.0.0.1:4400", adminAddress: ADDRESS, renewAdminAddress: () => ADDRESS.replace("secret", "second"), close: async () => {} };
  }),
}));

describe("parity hub: the one-time admin address", () => {
  const tty = process.stdout.isTTY;
  afterEach(() => {
    process.stdout.isTTY = tty;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const run = async (isTTY: boolean) => {
    const tmp = makeTmpDir("hub-admin-address-");
    process.stdout.isTTY = isTTY;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const before = process.listenerCount("SIGINT");
    const done = hubCommand({ dir: [tmp.path] });
    await vi.waitFor(() => expect(process.listenerCount("SIGINT")).toBeGreaterThan(before));
    (process.listeners("SIGINT").at(-1) as () => void)();
    await done;
    tmp.cleanup();
    return log.mock.calls.map((c) => String(c[0]));
  };

  it("is one line on a terminal, and never goes into a pipe or a log file", async () => {
    expect((await run(true)).filter((l) => l.includes(ADDRESS))).toHaveLength(1);
    const piped = await run(false);
    expect(piped.join("\n")).toContain("no one-time address");
    expect(piped.join("\n")).not.toContain("once=");
  });

  it("prints a new one on SIGUSR2, without a restart", async () => {
    await run(true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    (process.listeners("SIGUSR2").at(-1) as () => void)();
    expect(String(log.mock.calls[0]?.[0])).toContain("once=second");
  });

  it("drops the admin token from its environment, which the agents it starts inherit", async () => {
    vi.stubEnv("PARITY_HUB_ADMIN_TOKEN", "admin-token");
    await run(true);
    expect(inherited).toBeUndefined();
  });
});

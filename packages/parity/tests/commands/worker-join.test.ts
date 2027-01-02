import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { joinWorker, toolsHere, transportRefusal } from "../../src/commands/worker-join.ts";
import { capsOf } from "../../src/server/hub-workers.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const CREDENTIAL = `pmt_0123abcd.${"s".repeat(32)}`;

describe("parity worker join: where the credential may go", () => {
  it("takes https and loopback, a private address only when told, and nothing else", () => {
    const cases: Array<[string, boolean, boolean]> = [
      ["https://hub.example.com", false, true],
      ["http://127.0.0.1:4400", false, true],
      ["http://localhost:4400", false, true],
      ["http://[::1]:4400", false, true],
      ["http://192.168.1.20:4400", false, false],
      ["http://192.168.1.20:4400", true, true],
      ["http://10.0.0.5:4400", true, true],
      ["http://172.20.1.1:4400", true, true],
      // Not private, or a name whose address is not known: the flag does not open them.
      ["http://172.32.0.1:4400", true, false],
      ["http://8.8.8.8:4400", true, false],
      ["http://hub.lan:4400", true, false],
      ["https://user:pw@hub.example.com", false, false],
      ["ftp://hub.example.com", true, false],
    ];
    expect(cases.length).toBe(13);
    for (const [url, flag, ok] of cases)
      expect(transportRefusal(url, flag) === null, `${url} ${flag}`).toBe(ok);
    expect(transportRefusal("http://192.168.1.20:4400")).toContain("--private-http");
  });

  it("refuses before sending anything, and never prints the credential", async () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const env = { PARITY_MACHINE_TOKEN: CREDENTIAL };
    expect(
      await joinWorker({ hub: "http://8.8.8.8:1", migration: "acme", env: { ...env }, log }),
    ).toBe(2);
    // No credential: not the env, and not the file a hub on this host writes (pointed at nothing here).
    const none = { PARITY_MACHINE_TOKEN_FILE: "/nonexistent/parity-machine-token" };
    expect(await joinWorker({ hub: "http://127.0.0.1:1", migration: "acme", env: none, log })).toBe(
      2,
    );
    // A hub that says no: its reason is printed, the credential that was sent is not.
    let auth = "";
    const hub = createServer((req, res) => {
      auth = String(req.headers.authorization);
      req.resume();
      res
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise<void>((done) => hub.listen(0, "127.0.0.1", done));
    try {
      const own = { ...env, GH_TOKEN: "ghp_own", ANTHROPIC_API_KEY: "sk-own" };
      const code = await joinWorker({
        hub: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`,
        migration: "acme",
        env: own,
        log,
      });
      expect(code).toBe(1);
      expect(auth).toBe(`Bearer ${CREDENTIAL}`);
      // This machine's own credentials are out of its environment before any task could see them.
      expect(own).toEqual({});
    } finally {
      await new Promise<void>((done) => hub.close(() => done()));
    }
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.join("\n")).not.toContain(CREDENTIAL.slice(5));
    expect(lines.join("\n")).toContain("unauthorized");
    // The hub says no with the same words whatever the cause; here the causes and the way out are said.
    const said = lines.find((l) => l.includes("unauthorized")) ?? "";
    for (const why of ["revoked", "expired", "another", "--migration", "Configurações > Máquinas"])
      expect(said, why).toContain(why);
  });

  it("answers a task under the id it was lent to, also while it joins again under another", async () => {
    // The order that lost the answer, forced: forgotten by the hub with a task in hand, it asks to join again (the
    // hub holds that), and the task ends before the new id comes.
    let delivered: (b: Record<string, unknown>) => void = () => {};
    const answer = new Promise<Record<string, unknown>>((done) => {
      delivered = done;
    });
    let rejoining: () => void = () => {};
    const rejoin = new Promise<void>((done) => {
      rejoining = done;
    });
    const asked: string[] = [];
    const hub = createServer(async (req, res) => {
      let text = "";
      for await (const c of req) text += c;
      const op = String(req.url).split("/").at(-1) as string;
      asked.push(op);
      const json = (code: number, body: unknown) =>
        res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (op === "join") {
        if (asked.filter((x) => x === "join").length === 1)
          return json(200, { worker: "w-first", leaseMs: 60_000 });
        rejoining();
        await answer;
        return json(401, { error: "enough" });
      }
      if (op === "poll") {
        if (asked.filter((x) => x === "poll").length > 1) return json(410, { gone: true });
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-parity-lease": "lease-1",
        });
        return res.end(`${JSON.stringify({ task: { id: "t-1" }, goldenCopy: "a".repeat(64) })}\n`);
      }
      // The task's recording, asked for before it runs: answered only once the worker has lost its id.
      if (op === "golden") {
        await rejoin;
        return json(404, { error: "none" });
      }
      if (op === "deliver") delivered(JSON.parse(text));
      return json(200, {});
    });
    await new Promise<void>((done) => hub.listen(0, "127.0.0.1", done));
    try {
      const code = joinWorker({
        hub: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`,
        migration: "acme",
        env: { PARITY_MACHINE_TOKEN: CREDENTIAL },
        browser: false,
        waitMs: 50,
        log: () => {},
      });
      expect(await answer).toMatchObject({ worker: "w-first", lease: "lease-1" });
      expect(await code).toBe(1);
    } finally {
      await new Promise<void>((done) => hub.close(() => done()));
    }
  }, 20_000);
});

describe("parity worker join: what this computer says it has", () => {
  const bin = (names: string[]) => {
    const t = makeTmpDir("worker-tools-");
    for (const n of names) {
      writeFileSync(join(t.path, n), "#!/bin/sh\n");
      chmodSync(join(t.path, n), 0o755);
    }
    // Not executable: it is not on the PATH as a program.
    writeFileSync(join(t.path, "yarn"), "");
    return t;
  };

  it("names the package managers on its PATH, and the sandbox only where bubblewrap starts beside socat", () => {
    const t = bin(["pnpm", "bwrap", "socat"]);
    try {
      const ran: string[][] = [];
      const starts = (argv: string[]) => ran.push(argv) > 0;
      expect(toolsHere({ path: t.path, platform: "linux", starts })).toEqual({
        packageManagers: ["pnpm"],
        sandbox: true,
      });
      expect(ran).toHaveLength(1);
      expect(ran[0]?.[0]).toBe("bwrap");
      // Installed and stopped at start (AppArmor, no user namespace): no sandbox.
      expect(toolsHere({ path: t.path, platform: "linux", starts: () => false }).sandbox).toBe(
        false,
      );
      expect(toolsHere({ path: t.path, platform: "darwin", starts: () => false }).sandbox).toBe(
        true,
      );
    } finally {
      t.cleanup();
    }
    const none = bin(["bwrap"]);
    try {
      expect(toolsHere({ path: none.path, platform: "linux", starts: () => true })).toEqual({
        packageManagers: [],
        sandbox: false,
      });
    } finally {
      none.cleanup();
    }
  });

  it("the hub reads what it said, and nothing for an older worker that said nothing", () => {
    const said = capsOf({
      ...{ name: "pc", browser: true, roles: [] },
      packageManagers: ["pnpm", "rm -rf", 3],
      sandbox: false,
    });
    expect(said).toMatchObject({ packageManagers: ["pnpm"], sandbox: false });
    const older = capsOf({ name: "pc", browser: true, roles: [] });
    expect(older).not.toHaveProperty("packageManagers");
    expect(older).not.toHaveProperty("sandbox");
  });
});

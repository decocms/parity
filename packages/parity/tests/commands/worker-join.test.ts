import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { joinWorker, transportRefusal } from "../../src/commands/worker-join.ts";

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
  });
});

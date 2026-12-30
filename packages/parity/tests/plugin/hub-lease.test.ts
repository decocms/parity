import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noProcessWith, waitFor } from "../helpers/wait-for.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const client = await import(resolve(root, "hooks", "lib", "hub-lease.mjs"));
const onLimit = resolve(root, "hooks", "on-limit.mjs");

const MACHINE = "pmt_deadbeef.MACHINE-CREDENTIAL-0000000000000";
const LEASED = "sk-ant-oat01-FAKELEASED-acct-b-33333333333";

// A fake hub: records what it was sent, answers what the test says.
function fakeHub() {
  const seen: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  let leaseAnswer: { status: number; body: Record<string, unknown> } = { status: 200, body: { label: "acct-b", token: LEASED, planType: "max5x" } };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, body });
      const a = req.url?.endsWith("/lease") ? leaseAnswer : { status: 200, body: {} };
      res.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.body));
    });
  });
  return {
    seen,
    answer: (a: typeof leaseAnswer) => {
      leaseAnswer = a;
    },
    start: () => new Promise<string>((ok) => server.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    stop: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

describe("the hub lease client", () => {
  let hub: ReturnType<typeof fakeHub>;
  let url: string;
  beforeEach(async () => {
    hub = fakeHub();
    url = await hub.start();
  });
  afterEach(() => hub.stop());

  it("is off unless both variables are set", () => {
    // An empty config dir: a machine that once used a local hub has its credential file in the real one.
    const none = { PARITY_CONFIG_DIR: mkdtempSync(join(tmpdir(), "parity-cfg-")) };
    expect(client.hubConfig(none)).toBeNull();
    expect(client.hubConfig({ ...none, PARITY_HUB_URL: url })).toBeNull();
    expect(client.hubConfig({ PARITY_MACHINE_TOKEN: MACHINE })).toBeNull();
    expect(client.hubConfig({ PARITY_HUB_URL: `${url}/`, PARITY_MACHINE_TOKEN: MACHINE })).toEqual({ url, machineToken: MACHINE });
  });

  it("on the same host the credential file the hub wrote is read, for a loopback hub only and never over an env credential", () => {
    const home = mkdtempSync(join(tmpdir(), "parity-cfg-"));
    const file = join(home, "machine-token");
    const env = { PARITY_HUB_URL: "http://127.0.0.1:4000", PARITY_CONFIG_DIR: home };
    expect(client.hubConfig(env)).toBeNull(); // no file yet
    writeFileSync(file, `${MACHINE}\n`, { mode: 0o600 });
    expect(client.hubConfig(env)).toEqual({ url: "http://127.0.0.1:4000", machineToken: MACHINE });
    expect(client.hubConfig({ ...env, PARITY_MACHINE_TOKEN: "pmt_00000000.fromenv" })?.machineToken).toBe("pmt_00000000.fromenv");
    expect(client.hubConfig({ ...env, PARITY_HUB_URL: "https://hub.example.com" })).toBeNull(); // remote: the file is not for it
    expect(client.hubConfig({ PARITY_CONFIG_DIR: home })).toBeNull(); // no hub url, no hub
    writeFileSync(file, "not a credential\n");
    expect(client.hubConfig(env)).toBeNull();
  });

  it("leases with the machine credential as a Bearer header and returns the account", async () => {
    const got = await client.lease({ url, machineToken: MACHINE }, { role: "orchestrator", model: "opus" });
    expect(got).toEqual({ label: "acct-b", token: LEASED, planType: "max5x" });
    expect(hub.seen[0]).toMatchObject({ path: "/api/claude-accounts/lease", auth: `Bearer ${MACHINE}`, body: { role: "orchestrator", model: "opus" } });
  });

  it("reports a limit, an ok and a failure", async () => {
    const cfg = { url, machineToken: MACHINE };
    expect(await client.report(cfg, { label: "acct-a", event: "limited", resetAt: "2030-01-01T00:00:00.000Z" })).toBe(true);
    expect(await client.report(cfg, { label: "acct-a", event: "ok", usage: { input: 1, output: 2 } })).toBe(true);
    expect(hub.seen.map((s) => s.path)).toEqual(["/api/claude-accounts/report", "/api/claude-accounts/report"]);
    expect(hub.seen[0]?.body).toMatchObject({ label: "acct-a", event: "limited" });
    expect(JSON.stringify(hub.seen)).not.toContain(LEASED);
  });

  it("says 'none eligible' with the time, and refuses (throws) on a bad credential or a rate limit", async () => {
    const cfg = { url, machineToken: MACHINE };
    hub.answer({ status: 503, body: { error: "nenhuma conta elegível agora", earliestAt: "2030-01-01T00:00:00.000Z" } });
    expect(await client.lease(cfg)).toMatchObject({ none: true, earliestAt: "2030-01-01T00:00:00.000Z" });
    hub.answer({ status: 401, body: { error: "x" } });
    await expect(client.lease(cfg)).rejects.toThrow(/refused this machine credential/);
    hub.answer({ status: 429, body: {} });
    await expect(client.lease(cfg)).rejects.toThrow(/rate-limited/);
  });

  it("fails closed when the hub is unreachable, and the error carries neither the URL nor a credential", async () => {
    await hub.stop();
    const err = await client.lease({ url, machineToken: MACHINE }).then(() => null, (e: Error) => e);
    expect(err?.message).toBe("the parity hub is unreachable");
    expect(err?.message).not.toContain(MACHINE);
    expect(err?.message).not.toContain("127.0.0.1");
    hub = fakeHub();
    url = await hub.start();
  });

  it("refuses plain http to anything but this machine, before sending the credential", async () => {
    expect(() => client.assertTransport("https://hub.example.com")).not.toThrow();
    expect(() => client.assertTransport("http://localhost:4000")).not.toThrow();
    expect(() => client.assertTransport("http://127.0.0.1:4000")).not.toThrow();
    expect(() => client.assertTransport("http://hub.example.com")).toThrow(/https/);
    expect(() => client.assertTransport("ftp://hub.example.com")).toThrow(/https/);
    expect(() => client.assertTransport("not a url")).toThrow(/valid URL/);
    await expect(client.lease({ url: "http://hub.example.com", machineToken: MACHINE })).rejects.toThrow(/https/);
  });
});

describe("the hooks against a hub", () => {
  let hub: ReturnType<typeof fakeHub>;
  let url: string;
  let dir: string;
  beforeEach(async () => {
    hub = fakeHub();
    url = await hub.start();
    dir = mkdtempSync(join(tmpdir(), "parity-hubfo-"));
    mkdirSync(join(dir, ".parity"), { recursive: true });
    writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
  });
  afterEach(() => hub.stop());

  const fakeClaude = () => {
    const bin = join(dir, "fake-claude.sh");
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${join(dir, "calls.log")}"\necho "$CLAUDE_CODE_OAUTH_TOKEN" >> "${join(dir, "env.log")}"\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CONDUCTOR_") && !k.startsWith("PARITY_") && k !== "CLAUDE_CODE_OAUTH_TOKEN"));
  // Async, not spawnSync: the fake hub lives in this process and must keep answering while the hook runs.
  const fire = (env: Record<string, string>, extra: Record<string, unknown> = {}) =>
    new Promise<{ stdout: string; stderr: string }>((done) => {
      const c = spawn("node", [onLimit], {
        cwd: dir,
        env: { ...baseEnv, PARITY_CLAUDE_BIN: fakeClaude(), PARITY_CONDUCTOR_BIN: join(dir, "fake-claude.sh"), PARITY_PROBE_INTERVAL_MS: "10", PARITY_CONFIG_DIR: dir, ...env },
      });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => {
        stdout += d;
      });
      c.stderr.on("data", (d) => {
        stderr += d;
      });
      c.on("close", () => done({ stdout, stderr }));
      c.stdin.end(JSON.stringify({ hook_event_name: "StopFailure", session_id: "sess-1", cwd: dir, error: "rate_limit", last_assistant_message: "API Error: Rate limit reached", ...extra }));
    });
  const events = () =>
    existsSync(join(dir, ".parity", "events.jsonl"))
      ? readFileSync(join(dir, ".parity", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => !e.type.startsWith("halt-"))
      : [];
  const hubEnv = { PARITY_HUB_URL: "", PARITY_MACHINE_TOKEN: MACHINE, PARITY_CLAUDE_ACCOUNT: "acct-a" };

  it("on a limit: reports the account to the hub, then the resumer leases another and starts claude with it in env only", async () => {
    const r = await fire({ ...hubEnv, PARITY_HUB_URL: url });
    expect(`${r.stdout}${r.stderr}`).not.toContain(LEASED);
    await waitFor(() => events().some((e) => e.type === "resumed") && noProcessWith(join(dir, ".parity", "paused.json")));
    const report = hub.seen.find((s) => s.path.endsWith("/report"));
    expect(report?.body).toMatchObject({ label: "acct-a", event: "limited" });
    expect(report?.auth).toBe(`Bearer ${MACHINE}`);
    expect(hub.seen.find((s) => s.path.endsWith("/lease"))?.body).toMatchObject({ role: "orchestrator" });
    const sw = events().find((e) => e.type === "token-switched");
    expect(sw).toMatchObject({ from: "acct-a", to: "acct-b", via: "hub" });
    await waitFor(() => existsSync(join(dir, "env.log")) && readFileSync(join(dir, "env.log"), "utf8").trim() !== "");
    expect(readFileSync(join(dir, "env.log"), "utf8").trim()).toBe(LEASED); // the child got it in env...
    expect(readFileSync(join(dir, "calls.log"), "utf8")).not.toContain(LEASED); // ...not in argv
    // ...and it is nowhere on disk this side wrote: events, paused.json, the migration dir
    for (const f of readdirSync(join(dir, ".parity")).filter((n) => !n.endsWith(".log"))) {
      const p = join(dir, ".parity", f);
      if (f.endsWith(".json") || f.endsWith(".jsonl")) expect(readFileSync(p, "utf8"), f).not.toContain(LEASED);
    }
    for (const f of readdirSync(join(dir, ".parity")).filter((n) => n.endsWith(".log")))
      expect(readFileSync(join(dir, ".parity", f), "utf8"), f).not.toContain(MACHINE);
  });

  it("an unreachable hub fails closed: it says so once and never resumes with a credential of its own", async () => {
    const dead = url;
    await hub.stop();
    await fire({ ...hubEnv, PARITY_HUB_URL: dead });
    await waitFor(() => events().some((e) => e.type === "account-lease-failed"));
    await new Promise((r) => setTimeout(r, 400));
    expect(events().filter((e) => e.type === "account-lease-failed")).toHaveLength(1);
    expect(events().some((e) => e.type === "resumed")).toBe(false);
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
    // stand the detached resumer down (the supported way: delete paused.json)
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(dir, ".parity", "paused.json"));
    await waitFor(() => events().some((e) => e.type === "resume-skipped"));
    hub = fakeHub();
    url = await hub.start();
  });

  it("a dead key on a session whose account is unknown stops, as it did with no pool: nothing was reported, so a resumer would probe the same failure", async () => {
    await fire({ ...hubEnv, PARITY_HUB_URL: url, PARITY_CLAUDE_ACCOUNT: "" }, { error: "authentication_failed" });
    await new Promise((r) => setTimeout(r, 300));
    const types = events().map((e) => e.type);
    expect(types).toContain("account-unknown");
    expect(types).not.toContain("paused");
    expect(existsSync(join(dir, ".parity", "paused.json"))).toBe(false);
    expect(hub.seen.filter((s) => s.path.endsWith("/lease"))).toEqual([]);
  });

  it("without the hub variables the behaviour is the old one: nothing is sent anywhere", async () => {
    await fire({ PARITY_HUB_URL: url });
    await new Promise((r) => setTimeout(r, 300));
    expect(hub.seen).toEqual([]);
  });
});

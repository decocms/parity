/**
 * The hub's doors for joined workers (#1071), over HTTP: who gets in, what each body may weigh, the lease from offer to
 * answer, a late answer, the screen's view and its remove button, and the model relay of one lease.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { type JoinBoard, SMALL_BODY, createJoinBoard } from "../../src/hub/joined-workers.ts";
import { setMachineRules } from "../../src/hub/machines.ts";
import type { TaskResult } from "../../src/hub/worker.ts";
import { createAccounts } from "../../src/server/hub-accounts.ts";
import { startHub } from "../../src/server/hub.ts";
import { getPackageVersion } from "../../src/util/version.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ADMIN = "admin-token-for-tests-0123456789";

describe("the hub's doors for joined workers", () => {
  const tmp = makeTmpDir("hub-workers-");
  const acme = join(tmp.path, "acme", ".parity");
  const other = join(tmp.path, "other", ".parity");
  const accountsDir = join(tmp.path, "accounts");
  const accounts = createAccounts({ dir: accountsDir });
  const board: JoinBoard = createJoinBoard({ leaseMs: 600 });
  let hub: Awaited<ReturnType<typeof startHub>>;
  const cred: Record<string, string> = {};
  const machine = (name: string, extra: Record<string, unknown> = {}) => {
    const r = accounts.createMachine({ name, ...extra });
    expect(r.status).toBe(200);
    return String(r.body.credential);
  };

  beforeAll(async () => {
    for (const d of [acme, other]) {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(d, { recursive: true });
    }
    cred.plain = machine("plain");
    cred.orgA = machine("org-a", { org: "org_example" });
    cred.orgB = machine("org-b", { org: "org_other" });
    cred.expired = machine("expired", { expiresInDays: 1 });
    cred.revoked = machine("revoked");
    accounts.revokeMachine(/^pmt_([0-9a-f]{8})\./.exec(cred.revoked)?.[1] as string);
    // Its day has passed.
    const file = join(accountsDir, ".machines.json");
    const j = JSON.parse(readFileSync(file, "utf8"));
    for (const m of j.machines)
      if (m.name === "expired") m.expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(file, JSON.stringify(j));
    hub = await startHub({
      port: 0,
      uiDir: "",
      adminToken: ADMIN,
      accountsDir,
      joinBoard: board,
      migrations: [
        { id: "acme", dir: acme },
        { id: "other", dir: other, orgId: "org_example" },
      ],
    });
  });
  afterAll(async () => {
    board.close();
    await hub?.close();
    tmp.cleanup();
  });

  const call = (path: string, body: unknown, credential?: string, raw?: string) =>
    fetch(`${hub.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
      },
      body: raw ?? JSON.stringify(body),
    });
  const caps = {
    name: "w",
    cpus: 4,
    memoryGB: 8,
    browser: true,
    roles: [],
    parallel: 1,
    version: getPackageVersion(),
  };
  const join_ = async (credential = cred.plain, mig = "acme") => {
    const r = await call(`/m/${mig}/api/worker/join`, caps, credential);
    expect(r.status).toBe(200);
    return (await r.json()) as { worker: string; leaseMs: number };
  };
  /** A task offered as the joined `Worker` offers one; `accept` is what the hub does with the answer. */
  const offer = (dir: string, accept = async (): Promise<TaskResult> => ({ status: "done" })) => {
    const lease = Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32);
    const accepted: number[] = [];
    const done = board.enqueue({
      lease,
      dir,
      task: {
        id: `t-${lease.slice(0, 4)}`,
        isolation: "x",
        branch: null,
        write: false,
        job: { argv: ["true"] },
      },
      needs: { browser: false, role: "command" },
      payload: [Buffer.from('{"v":1}\n'), Buffer.from("BUNDLE")],
      accept: async () => {
        accepted.push(Date.now());
        return accept();
      },
      taken: () => {},
      beat: () => {},
    });
    return { lease, done, accepted };
  };

  it("answers every credential that is not this organization's, and a migration that does not exist, with the same bytes", async () => {
    const answers: string[] = [];
    const cases: Array<[string, string | undefined]> = [
      ["/m/acme/api/worker/join", undefined],
      ["/m/acme/api/worker/join", "pmt_00000000.wrongwrongwrongwrongwrong"],
      ["/m/acme/api/worker/join", cred.revoked],
      ["/m/acme/api/worker/join", cred.expired],
      // An organization's machine on a migration that has none, and the other way round.
      ["/m/acme/api/worker/join", cred.orgA],
      ["/m/other/api/worker/join", cred.plain],
      ["/m/other/api/worker/join", cred.orgB],
      ["/m/nowhere/api/worker/join", cred.plain],
      ["/m/nowhere/api/worker/poll", cred.orgA],
    ];
    for (const [path, c] of cases) {
      const r = await call(path, caps, c);
      answers.push(`${r.status} ${await r.text()}`);
    }
    expect(answers).toHaveLength(cases.length);
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toMatch(/^401 /);
    // The same credentials where they belong get in.
    await join_(cred.plain, "acme");
    await join_(cred.orgA, "other");
  });

  it("takes a worker's own account only for a migration with no organization, and says why not", async () => {
    const offered = { ...caps, ownAccount: true };
    const plain = await (await call("/m/acme/api/worker/join", offered, cred.plain)).json();
    expect(plain.ownAccount).toEqual({ accepted: true });
    const org = await call("/m/other/api/worker/join", offered, cred.orgA);
    expect(org.status).toBe(200);
    const said = await org.json();
    expect(said.ownAccount).toEqual({
      accepted: false,
      reason: expect.stringContaining("organization"),
    });
    expect(board.view(other).workers.find((w) => w.id === said.worker)?.account).toBe("hub");
    expect(board.view(acme).workers.find((w) => w.id === plain.worker)?.account).toBe("own");
    board.remove(acme, plain.worker, "now");
    board.remove(other, said.worker, "now");
  });

  it("takes it for the one organization the operator lets work on a subscription, and for no other", async () => {
    const own = createJoinBoard();
    const two = await startHub({
      ...{ port: 0, uiDir: "", accountsDir, joinBoard: own, subscriptionOrg: "org_example" },
      migrations: [
        { id: "mine", dir: other, orgId: "org_example" },
        { id: "theirs", dir: acme, orgId: "org_other" },
      ],
    });
    const ask = async (mig: string, credential?: string) => {
      const r = await fetch(`${two.url}/m/${mig}/api/worker/join`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        body: JSON.stringify({
          ...{ ...caps, ownAccount: true },
          room: { cores: 4, availableGB: 13, load1: -1, freeDiskGB: "<b>" },
        }),
      });
      return { status: r.status, body: await r.json() };
    };
    try {
      expect((await ask("mine", cred.orgA)).body.ownAccount).toEqual({ accepted: true });
      // What it measured is kept as far as it can be read: a number that is none is unknown, and that is not room.
      expect(own.view(other).workers[0]).toMatchObject({
        ...{ slots: 0, inputs: { cores: 4, availableGB: 13, load1: null, freeDiskGB: null } },
        unknown: expect.arrayContaining(["load1", "freeDiskGB"]),
      });
      // Allowed for the first one only, and another organization's machine is not let in at all.
      expect((await ask("theirs", cred.orgB)).body.ownAccount).toMatchObject({ accepted: false });
      expect((await ask("mine", cred.orgB)).status).toBe(401);
      expect((await ask("mine", cred.plain)).status).toBe(401);
    } finally {
      own.close();
      await two.close();
    }
  });

  it("shows the joined computers beside the hub's own, and an operator's change of one holds at once", async () => {
    const own = createJoinBoard();
    const two = await startHub({
      ...{ port: 0, uiDir: "", accountsDir, joinBoard: own, adminToken: "an-admin-token" },
      settingsFile: join(tmp.path, "settings.json"),
      migrations: [{ id: "acme", dir: acme }],
    });
    const room = { cores: 12, load1: 0, availableGB: 14, totalGB: 15.5 };
    const get = async () => (await fetch(`${two.url}/m/acme/api/capacity`)).json();
    const put = (set: object, admin?: string) =>
      fetch(`${two.url}/api/hub-settings`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
        body: JSON.stringify({ set }),
      });
    try {
      const { name: _, parallel: _p, ...rest } = caps;
      const r = await fetch(`${two.url}/m/acme/api/worker/join`, {
        method: "POST",
        headers: { authorization: `Bearer ${cred.plain}` },
        body: JSON.stringify({
          ...rest,
          room: { ...room, swapUsedGB: 0, swapTotalGB: 0, freeDiskGB: 99 },
        }),
      });
      expect(r.status).toBe(200);
      const before = await get();
      expect(before.limits).toMatchObject({ mode: "shared", setBy: "default" });
      // Called by the name its credential was registered with, when it gives none.
      expect(before.others).toMatchObject([
        {
          name: expect.stringMatching(/./),
          slots: 6,
          limits: { mode: "dedicated", rule: "machine" },
        },
      ]);
      const rules = {
        hub: { mode: "dedicated", max: 2 },
        [before.others[0].machine]: { mode: "shared", max: 3 },
      };
      const modes = { machineModes: JSON.stringify(rules) };
      expect((await put(modes)).status).toBe(403);
      expect((await get()).limits.setBy).toBe("default");
      expect(
        (await put({ machineModes: '{"hub":{"mode":"fast"}}' }, "an-admin-token")).status,
      ).toBe(400);
      expect((await put(modes, "an-admin-token")).status).toBe(200);
      const after = await get();
      expect(after.limits).toMatchObject({
        mode: "dedicated",
        setBy: "person",
        max: 2,
        rule: "manual",
      });
      expect(after.others[0]).toMatchObject({
        slots: 3,
        limits: { mode: "shared", rule: "manual" },
      });
    } finally {
      setMachineRules(undefined);
      own.close();
      await two.close();
    }
  });

  it("caps every body, and refuses a worker of another version", async () => {
    const big = (n: number) => JSON.stringify({ name: "x".repeat(n) });
    expect((await call("/m/acme/api/worker/join", null, cred.plain, big(20 << 10))).status).toBe(
      413,
    );
    expect((await call("/m/acme/api/worker/renew", null, cred.plain, big(SMALL_BODY))).status).toBe(
      413,
    );
    expect((await call("/m/acme/api/worker/poll", null, cred.plain, big(SMALL_BODY))).status).toBe(
      413,
    );
    const old = await call("/m/acme/api/worker/join", { ...caps, version: "0.0.1" }, cred.plain);
    expect(old.status).toBe(409);
    expect((await old.json()).error).toContain("0.0.1");
    expect((await fetch(`${hub.url}/m/acme/api/worker/join`)).status).toBe(405);
  });

  it("hands a task over under a lease, takes its answer once, and refuses the one after", async () => {
    const { worker } = await join_();
    const o = offer(acme);
    const got = await call("/m/acme/api/worker/poll", { worker, waitMs: 5_000 }, cred.plain);
    expect(got.status).toBe(200);
    expect(got.headers.get("x-parity-lease")).toBe(o.lease);
    expect(Buffer.from(await got.arrayBuffer()).toString()).toBe('{"v":1}\nBUNDLE');
    expect(
      (await call("/m/acme/api/worker/renew", { worker, lease: o.lease }, cred.plain)).status,
    ).toBe(200);
    // Another machine's credential cannot answer for it.
    expect(
      (await call("/m/acme/api/worker/renew", { worker, lease: o.lease }, cred.orgA)).status,
    ).toBe(401);
    const answer = { worker, lease: o.lease, output: { result: { status: "done" }, files: {} } };
    expect((await call("/m/acme/api/worker/deliver", answer, cred.plain)).status).toBe(200);
    expect(await o.done).toEqual({ status: "done" });
    const late = await call("/m/acme/api/worker/deliver", answer, cred.plain);
    expect(late.status).toBe(409);
    expect(o.accepted).toHaveLength(1);
    expect(
      (await call("/m/acme/api/worker/renew", { worker, lease: o.lease }, cred.plain)).status,
    ).toBe(410);
    expect(
      readEvents(acme).filter((e) => e.type === "worker-answer-refused").length,
    ).toBeGreaterThanOrEqual(1);
    await call("/m/acme/api/worker/leave", { worker }, cred.plain);
  });

  it("takes an answer only from the worker that holds the lease", async () => {
    const a = await join_();
    const b = await join_();
    const o = offer(acme);
    const got = await call(
      "/m/acme/api/worker/poll",
      { worker: a.worker, waitMs: 5_000 },
      cred.plain,
    );
    expect(got.headers.get("x-parity-lease")).toBe(o.lease);
    await got.arrayBuffer();
    const output = { result: { status: "done" }, files: {} };
    // Another worker, on the same machine credential, with the live lease.
    expect(
      (await call("/m/acme/api/worker/renew", { worker: b.worker, lease: o.lease }, cred.plain))
        .status,
    ).toBe(410);
    expect(
      (
        await call(
          "/m/acme/api/worker/deliver",
          { worker: b.worker, lease: o.lease, output },
          cred.plain,
        )
      ).status,
    ).toBe(409);
    expect(o.accepted).toEqual([]);
    expect(
      (
        await call(
          "/m/acme/api/worker/deliver",
          { worker: a.worker, lease: o.lease, output },
          cred.plain,
        )
      ).status,
    ).toBe(200);
    expect(await o.done).toEqual({ status: "done" });
    for (const w of [a, b])
      await call("/m/acme/api/worker/leave", { worker: w.worker }, cred.plain);
  });

  it("gives a task back as `lost` when its worker stops renewing, and takes nothing it says after", async () => {
    const { worker } = await join_();
    const o = offer(acme);
    const got = await call("/m/acme/api/worker/poll", { worker, waitMs: 5_000 }, cred.plain);
    expect(got.status).toBe(200);
    await got.arrayBuffer();
    const r = await o.done;
    expect(r).toMatchObject({ status: "lost" });
    const answer = { worker, lease: o.lease, output: { result: { status: "done" }, files: {} } };
    expect((await call("/m/acme/api/worker/deliver", answer, cred.plain)).status).toBe(409);
    expect(o.accepted).toEqual([]);
  });

  it("shows each worker and what it does, and an admin removes one after its task or now", async () => {
    const a = await join_();
    const b = await join_();
    const o = offer(acme);
    const got = await call(
      "/m/acme/api/worker/poll",
      { worker: a.worker, waitMs: 5_000 },
      cred.plain,
    );
    await got.arrayBuffer();
    const view = await (await fetch(`${hub.url}/m/acme/api/workers`)).json();
    const seen = view.workers.find((w: { id: string }) => w.id === a.worker);
    expect(view.workers.length).toBeGreaterThanOrEqual(2);
    expect(seen.tasks.map((t: { role: string }) => t.role)).toEqual(["command"]);
    // Another migration's screen does not list them.
    expect(
      (await (await fetch(`${hub.url}/m/other/api/workers`)).json()).workers.some(
        (w: { id: string }) => w.id === a.worker,
      ),
    ).toBe(false);
    const remove = (worker: string, when: string, admin = ADMIN) =>
      fetch(`${hub.url}/m/acme/api/workers/remove`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-parity-admin": admin },
        body: JSON.stringify({ worker, when }),
      });
    expect((await remove(a.worker, "now", "wrong")).status).toBe(403);
    expect((await remove(a.worker, "now")).status).toBe(200);
    expect(await o.done).toMatchObject({ status: "lost" });
    expect(
      (await call("/m/acme/api/worker/poll", { worker: a.worker, waitMs: 0 }, cred.plain)).status,
    ).toBe(410);
    expect((await remove(b.worker, "after")).status).toBe(200);
    const bye = await call("/m/acme/api/worker/poll", { worker: b.worker, waitMs: 0 }, cred.plain);
    expect(await bye.json()).toEqual({ leave: true });
  });

  describe("the relay of one lease", () => {
    let upstream: Server;
    let seen: { url?: string; auth?: string } = {};
    beforeAll(async () => {
      upstream = createServer((req, res) => {
        seen = { url: req.url, auth: req.headers.authorization };
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      });
      await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
    });
    afterAll(() => new Promise<void>((done) => upstream.close(() => done())));

    it("passes a live lease's calls to its relay, and nothing for one that is not", async () => {
      const lease = "ab".repeat(16);
      expect((await call(`/api/worker/relay/${lease}/v1/messages`, {})).status).toBe(404);
      board.setRelay(lease, `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
      const r = await fetch(`${hub.url}/api/worker/relay/${lease}/v1/messages?beta=true`, {
        method: "POST",
        headers: { authorization: "Bearer task-token" },
        body: "{}",
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true });
      expect(seen).toEqual({ url: "/v1/messages?beta=true", auth: "Bearer task-token" });
    });
  });
});

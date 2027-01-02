import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CEILING_BLOCKS, admitDispatch, readCeiling } from "../../src/hub/run-ceiling.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { startHub } from "../../src/server/hub.ts";
import { Browser } from "../helpers/browser.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";
const ts = "2026-12-01T10:00:00.000Z";

describe("hub: the run's spending ceiling", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let hub: Awaited<ReturnType<typeof startHub>>;
  const open: Array<{ close(): Promise<unknown> }> = [];

  const write = (f: string, v: string) => writeFileSync(join(dir, f), v);
  const lines = (...rows: object[]) =>
    rows.map((r) => `${JSON.stringify({ ts, ...r })}\n`).join("");
  const budget = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).budget;
  const sets = () =>
    readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"run-ceiling-set"'))
      .map((l) => JSON.parse(l));
  const question = () =>
    readQuestions(dir)
      .filter((q) => q.blocks === CEILING_BLOCKS)
      .at(-1);
  const call = (method: string, body?: unknown, admin?: string, at = `${hub.url}/api/ceiling`) =>
    fetch(at, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...(admin ? { "x-parity-admin": admin } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const read = async () => (await call("GET")).json();

  beforeEach(async () => {
    tmp = makeTmpDir("hub-ceiling-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    write("migration.json", JSON.stringify({ phase: "fix", budget: { maxUsd: 20, fixRounds: 3 } }));
    // $21 spent by one finished dispatch.
    write(
      "events.jsonl",
      lines(
        { type: "agent-start", id: "d-1", agent: "fixer", source: "dispatch", maxBudgetUsd: 5 },
        { type: "agent-stop", id: "d-1", agent: "fixer", sessionId: "s-1", source: "dispatch" },
      ),
    );
    write(
      "llm-usage.jsonl",
      lines({
        kind: "agent",
        agent: "fixer",
        dispatchId: "d-1",
        sessionId: "s-1",
        outcome: "ok",
        costUsd: 21,
      }),
    );
    hub = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      adminToken: ADMIN,
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    open.push(hub);
  });
  afterEach(async () => {
    for (const h of open.splice(0).reverse()) await h.close();
    tmp.cleanup();
  });

  it("is read with the hub token, and reading writes nothing", async () => {
    admitDispatch(dir, { id: "d-2", maxBudgetUsd: 5 });
    answerQuestion(dir, question()?.id as string, "90", { by: "owner@example.com" });
    const log = readFileSync(join(dir, "events.jsonl"), "utf8");
    expect(await read()).toMatchObject({
      limitUsd: 20,
      reached: true,
      canSet: true,
      spend: { knownUsd: 21, floor: false, committedUsd: 21 },
    });
    expect(budget().maxUsd).toBe(20);
    expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toBe(log);
  });

  it("no ceiling still says what was spent", async () => {
    write("migration.json", JSON.stringify({ phase: "fix" }));
    expect(await read()).toMatchObject({ limitUsd: null, reached: false, spend: { knownUsd: 21 } });
  });

  it("a ledger or a state that cannot be read is said, never zero or no ceiling", async () => {
    write("llm-usage.jsonl", "not json\n");
    expect(await read()).toEqual({ unreadable: "llm-usage.jsonl", canSet: true });
    write("llm-usage.jsonl", "");
    write("migration.json", "{");
    expect(await read()).toEqual({ unreadable: "migration.json", canSet: true });
    expect((await call("POST", { maxUsd: "80" }, ADMIN)).status).toBe(409);
    expect(readFileSync(join(dir, "migration.json"), "utf8")).toBe("{");
  });

  it("a torn ledger line makes the spend a floor", async () => {
    write("llm-usage.jsonl", `${readFileSync(join(dir, "llm-usage.jsonl"), "utf8")}{"kind":`);
    expect(await read()).toMatchObject({ spend: { knownUsd: 21, floor: true } });
  });

  it("only the admin changes it, and only to an amount", async () => {
    expect((await call("POST", { maxUsd: "80" })).status).toBe(403);
    expect((await call("POST", { maxUsd: "80" }, "wrong")).status).toBe(403);
    for (const bad of [undefined, "", null, "0", "-5", "1.000", "eighty", {}])
      expect((await call("POST", { maxUsd: bad }, ADMIN)).status, String(bad)).toBe(400);
    expect((await call("POST", null, ADMIN)).status).toBe(400);
    expect(budget()).toEqual({ maxUsd: 20, fixRounds: 3 });
    expect(sets()).toEqual([]);
  });

  it("above the spend: written with who did it, and the open question is settled", async () => {
    expect(admitDispatch(dir, { id: "d-2", maxBudgetUsd: 5 })).not.toBeNull();
    expect(question()?.status).toBe("open");
    const r = await call("POST", { maxUsd: "US$ 80,50" }, ADMIN);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ from: 20, limitUsd: 80.5, reached: false });
    expect(budget()).toEqual({ maxUsd: 80.5, fixRounds: 3 });
    expect(sets()).toMatchObject([{ maxUsd: 80.5, from: 20, by: "hub admin token" }]);
    expect(question()).toMatchObject({ status: "answered", answer: "resumed", by: "run-ceiling" });
  });

  it("below the spend: accepted, and the open question stays open", async () => {
    admitDispatch(dir, { id: "d-2", maxBudgetUsd: 5 });
    const r = await call("POST", { maxUsd: "10" }, ADMIN);
    expect(await r.json()).toMatchObject({ from: 20, limitUsd: 10, reached: true });
    expect(budget().maxUsd).toBe(10);
    expect(question()?.status).toBe("open");
  });

  it("an answer not applied yet does not come back over a later change", async () => {
    admitDispatch(dir, { id: "d-2", maxBudgetUsd: 5 });
    answerQuestion(dir, question()?.id as string, "90", { by: "owner@example.com" });
    const r = await call("POST", { maxUsd: "50" }, ADMIN);
    expect(await r.json()).toMatchObject({ from: 90, limitUsd: 50 });
    expect(readCeiling(dir)?.limitUsd).toBe(50);
    expect(sets().map((e) => e.maxUsd)).toEqual([90, 50]);
  });

  it("through another hub it is read and not changed", async () => {
    const central = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      adminToken: ADMIN,
      migrations: [{ id: "far", url: `${hub.url}/m/alpha`, token: TOKEN }],
      settingsFile: join(tmp.path, "central-settings.json"),
    });
    open.push(central);
    const at = `${central.url}/m/far/api/ceiling`;
    expect(await (await call("GET", undefined, undefined, at)).json()).toMatchObject({
      limitUsd: 20,
      canSet: false,
    });
    expect((await call("POST", { maxUsd: "80" }, ADMIN, at)).status).toBe(404);
    expect(budget().maxUsd).toBe(20);
  });

  it("signed in, a member is refused and the event names the admin who changed it", async () => {
    const studio = await fakeStudio();
    open.push(studio);
    const signed = await startHub({
      port: 0,
      token: TOKEN,
      adminToken: ADMIN,
      uiDir: "",
      migrations: [{ id: "alpha", dir, orgId: "org_example" }],
      chatDir: join(tmp.path, "chat"),
      chatStateFile: join(tmp.path, "chat.json"),
      notifyFile: join(tmp.path, "notified.json"),
      draftsDir: join(tmp.path, "drafts"),
      settingsFile: join(tmp.path, "signed-settings.json"),
      configPath: join(tmp.path, "hub.json"),
      accountsDir: join(tmp.path, "accounts"),
      credentialsKeyFile: join(tmp.path, "credentials.key"),
      signIn: { org: "org_example", studioUrl: studio.url, stateFile: join(tmp.path, "s.json") },
    });
    open.push(signed);
    const as = async (role: string, sub: string) => {
      studio.user = { ...studio.user, sub, email: `${sub}@example.com` };
      studio.orgs = [{ id: "org_example", slug: "acme", name: "Acme", role }];
      const b = new Browser(signed.url);
      await b.signIn();
      return b;
    };
    const member = await as("user", "bia");
    expect(await (await member.go("/api/ceiling")).json()).toMatchObject({
      limitUsd: 20,
      canSet: false,
    });
    expect((await member.write("/api/ceiling", "POST", { maxUsd: "80" })).status).toBe(403);
    expect(budget().maxUsd).toBe(20);
    const admin = await as("admin", "ana");
    expect((await admin.write("/api/ceiling", "POST", { maxUsd: "80" })).status).toBe(200);
    expect(sets()).toMatchObject([{ maxUsd: 80, from: 20, by: "ana@example.com" }]);
  });
});

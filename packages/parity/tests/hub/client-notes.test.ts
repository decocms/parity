import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENT_NOTE, runClientNotes } from "../../src/hub/client-notes.ts";
import { readEvents } from "../../src/hub/data.ts";
import { alertsFor } from "../../src/hub/notify.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let t: ReturnType<typeof makeTmpDir>;
let dir: string;

function put(path: string, body: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
}
function setState(over: Record<string, unknown> = {}) {
  put(join(dir, "migration.json"), {
    phase: "client-notes",
    autonomy: {
      mode: "autonomous",
      confirmedAt: "2026-12-30T10:00:00.000Z",
      decisions: "delegated",
    },
    board: { destination: "studio" },
    ...over,
  });
}
function setPlan(cards: boolean) {
  put(join(dir, "migration-plan.json"), {
    url: "https://shop.example.com",
    source: { kind: "deco-fresh", label: "deco", dir: null, notes: [] },
    target: { name: "tanstack-deco" },
    pages: [
      {
        path: "/",
        kind: "home",
        status: "pending",
        ...(cards ? { boardItemId: "card-home" } : {}),
      },
      {
        path: "/about",
        kind: "other",
        status: "pending",
        ...(cards ? { boardItemId: "card-about" } : {}),
      },
      { path: "/old", kind: "other", status: "pending" },
    ],
    components: [],
  });
}
const NOTE_A = "The product card should match the store-b site, not store-a";
const NOTE_B = "Can the banner be taller?";
const notes = (...bodies: string[]) => ({
  notes: bodies.map((body, i) => ({
    path: i ? "/about" : "/",
    boardItemId: i ? "card-about" : "card-home",
    commentId: `c-${i + 1}`,
    body,
    createdAt: "2026-12-30T12:00:00.000Z",
  })),
});
/** A scripted `parity`: what `plan notes --json` prints, or a refusal. */
const parity = (out: unknown, exit = 0, err = "") =>
  vi.fn(async (_args: string[], _signal: AbortSignal) => ({
    exit,
    out: typeof out === "string" ? out : JSON.stringify(out),
    err,
  }));
const ends = () => readEvents(dir).filter((e) => e.type === "client-notes-end");

beforeEach(() => {
  t = makeTmpDir("parity-client-notes-");
  dir = join(t.path, ".parity");
  setState();
  setPlan(true);
});
afterEach(() => t.cleanup());

describe("runClientNotes", () => {
  it("parks one judgement question per note, changes no plan row, and says nothing was posted", async () => {
    const p = parity(notes(NOTE_A, NOTE_B));
    const out = await runClientNotes({ dir }, { parity: p });
    expect(p).toHaveBeenCalledTimes(1);
    expect(p.mock.calls[0]?.[0]).toEqual(["plan", "notes", "--dir", dir, "--json"]);
    // Never `--post`: nothing reaches the client's board.
    expect(p.mock.calls.flatMap((c) => c[0])).not.toContain("--post");
    expect(out).toMatchObject({ status: "read", cards: 2, notes: 2, known: 0, posted: false });
    const qs = readQuestions(dir);
    expect(qs).toHaveLength(2);
    // A delegated contract does not decide a client's request: still a question, for the owner.
    for (const q of qs) {
      expect(q.kind).toBe("judgement");
      expect(q.status).toBe("open");
      expect(q.blocks?.startsWith(CLIENT_NOTE)).toBe(true);
    }
    expect(qs[0]?.question).toContain(NOTE_A);
    expect(qs[0]?.page).toBe("/");
    expect(qs[1]?.question).toContain(NOTE_B);
    expect(out.status === "read" && out.asked).toEqual(qs.map((q) => q.id));
    expect(out.status === "read" && out.reason).toMatch(/acknowledgement was not posted/);
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
    expect(plan.pages.map((p: { status: string }) => p.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
  });

  it("keeps the note's words out of the event log and the webhook", async () => {
    await runClientNotes({ dir }, { parity: parity(notes(NOTE_A)) });
    const log = readFileSync(join(dir, "events.jsonl"), "utf8");
    expect(log).toContain("client-notes-end");
    expect(log).not.toContain("store-b");
    const qs = readQuestions(dir);
    expect(qs).toHaveLength(1);
    const sent = alertsFor(
      [{ id: "m", name: "M", questions: qs, runState: null }],
      { questions: [], status: {} },
      () => null,
    );
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0]).not.toContain("store-b");
    expect(sent.messages[0]).toContain("comentário do cliente");
  });

  it("never asks about a note twice, answered or not", async () => {
    await runClientNotes({ dir }, { parity: parity(notes(NOTE_A)) });
    const [first] = readQuestions(dir);
    answerQuestion(dir, first?.id as string, "keep");
    const out = await runClientNotes({ dir }, { parity: parity(notes(NOTE_A, NOTE_B)) });
    expect(out).toMatchObject({ status: "read", notes: 2, known: 1 });
    const qs = readQuestions(dir);
    expect(qs).toHaveLength(2);
    expect(qs[1]?.question).toContain(NOTE_B);
    const again = await runClientNotes({ dir }, { parity: parity(notes(NOTE_A, NOTE_B)) });
    expect(again).toMatchObject({ status: "read", asked: [], known: 2 });
    expect(readQuestions(dir)).toHaveLength(2);
  });

  it("no note on the cards read is said with the count of cards, never as nothing read", async () => {
    const out = await runClientNotes({ dir }, { parity: parity({ notes: [] }) });
    expect(out).toMatchObject({ status: "read", cards: 2, notes: 0, asked: [] });
    expect(out.status === "read" && out.reason).toMatch(/2 card\(s\) read: no open note/);
    expect(readQuestions(dir)).toEqual([]);
  });

  it("an output it cannot read fails, instead of reading as a client with nothing to say", async () => {
    const out = await runClientNotes({ dir }, { parity: parity("Client notes (2)\n  /") });
    expect(out.status).toBe("failed");
    expect(readQuestions(dir)).toEqual([]);
  });

  it("is skipped, with no read, when the board is not Studio or no page has a card", async () => {
    const p = parity(notes(NOTE_A));
    setState({ board: { destination: "terminal" } });
    expect(await runClientNotes({ dir }, { parity: p })).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("not studio"),
    });
    setState();
    setPlan(false);
    expect(await runClientNotes({ dir }, { parity: p })).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("no page of the plan has a card"),
    });
    expect(p).not.toHaveBeenCalled();
    expect(ends().map((e) => e.status)).toEqual(["skipped", "skipped"]);
  });

  it("Studio refusing the read is one question; retry reads again, skip skips", async () => {
    const refused = parity("", 1, "Studio not configured — run the login.");
    const out = await runClientNotes({ dir }, { parity: refused });
    expect(out).toMatchObject({ status: "waiting", questionId: expect.any(String) });
    expect(readQuestions(dir)).toHaveLength(1);
    expect(readQuestions(dir)[0]).toMatchObject({
      kind: "hard-stop",
      blocks: "client-notes: studio",
    });
    // While it is open, nothing is read again, and no second question is parked.
    expect(await runClientNotes({ dir }, { parity: refused })).toMatchObject({ status: "waiting" });
    expect(refused).toHaveBeenCalledTimes(1);
    expect(readQuestions(dir)).toHaveLength(1);
    const id = (out as { questionId: string }).questionId;
    answerQuestion(dir, id, "retry");
    expect(await runClientNotes({ dir }, { parity: parity(notes(NOTE_A)) })).toMatchObject({
      status: "read",
      notes: 1,
    });
    const again = await runClientNotes({ dir }, { parity: refused });
    const id2 = (again as { questionId: string }).questionId;
    expect(id2).not.toBe(id);
    answerQuestion(dir, id2, "skip");
    expect(await runClientNotes({ dir }, { parity: refused })).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining('answered "skip"'),
    });
  });

  it("does not run before the owner confirmed the contract", async () => {
    setState({ autonomy: {} });
    const p = parity(notes(NOTE_A));
    expect((await runClientNotes({ dir }, { parity: p })).status).toBe("failed");
    expect(p).not.toHaveBeenCalled();
  });
});

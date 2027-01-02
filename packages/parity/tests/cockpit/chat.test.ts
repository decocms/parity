import { describe, expect, it } from "vitest";
import { type Conversation, turns, withNewest, withOlder } from "../../../cockpit/src/lib/chat.ts";
import type { ChatItem, SessionChat } from "../../src/hub/chat.ts";

const item = (id: string, kind: ChatItem["kind"] = "assistant", callId?: string): ChatItem => ({
  id,
  ts: "t",
  kind,
  text: id,
  ...(callId ? { callId } : {}),
});
const page = (items: ChatItem[], over: Partial<SessionChat> = {}): SessionChat => ({
  path: "/p/s1.jsonl",
  items,
  truncated: true,
  older: "10:s1:t",
  models: [],
  ...over,
});
const ids = (c: Conversation) => c.items.map((i) => i.id);
const rows = (items: ChatItem[], breaks?: Set<string>) =>
  turns(items, breaks).map((t) =>
    t.kind === "said"
      ? t.item.id
      : t.rows.map((r) => (r.meta ? r.key : `${r.call?.id ?? "-"}>${r.result?.id ?? "-"}`)),
  );

describe("a call and its result are one row", () => {
  it("by id, never by position: parallel, not answered yet, answered with no call, an error", () => {
    const items = [
      item("c1", "tool", "a"),
      item("c2", "tool", "b"),
      item("c3", "tool", "c"),
      item("e2", "error", "b"),
      item("r1", "result", "a"),
      item("r0", "result", "z"),
    ];
    expect(rows(items)).toEqual([["c1>r1", "c2>e2", "c3>-", "->r0"]]);
  });
  it("across what was said in between, which leaves no empty group behind", () => {
    expect(rows([item("c1", "tool", "a"), item("hi"), item("r1", "result", "a")])).toEqual([
      ["c1>r1"],
      "hi",
    ]);
  });
  it("lines with no id pair with nothing", () => {
    expect(rows([item("c1", "tool"), item("e1", "error")])).toEqual([["c1>-", "->e1"]]);
  });
});

describe("pages of a conversation", () => {
  it("a new page adds what is new and keeps the older ones, with their cursor", () => {
    let c = withNewest(null, page([item("3"), item("4")]));
    c = withOlder(c, page([item("1"), item("2")], { older: null, truncated: false }), "10:s1:t");
    c = withNewest(c, page([item("4"), item("5")], { older: "20:s1:t" }));
    expect(ids(c)).toEqual(["1", "2", "3", "4", "5"]);
    expect(c.older).toBeNull();
  });
  it("starts over instead of hiding a gap: nothing in common, or another transcript", () => {
    const owner = (id: string) => ({ ...item(id, "user"), owner: { delivered: true } });
    const c = withNewest(null, page([item("1"), owner("o")]));
    expect(ids(withNewest(c, page([owner("o"), item("9")])))).toEqual(["o", "9"]);
    expect(ids(withNewest(c, page([item("1"), item("2")], { path: "/p/s2.jsonl" })))).toEqual([
      "1",
      "2",
    ]);
    expect(withNewest(c, page([item("1"), item("2")], { path: "/p/s2.jsonl" })).older).toBe(
      "10:s1:t",
    );
  });
  it("drops an older page that answers a cursor no longer in use", () => {
    const c = withNewest(null, page([item("3")]));
    expect(withOlder(c, page([item("1")]), "99:s1:t")).toBe(c);
  });
  it("an older page changes no group already on screen, not even when it brings the call of its first result", () => {
    const c = withNewest(null, page([item("r1", "result", "a"), item("c2", "tool", "b")]));
    const [before] = turns(c.items, c.breaks);
    const next = withOlder(c, page([item("c1", "tool", "a")]), "10:s1:t");
    const after = turns(next.items, next.breaks);
    expect(after).toHaveLength(2);
    expect(before).toMatchObject({ key: "r1" });
    expect(after[1]).toMatchObject({ key: "r1" });
    expect(rows(next.items, new Set(next.breaks))).toEqual([["c1>r1"], ["c2>-"]]);
  });
});

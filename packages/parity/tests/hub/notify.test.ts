import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { alertsFor, startNotifier, type Watched } from "../../src/hub/notify.ts";

const link = (id: string) => `https://hub.example/m/${id}/`;
const m = (questions: Watched["questions"], status = "running"): Watched => ({
  id: "lookbook",
  name: "Lookbook",
  questions,
  runState: { status, reason: status === "stopped" ? "loop died" : undefined },
});

describe("alertsFor", () => {
  it("announces each open question once, with its link and what it blocks", () => {
    const q = [{ id: "q-parity-13", question: "FAQ block changed upstream: port it?", kind: "hard-stop", blocks: "go-live" }];
    const first = alertsFor([m(q)], { questions: [], status: {} }, link);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]).toContain("1 pergunta precisa de você");
    expect(first.messages[0]).toContain("[bloqueia] FAQ block changed upstream");
    expect(first.messages[0]).toContain("trava: go-live");
    expect(first.messages[0]).toContain("https://hub.example/m/lookbook/");
    expect(alertsFor([m(q)], first.next, link).messages).toEqual([]);
  });
  it("an answered question is forgotten; a stop is announced on the transition only", () => {
    const s1 = alertsFor([m([{ id: "q-1" }])], { questions: [], status: {} }, link).next;
    const s2 = alertsFor([m([], "stopped")], s1, link);
    expect(s2.next.questions).toEqual([]);
    expect(s2.messages).toHaveLength(1);
    expect(s2.messages[0]).toContain("a migração parou (loop died)");
    expect(alertsFor([m([], "stopped")], s2.next, link).messages).toEqual([]);
  });
  it("the first poll of a stopped run does not announce a transition it never saw", () => {
    expect(alertsFor([m([], "stopped")], { questions: [], status: {} }, link).messages).toEqual([]);
  });
});

describe("startNotifier", () => {
  it("posts Slack- and Discord-shaped bodies and remembers only what landed", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "notify-")), "sent.json");
    const bodies: string[] = [];
    let ok = false;
    const run = async () =>
      new Promise<void>((done) => {
        const stop = startNotifier({
          url: "https://hooks.example/x",
          file,
          link,
          poll: async () => [m([{ id: "q-1", question: "Deploy?" }])],
          post: async (_u, b) => {
            bodies.push(b);
            setTimeout(() => {
              stop();
              done();
            }, 5);
            return ok;
          },
        });
      });
    await run(); // webhook down: nothing remembered
    ok = true;
    await run(); // retried, then remembered
    expect(bodies).toHaveLength(2);
    const body = JSON.parse(bodies[1] as string);
    expect(body.text).toContain("Deploy?");
    expect(body.content).toBe(body.text);
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.parse(readFileSync(file, "utf8")).questions).toEqual(["lookbook:q-1"]);
  });
});

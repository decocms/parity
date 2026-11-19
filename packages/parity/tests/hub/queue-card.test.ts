import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { componentCard } from "../../src/hub/card.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("queue cards open on the board", () => {
  it("a queue card that is not a plan component resolves by title or id, with its agents", () => {
    const tmp = makeTmpDir("queue-card");
    const dir = tmp.path;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration-plan.json"), JSON.stringify({ url: "https://shop.example/", pages: [], components: [] }));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ queue: [{ id: "B01", title: "dependencies + scripts", status: "in_review", severity: "high", pr: "55", reason: "partial" }] }),
    );
    const now = Date.parse("2026-01-01T01:00:00Z");
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:30:00Z", type: "agent-start", agent: "parity:reviewer", id: "t1", card: "B01" })}\n`,
    );
    const byTitle = componentCard(dir, join(dir, "out"), "dependencies + scripts", now);
    expect(byTitle).toMatchObject({ name: "dependencies + scripts", status: "in_review", scope: "card" });
    expect(byTitle?.activeAgents).toEqual([{ agent: "parity:reviewer", since: "2026-01-01T00:30:00Z", ageMin: 30 }]);
    expect(byTitle?.related[0]?.detail).toContain("PR #55");
    expect(componentCard(dir, join(dir, "out"), "B01", now)?.name).toBe("dependencies + scripts");
    expect(componentCard(dir, join(dir, "out"), "nothing", now)).toBeNull();
    tmp.cleanup();
  });
});

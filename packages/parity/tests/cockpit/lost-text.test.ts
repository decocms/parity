import { describe, expect, it } from "vitest";
import { lostText, unpublishedText } from "../../../cockpit/src/lib/time.ts";

describe("what the screen says about a lost agent and its unpublished work", () => {
  it("names the recorded halt, says when it resumes, and only says 'perdido' when nothing was recorded", () => {
    expect(lostText(undefined)).toBe("perdido (sessão encerrada)");
    expect(lostText({ reason: "usage-limit", since: "2026-12-18T10:00:00Z" })).toBe(
      "parado: limite de gasto da org · ainda parado",
    );
    expect(lostText({ reason: "waiting-owner", since: "2026-12-18T10:00:00Z" })).toMatch(
      /^esperando o owner/,
    );
    expect(
      lostText({
        reason: "usage-limit",
        since: "2026-12-18T10:00:00Z",
        resetAt: "2026-12-18T14:30:00Z",
      }),
    ).toMatch(/deve voltar às \d{2}:\d{2}$/);
    expect(
      lostText({
        reason: "usage-limit",
        since: "2026-12-18T10:00:00Z",
        resumedAt: "2026-12-18T14:30:00Z",
      }),
    ).toMatch(/o loop retomou às \d{2}:\d{2}$/);
    expect(lostText({ reason: "something-new", since: "2026-12-18T10:00:00Z" })).toMatch(
      /^parado: something-new/,
    );
  });

  it("says N local commits not sent, with the branch, and uncommitted files", () => {
    expect(unpublishedText({ worktree: "w", branch: "port/header", ahead: 3, dirty: 0 })).toBe(
      "3 commits locais não enviados (branch port/header)",
    );
    expect(unpublishedText({ worktree: "w", branch: "port/header", ahead: 1, dirty: 2 })).toBe(
      "1 commit local não enviado (branch port/header) · 2 arquivos não commitados",
    );
    expect(unpublishedText({ worktree: "w", branch: null, ahead: 0, dirty: 1 })).toBe(
      "1 arquivo não commitado (branch sem branch)",
    );
  });
});

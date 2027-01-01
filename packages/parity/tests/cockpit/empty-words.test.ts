import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EMPTY, runNow } from "../../../cockpit/src/lib/empty-words.ts";
import type { HubEvent } from "../../../cockpit/src/lib/hub.ts";

const ev = (ts: string, type: string, extra: Record<string, unknown> = {}): HubEvent =>
  ({ ts: `2027-01-01T${ts}.000Z`, type, ...extra }) as HubEvent;

describe("an empty screen says the step the run is on now", () => {
  const log = [
    ev("01:51:21", "run-step-start", { step: "inventory" }),
    ev("01:53:32", "inventory-end", { status: "complete" }),
    ev("01:53:32", "run-step-start", { step: "plan" }),
    ev("02:32:01", "plan-end", { status: "planned" }),
    ev("02:32:01", "run-step-start", { step: "golden" }),
  ];

  it("the step running, by the overview's name", () => {
    expect(runNow(log, true)).toBe("A migração agora: Gravação da loja atual.");
  });

  it("with the run stopped, the last step that moved; with nothing, that it has not begun", () => {
    expect(runNow(log.slice(0, 4), false)).toBe("Último passo da migração: Plano das páginas.");
    expect(runNow([], false)).toBe("A migração ainda não começou.");
  });
});

describe("the advice is what the hub does, not a command to run by hand", () => {
  it("Lado a lado never asks for `bun run dev`, here or in the bundle's strings", () => {
    const strings = readFileSync(join(__dirname, "../../../cockpit/src/lib/strings.ts"), "utf8");
    expect(strings).not.toMatch(/bun run dev/);
    expect(`${EMPTY.side} ${EMPTY.sideStopped}`).not.toMatch(/bun run dev|npm run|parity plan/);
    expect(EMPTY.side).toMatch(/O hub faz as prévias sozinho/);
  });

  it("each empty screen says what will appear and after which step", () => {
    expect(EMPTY.board).toMatch(/um card por componente/);
    expect(EMPTY.board).toMatch(/depois do plano/);
    expect(EMPTY.openCards).toMatch(/quando as páginas começarem a ser portadas/);
  });
});

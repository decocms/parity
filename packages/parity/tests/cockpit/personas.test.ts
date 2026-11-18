import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PERSONAS, personaTip } from "../../../cockpit/src/lib/personas.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const agents = readdirSync(resolve(root, "agents")).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, ""));

describe("agent personas", () => {
  it("floor: the scan found the agents", () => expect(agents.length).toBeGreaterThanOrEqual(21));

  it.each(agents)("%s has a persona and a drawn face", (a) => {
    expect(PERSONAS[a], `add ${a} to packages/cockpit/src/lib/personas.ts and run scripts/gen-avatars.ts`).toBeDefined();
    expect(existsSync(resolve(root, "packages/cockpit/src/assets/agents", `${a}.svg`))).toBe(true);
  });

  it("the orchestrator is in the cast, names are unique", () => {
    expect(PERSONAS.orchestrator?.name).toBe("Maestra Olga");
    const names = Object.values(PERSONAS).map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("tooltip names the persona; unknown types fall back to the bare key", () => {
    expect(personaTip("parity:fixer", "R9-A")).toBe("Fátima Fix · fixer — corrige os cards · agora: R9-A");
    expect(personaTip("mystery")).toBe("mystery");
  });
});

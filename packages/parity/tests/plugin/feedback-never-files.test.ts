import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Filing into a public tracker is the owner's act. `parity feedback file --repo` must not be a step
// any phase, agent or command tells the run to take: the round produces drafts only.
const root = resolve(__dirname, "..", "..", "..", "..");
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".md") ? [p] : [];
  });

describe("plugin files never pass --repo to `parity feedback file`", () => {
  const files = ["skills", "agents", "commands"].flatMap((d) => walk(join(root, d)));
  it("scans a real set of files", () => expect(files.length).toBeGreaterThan(50));
  it("no `feedback file` line carries --repo", () => {
    const offences = files.filter((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .some((l) => /feedback\s+file/.test(l) && /--repo/.test(l)),
    );
    expect(offences).toEqual([]);
  });
});

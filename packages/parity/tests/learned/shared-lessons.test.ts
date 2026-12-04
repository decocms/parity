import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lessonListCommand } from "../../src/commands/lesson.ts";
import { addLesson, withdrawEvidence } from "../../src/learned/lessons.ts";
import { lessonsHome, migrationOrigin } from "../../src/learned/shared-home.ts";
import {
  draftKnowledge,
  mergedLessons,
  promoteLessons,
  scrub,
} from "../../src/learned/shared-lessons.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const RUN = "2026-01-01T10-00-00-000Z";
const cue = "the minicart drawer renders empty after hydration";
const action = "read the cart from the server loader, not from a client effect";
const stack = { source: { kind: "vtex-io" }, target: { name: "tanstack-deco" } };

/** A target checkout with `.parity/migration.json`; returns its `.parity` dir. */
function migration(root: string, name: string, extra: object = {}): string {
  const dir = join(root, name, ".parity");
  mkdirSync(dir, { recursive: true });
  const state = { ...stack, target: { ...stack.target, repo: `owner/${name}` }, ...extra };
  writeFileSync(join(dir, "migration.json"), JSON.stringify(state));
  return dir;
}

describe("shared lessons (#803)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let home: string;
  let a: string;
  let b: string;
  beforeEach(() => {
    tmp = makeTmpDir("parity-shared-lessons-");
    home = join(tmp.path, "home");
    a = migration(tmp.path, "a");
    b = migration(tmp.path, "b");
    vi.stubEnv("PARITY_LESSONS_HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    tmp.cleanup();
  });

  it("a lesson promoted from A shows in B's list with A's origin", () => {
    addLesson(a, { cue, action, evidence: [`${RUN}:component:Minicart`] });
    const r = promoteLessons(a);
    expect(r).toMatchObject({ ok: true, added: 1, rows: 1 });
    expect(readdirSync(join(home, "lessons"))).toEqual(["vtex-io__tanstack-deco.json"]);

    const listed = mergedLessons(b);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ cue, from: `shared:${migrationOrigin(a)}` });
    // A does not read its own lesson twice.
    expect(mergedLessons(a).map((l) => l.from)).toEqual(["local"]);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    lessonListCommand({ dir: b, json: true });
    const json = JSON.parse(String(log.mock.calls[0]?.[0]));
    log.mockRestore();
    expect(json.map((l: { from: string }) => l.from)).toEqual([`shared:${migrationOrigin(a)}`]);
  });

  it("the origin is a hash, not the repo or a host", () => {
    expect(migrationOrigin(a)).toMatch(/^m-[0-9a-f]{10}$/);
    expect(migrationOrigin(a)).not.toBe(migrationOrigin(b));
  });

  it("promote dedupes by normalised cue + action and unions evidence; reruns are idempotent", () => {
    addLesson(a, { cue, action, evidence: [`${RUN}:component:Minicart`] });
    addLesson(b, {
      cue: `  ${cue.toUpperCase()}.`,
      action,
      evidence: [`${RUN}:component:Minicart`],
    });
    promoteLessons(a);
    expect(promoteLessons(b)).toMatchObject({ ok: true, added: 0, merged: 1, rows: 1 });
    expect(promoteLessons(b)).toMatchObject({ ok: true, added: 0, merged: 0, rows: 0 });
    const file = JSON.parse(
      readFileSync(join(home, "lessons", "vtex-io__tanstack-deco.json"), "utf8"),
    );
    expect(file.lessons).toHaveLength(1);
    // Same run:ref, different migrations: two rows, one per origin.
    expect(file.lessons[0].evidence.map((e: { origin: string }) => e.origin).sort()).toEqual(
      [migrationOrigin(a), migrationOrigin(b)].sort(),
    );
  });

  it("withdraw in A retires the shared lesson A proved, and never touches B's rows", () => {
    addLesson(a, { cue, action, evidence: [`${RUN}:dom-structure:/::desktop`] });
    addLesson(a, {
      cue: "a sort control does nothing",
      action: "wire the sort param",
      evidence: [`${RUN}:dom-structure:/::desktop`],
    });
    addLesson(b, {
      cue: "a sort control does nothing",
      action: "wire the sort param",
      evidence: [`${RUN}:dom-structure:/::desktop`],
    });
    promoteLessons(a);
    promoteLessons(b);

    const r = withdrawEvidence(a, "dom-structure:/::desktop", "accepted as-is");
    // Both of A's local lessons retire; in the shared file only the one A alone proved does.
    expect(r.retired).toEqual(["l-1", "l-2", "shared:l-1"]);
    const shared = mergedLessons(b, true).filter((l) => l.from !== "local");
    expect(shared.map((l) => [l.id, l.status])).toEqual([["l-1", "retired"]]);
    // Shared l-2 keeps B's live row, so it stays active (B's list hides it behind its local copy).
    const file = JSON.parse(
      readFileSync(join(home, "lessons", "vtex-io__tanstack-deco.json"), "utf8"),
    );
    expect(file.lessons.map((l: { status: string }) => l.status)).toEqual(["retired", "active"]);
  });

  it("draft-knowledge counts origins, drops evidence, and strips a URL, host and email planted in a cue", () => {
    const planted =
      "checkout at https://shop.example.com/cart?x=1 and www.example.org breaks; ask ops@example.com on store.example.com.br";
    addLesson(a, {
      cue: planted,
      action: "use the Acme Header.tsx loader",
      evidence: [`${RUN}:secret-ref`],
    });
    addLesson(b, {
      cue: planted,
      action: "use the Acme Header.tsx loader",
      evidence: [`${RUN}:secret-ref`],
    });
    addLesson(a, { cue: "seen once", action: "only one migration", evidence: [`${RUN}:x`] });
    promoteLessons(a);
    promoteLessons(b);

    const r = draftKnowledge(a, { min: 2, redact: ["acme"] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.count).toBe(1);
    expect(r.markdown).toContain("seen in 2 migrations");
    expect(r.markdown).toContain("Header.tsx");
    expect(r.markdown).toContain("<client>");
    for (const leak of ["example", "https://", "@", "secret-ref", RUN, "Acme", "seen once", "m-"]) {
      expect(r.markdown).not.toContain(leak);
    }
    expect(draftKnowledge(a, { min: 3 })).toMatchObject({ ok: true, count: 0 });
  });

  it("scrub keeps file names and framework words", () => {
    expect(scrub("React reads migration.json in Header.tsx")).toBe(
      "React reads migration.json in Header.tsx",
    );
  });
});

describe("no shared home", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-no-home-");
    vi.stubEnv("PARITY_LESSONS_HOME", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    tmp.cleanup();
  });

  it("promote, list and withdraw write nothing outside .parity/", () => {
    const dir = migration(tmp.path, "a");
    addLesson(dir, { cue, action, evidence: [`${RUN}:x`] });
    expect(lessonsHome(dir)).toBeNull();
    expect(promoteLessons(dir)).toEqual({ ok: false, reason: "no-home" });
    expect(mergedLessons(dir).map((l) => l.from)).toEqual(["local"]);
    expect(withdrawEvidence(dir, "x", "r").retired).toEqual(["l-1"]);
    expect(draftKnowledge(dir, { min: 1 })).toEqual({ ok: false, reason: "no-home" });
    // Floor first: the walk must have seen the migration dir, or "nothing else" is vacuous.
    const top = readdirSync(tmp.path);
    expect(top).toEqual(["a"]);
    expect(readdirSync(join(tmp.path, "a"))).toEqual([".parity"]);
  });

  it("reads lessonsHome from .parityrc.json beside .parity/, relative to it", () => {
    const dir = migration(tmp.path, "a");
    writeFileSync(
      join(tmp.path, "a", ".parityrc.json"),
      JSON.stringify({ lessonsHome: "../shared" }),
    );
    expect(lessonsHome(dir)).toBe(join(tmp.path, "shared"));
  });
});

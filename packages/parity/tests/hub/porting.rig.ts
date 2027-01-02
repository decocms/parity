import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Merger } from "../../src/hub/auto-merge.ts";
import { type ComponentShotTask, recordComponentShots } from "../../src/hub/component-shot.ts";
import { type DispatchInput, dispatch } from "../../src/hub/dispatch.ts";
import { type PortingGitHub, runPorting } from "../../src/hub/porting.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { loadPlan } from "../../src/migrate/plan.ts";
import { INIT, fakeSdk, git, rig, success } from "./dispatch.rig.ts";

export type Porter = (o: { cwd: string; prompt: string; component: string; file: string }) =>
  | string
  | SDKMessage
  | Promise<string>;
export const OK = 'PARITY_RESULT: {"ok": true, "provenance": "built", "notes": "ported"}';

/** Fails while `red` is in the tree, and writes its output like a real one. */
const BUILD =
  "test ! -e red || { echo Cannot resolve ./gone; exit 1; }; mkdir -p dist && echo x > dist/a.js";

/** Write, commit and push, as a porter is told to. */
export function commit(cwd: string, files: Record<string, string>, push = true): string {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, f)), { recursive: true });
    writeFileSync(join(cwd, f), body);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "port");
  if (push) git(cwd, "push", "-q", "origin", "HEAD");
  return OK;
}
export const good: Porter = ({ cwd, file, component }) => {
  commit(cwd, { [file]: `export const x = "${component}";\n` });
  return OK;
};

/** A home of three components and a header, a source repo, a real target clone and remote. Only the model is scripted. */
export function store(state: Record<string, unknown> = {}, o: { bench?: boolean } = {}) {
  const r = rig("trunk", "trunk");
  const source = join(r.path, "source");
  const put = (base: string, name: string, v: unknown) => {
    mkdirSync(dirname(join(base, name)), { recursive: true });
    writeFileSync(join(base, name), typeof v === "string" ? v : JSON.stringify(v));
  };
  put(source, "sections/Header.tsx", 'import Icon from "$store/components/Icon.tsx";\n');
  put(source, "sections/Hero.tsx", 'import Icon from "../components/Icon.tsx";\n');
  put(source, "sections/Shelf.tsx", 'import Card from "$store/sections/Card.tsx";\n');
  put(source, "sections/Card.tsx", "export interface Props { title: string }\n");
  put(source, "components/Icon.tsx", "export default () => null;\n");
  const row = (name: string, scope = "page", over: object = {}) => ({
    ...{ name, role: name, scope, origin: "both", status: "pending" },
    ...{ file: `sections/${name}.tsx`, selector: `.${name}`, ...over },
  });
  const plan = (
    over: object = {},
    rows = [row("Shelf"), row("Hero"), row("Card"), row("Header", "global")],
  ) =>
    put(r.dir, "migration-plan.json", {
      ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
      source: { kind: "deco-fresh", label: "x", dir: source, notes: [] },
      target: { name: "tanstack-deco" },
      pages: [
        { path: "/", kind: "home", status: "pending", components: ["Shelf", "Hero", "Card"] },
      ],
      components: rows,
      ...over,
    });
  /** Only these pending components, for a test that is not about the whole page: each one is seconds of real git. */
  const only = (...names: string[]) =>
    plan(
      { pages: [{ path: "/", kind: "home", status: "pending", components: names }] },
      names.map((n) => row(n)),
    );
  plan();
  put(r.dir, "migration.json", {
    ...{ phase: "porting", activeMilestone: "first" },
    source: {
      prodUrl: "https://shop.example.com",
      kind: "deco-fresh",
      repo: source,
      confirmed: "repo",
    },
    target: { repo: "acme/store", branch: "trunk" },
    autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z" },
    milestones: [{ id: "first", name: "First", pages: ["/"], flows: [] }],
    budget: { maxParallel: 2 },
    conventions: { packageManager: "bun", rules: ["no-inline-style"], gates: ["test ! -e broken"] },
    ...state,
  });
  put(r.work, "package.json", { name: "store", private: true, scripts: { build: BUILD } });
  // A target that has its bench route, as every one does once the step before the ports ran: `bench: false` has none.
  if (o.bench !== false) put(r.work, "src/routes/[__parity].bench.tsx", "export {};\n");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "package");
  git(r.work, "push", "-q", "origin", "trunk");

  const seen: Array<{ component: string; prompt: string; cwd: string }> = [];
  /** How many porters ran at once at most. */
  const load = { now: 0, max: 0 };
  const prs: Array<{
    pr: number;
    branch: string;
    title: string;
    body: string;
    state: "open" | "merged" | "closed";
    /** What GitHub says it holds; by default whatever its branch has when asked. */
    head?: string;
  }> = [];
  const tipOf = (branch: string) => {
    try {
      return git(r.remote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return "";
    }
  };
  const github: PortingGitHub = {
    find: async (branch) => {
      const p = prs.filter((x) => x.branch === branch).at(-1);
      return p ? { pr: p.pr, state: p.state, head: p.head ?? tipOf(branch) } : null;
    },
    open: async (p) => prs.push({ ...p, pr: prs.length + 1, state: "open" }),
  };
  /** Each port's picture, as the hub asked for it: the real record, with a preview and a browser that are scripted. */
  const shots: ComponentShotTask[] = [];
  const shoot = (dir: string, t: ComponentShotTask) => {
    shots.push(t);
    return recordComponentShots(dir, t, {
      repoDir: r.work,
      freeBytes: () => 2 ** 40,
      ensure: async (_, o) => ({ url: "http://127.0.0.1:1/", sha: o.sha, log: "", reused: true }),
      shoot: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), target: "component" }),
    });
  };
  const run = (
    porter: Porter,
    o: {
      signal?: AbortSignal;
      admits?: () => boolean;
      wrap?: (i: DispatchInput) => void;
      merger?: Merger;
    } = {},
  ) =>
    runPorting(
      { dir: r.dir, signal: o.signal },
      {
        ...{ github, repoDir: r.work, admits: o.admits ?? (() => true), pollMs: 20, shots: shoot },
        merger: o.merger,
        worker: localWorker({
          ...{ dir: r.dir, repoDir: r.work, pollMs: 20 },
          dispatch: async (i) => {
            const component = String(i.task?.component);
            const file = /^target_file: (.*)$/m.exec(i.prompt)?.[1] ?? "";
            seen.push({ component, prompt: i.prompt, cwd: i.cwd });
            load.max = Math.max(load.max, ++load.now);
            o.wrap?.(i);
            const sdk = fakeSdk(async function* () {
              yield INIT;
              const said = await porter({ cwd: i.cwd, prompt: i.prompt, component, file });
              yield typeof said === "string" ? success({ result: said }) : said;
            });
            return dispatch(i, sdk.deps).finally(() => load.now--);
          },
        }),
      },
    );
  return {
    ...{ ...r, source, plan, only, row, seen, load, prs, run, tipOf, shots },
    put: (name: string, v: unknown) => put(r.dir, name, v),
    status: () =>
      Object.fromEntries((loadPlan(r.dir)?.components ?? []).map((c) => [c.name, c.status])),
    ends: (step: string) => r.events("port-end").filter((e) => e.step === step),
    /** A file as the remote has it. */
    at: (branch: string, file: string) => {
      try {
        return git(r.remote, "show", `${branch}:${file}`);
      } catch {
        return null;
      }
    },
    batch: () => String(r.events("port-batch").at(-1)?.branch),
  };
}

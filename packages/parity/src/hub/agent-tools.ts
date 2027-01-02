/**
 * Typed tools for who ports and who fixes (#1225, pilot): PROBE, HEATMAP and DELIVER in place of the command lines
 * agents wrote hundreds of times a run. Off unless `agentTools` is true in migration.json; on, every second dispatch
 * gets them and the other works by the shell, and `parity tools` shows the two groups side by side.
 *
 * They run in the hub's process (or the worker's), not in the agent's shell. So an agent names a page of its task, an
 * element and a viewport, and nothing else: every address, folder, flag and branch is the hub's. The measurements are
 * this same CLI in a process of its own, without any of the hub's credentials, started and writing in a folder made
 * for that one call: what the agent can write is never where they start (a runtime reads its settings there) nor
 * where they write (a link planted there would lead the write out).
 *
 * `parity preview up` is no tool: it builds and runs what the agent wrote, and its command stays in the agent's shell.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { loadMilestones } from "../commands/milestones.ts";
import { ok as answer, fail } from "../mcp/rpc.ts";
import { inScope, resolveRoutesScope } from "../scope/routes.ts";
import { type Delivery, NotDelivered, deliver } from "./deliver.ts";
import { goldenDir } from "./page-loop-steps.ts";
import { redactSecrets } from "./redact.ts";
import { targetOf } from "./router-input.ts";
import { runProcess } from "./worker.ts";

type Sdk = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "createSdkMcpServer" | "tool">;

/** What a dispatch of the pilot is told: its group and, with tools, the only things they may measure. No path: it travels to a joined computer as it is. */
export type AgentTools =
  | { use: "shell" }
  | {
      use: "mcp";
      /** The task's preview and production, by origin. */
      cand: string;
      prodUrl: string;
      /** The pages of the task, with the visual target in force on each (null = none is set). */
      pages: Array<{ path: string; target: number | null }>;
      /** Production's selector of the component, from the plan. */
      selector?: string;
    };

/**
 * The group of one dispatch, or undefined when it is not in the pilot: the switch is off, or the hub gave it nothing
 * to measure on, and a group that had no preview would be compared with one that had.
 * `turn` is the component's (or page's) place in the plan plus its attempt: neighbours differ, and the second attempt
 * of one is in the other group. No counter: ports start in parallel, and would all read the same one.
 */
export function agentToolsFor(
  dir: string,
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  state: Record<string, any> | null | undefined,
  turn: number,
  o: { cand?: string | null; prodUrl?: string; pages: string[]; selector?: string | null },
): AgentTools | undefined {
  if (state?.agentTools !== true || !o.cand || !o.prodUrl || !o.pages.length) return undefined;
  if (turn % 2) return { use: "shell" };
  const { milestones } = loadMilestones(dir);
  return {
    ...{ use: "mcp", cand: o.cand, prodUrl: o.prodUrl },
    pages: o.pages.map((path) => ({ path, target: targetOf(milestones, state, path) })),
    ...(o.selector ? { selector: o.selector } : {}),
  };
}

const VIEWPORTS = ["mobile", "desktop"] as const;
const LIMIT_MS = 10 * 60_000;
/** One line: the value becomes one argument (`--select=<it>`), and no shell reads it. */
const selector = z
  .string()
  .min(1)
  .max(500)
  .regex(/^\P{Cc}+$/u, "one line");
const viewports = z.array(z.enum(VIEWPORTS)).min(1).max(2).optional();

export interface AgentServers {
  servers: Record<string, McpSdkServerConfigWithInstance>;
  /** Their full names, for the policy to grant: this dispatch's agent only, never its runner. */
  names: string[];
  close(): void;
}

export function agentServers(
  sdk: Sdk,
  o: {
    dir: string;
    tools: Extract<AgentTools, { use: "mcp" }>;
    delivery: Delivery | { off: string };
    /** What the command runs with: no credential in it. */
    env: NodeJS.ProcessEnv;
    /** The organization's tokens, taken out of every answer. */
    hide: <T>(v: T) => T;
    signal: AbortSignal;
    run?: typeof runProcess;
  },
): AgentServers {
  const { tools } = o;
  const run = o.run ?? runProcess;
  const made: string[] = [];
  // The SDK calls a handler from its own reading loop: without this the organization's GitHub scope could be lost
  // there, and git and gh would use the machine's login instead.
  const within = AsyncLocalStorage.snapshot();
  let last: Promise<unknown> = Promise.resolve();
  /** One at a time: each opens a browser on this machine, outside what the agent's own shell may use. */
  const one = (f: () => Promise<{ text: string; failed?: boolean }>) => {
    const mine = last.then(async () => {
      try {
        const r = await within(f);
        const text = redactSecrets(o.hide(r.text));
        return { ...(r.failed ? fail(text) : answer(text)) };
      } catch (e) {
        const said = redactSecrets(o.hide((e as Error).message));
        return { ...fail(`${e instanceof NotDelivered ? "refused" : "error"}: ${said}`) };
      }
    });
    last = mine;
    return mine;
  };

  /** The two sides of a page of this task, or why not. */
  const sides = (page: string) => {
    const at = tools.pages.find((p) => p.path === page);
    if (!at)
      throw new NotDelivered(
        `${page} is not a page of this task. Its pages: ${tools.pages
          .slice(0, 20)
          .map((p) => p.path)
          .join(", ")}`,
      );
    // Read each time: the owner may narrow the scope while an agent runs.
    const r = resolveRoutesScope(o.dir);
    if (r.state === "invalid") throw new NotDelivered(`${r.file} is invalid: ${r.reason}`);
    if (r.state === "valid" && !inScope(page, r.scope))
      throw new NotDelivered(`${page} is outside the migration's route scope`);
    const on = (base: string) => {
      const url = new URL(page, base);
      // A path such as `//other.example` is an address of its own.
      if (url.origin !== new URL(base).origin)
        throw new NotDelivered(`${page} is not a path of the site`);
      return url.href;
    };
    return { ...at, prod: on(tools.prodUrl), cand: on(tools.cand) };
  };

  const parity = async (args: (out: string) => string[]) => {
    const out = mkdtempSync(join(tmpdir(), "parity-tool-"));
    made.push(out);
    const argv = [process.execPath, ...process.execArgv, resolve(process.argv[1] ?? "")];
    const r = await run([...argv, ...args(out)], {
      cwd: out,
      env: { ...o.env, TMPDIR: out },
      signal: o.signal,
      timeoutMs: LIMIT_MS,
    });
    const text = r.out.trim();
    // Its first word is the answer (`short-output.ts`). Anything else did not answer, whatever the exit said.
    if (r.exit === null || !/^(same|different|could not judge|error):/.test(text))
      return { text: `error: nothing was measured: ${(r.err || text).slice(-500)}`, failed: true };
    return { text, failed: text.startsWith("error:") };
  };

  const base = [
    sdk.tool(
      "PROBE",
      "Read elements of one page of your task on both sides, production and your preview: box, text, styles. Answers same / different / could not judge / error first, then what differs and the file with everything.",
      {
        page: z.string().max(500),
        selectors: z.array(selector).min(1).max(5),
        viewports,
      },
      ({ page, selectors, viewports: v }) =>
        one(async () => {
          const s = sides(page);
          const golden = goldenDir(o.dir, [page]);
          return parity(() => [
            ...["probe", `--cand=${new URL(s.cand).origin}`, `--prod=${new URL(s.prod).origin}`],
            ...(golden ? [`--golden=${golden}`] : []),
            ...[`--page=${page}`, `--viewports=${(v ?? VIEWPORTS).join(",")}`],
            ...selectors.map((x) => `--select=${x}`),
          ]);
        }),
      { alwaysLoad: true },
    ),
  ];
  const visual = [
    sdk.tool(
      "HEATMAP",
      "Compare the picture of your component with production's recording, on your preview. `component`: your component's root on your side; left out, the whole page is compared. Answers same / different / could not judge / error first, then the findings, the target in force and the file with everything.",
      { page: z.string().max(500), component: selector.optional(), viewports },
      ({ page, component, viewports: v }) =>
        one(async () => {
          const s = sides(page);
          if (component && !tools.selector)
            throw new NotDelivered(
              "the plan has no selector for this component on production: leave `component` out to compare the page",
            );
          const golden = goldenDir(o.dir, [page]);
          if (!golden)
            return {
              text: `could not judge: there is no recording of production for ${page}, and live production is not measured in its place`,
            };
          const r = await parity((out) => [
            ...["heatmap", `--golden=${golden}`, `--prod=${s.prod}`, `--cand=${s.cand}`],
            ...(component ? [`--selector=${tools.selector}`, `--cand-selector=${component}`] : []),
            ...[`--viewports=${(v ?? VIEWPORTS).join(",")}`, `--out-dir=${out}`],
          ]);
          const goal =
            s.target === null
              ? "no visual target is set for this page"
              : `target in force: ${s.target} on the visual score of ${page}, which the page's own gate measures`;
          return { ...r, text: `${r.text}\n${goal}` };
        }),
      { alwaysLoad: true },
    ),
  ];
  const { delivery } = o;
  const about = "Check that everything is committed and no secret is in it, and push your commits";
  const delivers =
    "off" in delivery
      ? []
      : [
          delivery.pr
            ? sdk.tool(
                "DELIVER",
                `${about} to this task's branch, then open its pull request. With one already open, title and body are not used. Answers with the pull request's address. Commit first, in your shell.`,
                {
                  title: z
                    .string()
                    .min(1)
                    .max(200)
                    .regex(/^\P{Cc}+$/u, "one line"),
                  body: z.string().min(1).max(20_000),
                },
                (say) => one(async () => ({ text: await send(delivery, say) })),
                { alwaysLoad: true },
              )
            : sdk.tool(
                "DELIVER",
                `${about} to this task's branch. Commit first, in your shell.`,
                {},
                () => one(async () => ({ text: await send(delivery, {}) })),
                { alwaysLoad: true },
              ),
        ];
  const send = (d: Delivery, say: { title?: string; body?: string }) => {
    // A pull request is read by more people than the agent: a token in it would be published.
    const clean = (t?: string) => t && redactSecrets(o.hide(t));
    return deliver(d, { title: clean(say.title), body: clean(say.body) }, o.signal, run);
  };
  return {
    servers: {
      base: sdk.createSdkMcpServer({ name: "base", tools: [...base, ...delivers] }),
      visual: sdk.createSdkMcpServer({ name: "visual", tools: visual }),
    },
    names: [
      ...["mcp__base__PROBE", "mcp__visual__HEATMAP"],
      ...(delivers.length ? ["mcp__base__DELIVER"] : []),
    ],
    close: () => {
      for (const d of made) rmSync(d, { recursive: true, force: true });
    },
  };
}

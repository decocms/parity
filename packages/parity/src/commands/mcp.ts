import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { getPackageVersion } from "../util/version.ts";
import { type JsonRpcResponse, dispatch, parseLine } from "../mcp/rpc.ts";
import { createTools } from "../mcp/tools.ts";

/**
 * `parity mcp` — expose the migration over MCP, on stdio.
 *
 * The human interface to a running migration is a terminal, a regenerated
 * multi-megabyte HTML report, and — as one real session shows — fourteen
 * manually pasted screenshot pairs. The board, the per-page worksheet and the
 * run verdict all exist as data already; what was missing was a way for
 * anything other than a terminal to read them.
 *
 * This is deliberately a server and not a UI. parity does not ship a kanban:
 * rendering one is a job for whatever host consumes MCP, and keeping the lane
 * rules on this side is what stops a second implementation of them appearing
 * somewhere else and drifting.
 */

export interface McpOptions {
  /** Directory holding migration-plan.json and migration.json. */
  dir: string;
  /** Directory holding runs/. */
  output: string;
  candUrl?: string;
  /** Allow the mutating tools to run. Off by default. */
  allowWrites?: boolean;
  /** DESIGN_* tools read the hosted figma-file (PARITY_FIGMA_MCP_*, PARITY_FIGMA_FILE) instead of design/source.fig. */
  designRemote?: boolean;
}

export async function mcpCommand(opts: McpOptions): Promise<number> {
  const version = getPackageVersion();
  const tools = createTools({
    planDir: resolve(opts.dir),
    output: resolve(opts.output),
    candUrl: opts.candUrl,
    designRemote: opts.designRemote,
  });

  const write = (res: JsonRpcResponse) => process.stdout.write(`${JSON.stringify(res)}\n`);

  // stdout is the protocol channel, so every diagnostic goes to stderr. A
  // single stray console.log here corrupts the stream and the client's failure
  // mode is a parse error with no indication of where it came from.
  process.stderr.write(
    `parity mcp ${version} — ${tools.length} tools, ${opts.allowWrites ? "writes ALLOWED" : "read-only"}\n`,
  );

  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });

  // Requests are handled in arrival order rather than concurrently: the write
  // tools read-modify-write one JSON file, and interleaving two of those loses
  // whichever finished first.
  let queue: Promise<void> = Promise.resolve();

  for await (const line of rl) {
    const parsed = parseLine(line);
    if (!parsed) continue;
    if ("res" in parsed) {
      write(parsed.res);
      continue;
    }
    const req = parsed.req;
    queue = queue.then(async () => {
      const res = await dispatch(req, {
        tools,
        serverInfo: { name: "parity", version },
        allowWrites: Boolean(opts.allowWrites),
      });
      if (res) write(res);
    });
  }

  await queue;
  return 0;
}

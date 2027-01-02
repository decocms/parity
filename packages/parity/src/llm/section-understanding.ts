import { readFileSync } from "node:fs";
import { callTool, isLlmAvailable } from "./client.ts";
import { recordedStacks, skillFor } from "./stacks.ts";
import { wrapUntrusted } from "./untrusted.ts";

/**
 * "What did the LLM understand?" diagnostic for the section diff bundle.
 *
 * Given the opinionated Markdown prompt produced by
 * `assembleSectionDiffBundle()` plus the screenshots referenced inside
 * it, this calls Claude (Vision) and asks for ONE paragraph confirming
 * the diagnosis: where the diff is, which property is responsible,
 * which file to edit. We deliberately do NOT ask for a patch — that's
 * a follow-up turn the user runs manually after sanity-checking the
 * summary.
 *
 * Returns the summary text on success, or `null` when no LLM provider
 * is configured / the call failed. Callers should treat `null` as
 * "skip silently", not as an error.
 */

const SUMMARIZE_TOOL = {
  name: "summarize_understanding",
  description:
    "Return a single paragraph describing what you understood from the section diff signals. NO code — only diagnosis.",
  inputSchema: {
    type: "object" as const,
    properties: {
      summary: {
        type: "string",
        description:
          "ONE paragraph (4-6 sentences). Cover: (a) the most visible visual difference, (b) the CSS property most likely responsible, (c) which file/component the user should probably edit. Be concrete — name the property, name the file. NO code blocks. NO patches.",
      },
    },
    required: ["summary"],
  },
};

export interface UnderstandingInput {
  /** Path to the opinionated markdown file produced by section-bundle. */
  markdownPath: string;
  /** Optional screenshot paths to attach to Vision. */
  prodScreenshotPath?: string;
  candScreenshotPath?: string;
  heatmapPath?: string;
  /** The run's migration folder (`--plan-dir`), where its recorded stacks are read. */
  parityDir?: string;
}

export interface UnderstandingResult {
  summary: string;
}

export function isUnderstandingAvailable(): boolean {
  return isLlmAvailable();
}

export async function invokeUnderstandingSummary(
  input: UnderstandingInput,
): Promise<UnderstandingResult | null> {
  if (!isLlmAvailable()) return null;
  let markdown: string;
  try {
    markdown = readFileSync(input.markdownPath, "utf8");
  } catch (err) {
    console.error(`[section-understanding] failed to read markdown: ${(err as Error).message}`);
    return null;
  }

  const images: { base64: string; mediaType: "image/png" }[] = [];
  for (const p of [input.prodScreenshotPath, input.candScreenshotPath, input.heatmapPath]) {
    if (!p) continue;
    try {
      const buf = readFileSync(p);
      images.push({ base64: buf.toString("base64"), mediaType: "image/png" });
    } catch (err) {
      console.error(`[section-understanding] skipping image ${p}: ${(err as Error).message}`);
    }
  }

  // The migration pair comes from the run state: a section bundle carries no stack.
  const result = await callTool<{ summary?: string }>({
    feature: "section-understanding",
    systemPrompt: skillFor("section-understanding", recordedStacks(input.parityDir)),
    userText: wrapUntrusted("section-bundle", markdown),
    userImages: images,
    maxTokens: 600,
    tool: {
      name: SUMMARIZE_TOOL.name,
      description: SUMMARIZE_TOOL.description,
      inputSchema: SUMMARIZE_TOOL.inputSchema as unknown as Record<string, unknown>,
    },
  });
  if (!result?.summary) return null;
  return { summary: result.summary.trim() };
}

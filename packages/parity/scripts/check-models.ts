/**
 * `bun run models:check` — is a pinned model behind what the API serves?
 *
 * The `anthropic` tiers in src/llm/models.ts are pinned on purpose (a generation can reject the
 * request — see the comment there), so nothing bumps them by itself. This lists, per tier, the
 * newest model the Models API returns for that family and exits 1 when it is not the pinned one,
 * so the bump is a decision someone makes, with the API's word in front of them.
 *
 * Needs credentials the SDK resolves (ANTHROPIC_API_KEY, or `ant auth login`).
 */
import Anthropic from "@anthropic-ai/sdk";
import { PROVIDER_MODELS } from "../src/llm/models.ts";

const client = new Anthropic();
const models: Array<{ id: string; created_at: string }> = [];
try {
  for await (const m of client.models.list()) models.push(m);
} catch (err) {
  // Exit 2, not 1: "could not ask" must not read as "a model is behind".
  console.error(`models:check — could not list models: ${(err as Error).message}`);
  console.error("  run `ant auth login` (or set ANTHROPIC_API_KEY) and try again");
  process.exit(2);
}
// A floor: an empty list would read as "nothing newer" — a pass that compared nothing.
if (!models.length) {
  console.error("models:check — the Models API returned no models; nothing was compared");
  process.exit(2);
}

let behind = 0;
let compared = 0;
const tiers = Object.keys(PROVIDER_MODELS.anthropic).length;
for (const [tier, pinned] of Object.entries(PROVIDER_MODELS.anthropic)) {
  const family = models
    .filter((m) => m.id.startsWith(`claude-${tier}-`))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const newest = family[0]?.id;
  if (!newest) {
    console.log(
      `${tier.padEnd(6)} ${pinned}  (the API lists no claude-${tier}-* model — not compared)`,
    );
    continue;
  }
  compared++;
  const ok = newest === pinned;
  if (!ok) behind++;
  console.log(`${tier.padEnd(6)} ${pinned}${ok ? "  current" : `  → ${newest} is newer`}`);
}
console.log(`${compared}/${tiers} tiers compared`);
// A tier the API had nothing to compare against is not "current": exit 2, like a failed listing.
if (behind) process.exit(1);
process.exit(compared === tiers ? 0 : 2);

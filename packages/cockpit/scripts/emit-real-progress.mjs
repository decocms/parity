#!/usr/bin/env node
/**
 * Emit the REAL migration progress into the live event log, paced for video.
 *
 * Unlike a fabricated demo, every line here is work that actually happened to
 * get the osklen candidate to build for side-by-side review: the deco-fresh
 * leftovers shimmed, the dropped `color` import restored, the duplicate import
 * removed. Each becomes a real `dispatch` (agent picks up a component) →
 * `section` (it builds) pair, appended to the SAME .parity/events.jsonl the
 * cockpit daemon tails. No invented pixel deltas — that needs a real bench.
 *
 *   node scripts/emit-real-progress.mjs
 *   PARITY_DIR=/path/.parity SPEED=1.4 node scripts/emit-real-progress.mjs
 */
import { appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const DIR = resolve(process.env.PARITY_DIR ?? "/Users/danielfurtado/conductor/repos/osklen/.parity");
const SPEED = Number(process.env.SPEED ?? 1);
const EVENTS = `${DIR}/events.jsonl`;
if (!existsSync(DIR)) {
  console.error(`no .parity dir at ${DIR}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms * SPEED));
const emit = (type, data) => {
  appendFileSync(EVENTS, `${JSON.stringify({ ts: new Date().toISOString(), type, ...data })}\n`);
  console.log(`  ${type.padEnd(9)} ${data.component ?? data.detail ?? ""}`);
};

// The real work that unblocked the candidate build, in the order it happened.
// `hero-banner` is the home page's own component (shows in Page → Components);
// the rest are globals / off-page (show in Page → "Also in progress" + Activity).
const WORK = [
  { component: "hero-banner", page: "/", detail: "restored dropped MatchDevice device-detection util in the loader" },
  { component: "HTMLRenderer", page: "/", detail: "shimmed unmigrated deco-sites/std leftover (68 refs)" },
  { component: "Theme", page: "/", detail: "restored `color` import + fixed saturationl() API" },
  { component: "CollectionBlockV2", page: "/colecao/feminino", detail: "removed duplicate TypographyCMSConfig import" },
];

async function main() {
  console.log(`emitting real progress → ${EVENTS}  (speed ${SPEED}×)\n`);
  emit("phase-change", { phase: "build-green", detail: "resuming — getting components to build" });
  await sleep(1500);

  for (const w of WORK) {
    emit("dispatch", { agent: "fixer", component: w.component, page: w.page }); // → porting
    await sleep(3200);
    emit("section", { agent: "fixer", component: w.component, page: w.page, clean: true, detail: w.detail }); // → builds
    await sleep(1800);
  }

  emit("phase-change", { phase: "build-green", detail: "candidate builds home + PLP; more components remain" });
  console.log("\ndone — see the Activity tab.");
}

main();

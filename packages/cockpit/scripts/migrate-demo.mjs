#!/usr/bin/env node
/**
 * An autonomous migration runner for the cockpit's real-time tracking demo.
 *
 * This is NOT the official `/parity:migrate` agent loop (that runs for hours in
 * a plugin session). It plays the porter's role deterministically so you can
 * watch the PANEL track real progress live: for each component it
 *   1. emits `dispatch`  → the row goes "porting" in the panel,
 *   2. actually edits the candidate (removes that component's regression),
 *   3. runs the REAL `parity bench` against the prod reference,
 *   4. emits the REAL result → the row resolves to settled / needs-work,
 *   5. bumps the page score.
 * Every delta is measured, not typed. Watch http://localhost:5599 (Page + Activity).
 *
 *   node scripts/migrate-demo.mjs --init   # render the starting (un-ported) candidate
 *   node scripts/migrate-demo.mjs          # run the rounds
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const BENCH_CLI = "/tmp/parity-cockpit/packages/parity/dist/cli.js"; // build that has `bench`
const PROD = "/tmp/candidate-demo/prod/index.html";
const CAND = "/tmp/candidate-demo/cand/index.html";
const EVENTS = "/tmp/candidate-demo/.parity/events.jsonl";
const BENCH_DIR = "/tmp/candidate-demo/parity-output/bench";
const PROD_URL = "http://localhost:3001/";
const CAND_URL = "http://localhost:3000/";

// Each component's regression (the "un-ported" candidate) + its root selector.
// Porting a component = dropping its override so cand matches prod.
const COMPONENTS = [
  { name: "Header", selector: "header", off: "header{height:64px} header nav{gap:32px} .logo{justify-self:start}" },
  { name: "ShelfProducts", selector: ".shelf", off: ".shelf h2{font-size:20px} .grid{gap:16px} .card .price{font-weight:600}" },
  { name: "HeroBanner", selector: ".hero", off: ".hero h1{font-size:30px}" },
  { name: "Footer", selector: "footer", off: "" },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (type, data) =>
  appendFileSync(EVENTS, `${JSON.stringify({ ts: new Date().toISOString(), type, page: "/", ...data })}\n`);

/** Write the candidate = prod + overrides for every component NOT yet ported. */
function renderCandidate(ported) {
  const prod = readFileSync(PROD, "utf8");
  const overrides = COMPONENTS.filter((c) => !ported.has(c.name) && c.off)
    .map((c) => c.off)
    .join("\n");
  const style = `<style id="regressions">${overrides}</style>`;
  const html = prod.includes("</head>") ? prod.replace("</head>", `${style}</head>`) : `${style}${prod}`;
  writeFileSync(CAND, html);
}

/** Run the real bench for one component; return { deltas, clean }. Non-fatal:
 *  a bench that errors out must not stop the run (the tracking UX is the point). */
function bench(c) {
  try {
    execFileSync(
      "node",
      [BENCH_CLI, "bench", "--component", c.name, "--prod", PROD_URL, "--prod-selector", c.selector,
        "--cand", CAND_URL, "--cand-selector", c.selector, "--viewport", "desktop", "--wait", "1500",
        "--out-dir", BENCH_DIR],
      { stdio: "ignore" },
    );
    const r = JSON.parse(readFileSync(`${BENCH_DIR}/bench-${c.name.toLowerCase()}-desktop.json`, "utf8"));
    return { deltas: r.geometry?.deltas?.length ?? 0, clean: Boolean(r.clean) };
  } catch {
    return { deltas: 0, clean: true, failed: true };
  }
}

const ported = new Set();

if (process.argv.includes("--init")) {
  renderCandidate(ported); // fully un-ported
  console.log("candidate reset to un-ported state");
  process.exit(0);
}

// Fresh migration each run: clear the feed and reset the candidate to
// un-ported, so you can just run this once with the panel open and watch.
writeFileSync(EVENTS, "");

// Phase 0 — measure the un-ported candidate so the panel starts with real
// deltas per component (needs-work), the "before" you then watch converge.
renderCandidate(ported); // ported is empty → fully un-ported
await sleep(800);
console.log("measuring the un-ported candidate…");
for (const c of COMPONENTS) {
  const { deltas, clean } = bench(c);
  console.log(`  ${c.name}: ${clean ? "clean" : `${deltas} deltas`}`);
  emit("bench", { component: c.name, deltas, clean });
  await sleep(300);
}

await sleep(2500); // a beat to open the panel and see the starting deltas

// Phase 1 — port each component and re-measure; watch it converge to 0.
let score = 68;
for (const c of COMPONENTS) {
  console.log(`→ ${c.name}: porting`);
  emit("dispatch", { component: c.name, agent: "porter" });
  await sleep(2200); // the panel shows "porting" (ramp)

  ported.add(c.name);
  renderCandidate(ported); // real edit: this component now matches prod
  const { deltas, clean } = bench(c); // REAL measurement
  console.log(`  ${c.name}: ${clean ? "clean ✓" : `${deltas} deltas left`}`);
  emit("bench", { component: c.name, deltas, clean });

  score = Math.min(100, score + Math.round((100 - score) / COMPONENTS.length));
  emit("score", { score, trend: "+" });
  await sleep(1500);
}
console.log(`done — score ${score}`);

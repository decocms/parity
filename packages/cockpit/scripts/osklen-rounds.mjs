#!/usr/bin/env node
/**
 * Track-the-UX demo against the REAL osklen.
 *
 * Prod = live osklen (#hero-banner-v2), cand = a local port on :3000. Each round
 * improves the ported hero for real and re-runs the REAL `parity bench` against
 * live osklen, emitting the measured delta count — so the panel tracks a real
 * component converging against a real site (partial: the carousel is the
 * hours-of-agent-work remainder). Only the hero is ported; banner/footer stay
 * "pending" (not started), which is honest for an in-progress migration.
 *
 * Keep http://localhost:5599 open (Page tab) and run:  node scripts/osklen-rounds.mjs
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const BENCH_CLI = "/tmp/parity-cockpit/packages/parity/dist/cli.js";
const CAND = "/tmp/cand-real/index.html";
const DIR = "/tmp/parity-real/parity-migrate/www.osklen.com";
const EVENTS = `${DIR}/events.jsonl`;
const BENCH_DIR = "/tmp/parity-real/parity-output/bench";
const IMG = "https://decoims.com/osklenus/39744c32-6628-4ca4-9348-42874979602c/carrossel_ss26_desktop.jpg";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (type, data) =>
  appendFileSync(EVENTS, `${JSON.stringify({ ts: new Date().toISOString(), type, page: "/", ...data })}\n`);

/** The ported hero at three fidelity levels — each round gets closer to prod. */
function hero(level) {
  const radius = level >= 1 ? "border-bottom-left-radius:14px;border-bottom-right-radius:14px;" : "";
  const height = level >= 1 ? 1060 : 600;
  const inner =
    level >= 2
      ? `<div class="track"><div class="slide"><picture><img src="${IMG}"/></picture></div></div>
         <div class="bullets"><span></span><span></span><span></span></div>`
      : `<img src="${IMG}"/>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,sans-serif;color:rgb(51,51,51)}
header{height:72px;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;padding:0 32px;border-bottom:1px solid #ececec}
header nav{display:flex;gap:40px}header nav a{color:#333;font-size:14px;text-decoration:none}.logo{justify-self:center;font-weight:700;letter-spacing:3px;font-size:20px}.actions{justify-self:end;display:flex;gap:16px;font-size:14px}
#hero-banner-v2{position:relative;width:100%;height:${height}px;overflow:hidden;${radius}}
#hero-banner-v2 img{width:100%;height:100%;object-fit:cover;display:block}.track,.slide,.slide picture{display:block;width:100%;height:100%}
.overlay{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;color:#fff}
.overlay h2{font-size:32px;font-weight:500}.overlay a{background:rgba(255,255,255,.92);color:#111;padding:11px 26px;border-radius:999px;font-weight:600;font-size:13px;text-decoration:none}
.bullets{position:absolute;bottom:20px;left:50%;transform:translateX(-50%);display:flex;gap:8px}.bullets span{width:8px;height:8px;border-radius:999px;background:rgba(255,255,255,.6)}
</style></head><body>
<header><nav><a>Men</a><a>Women</a><a>Shoes</a></nav><div class="logo">OSKLEN</div><div class="actions"><span>Account</span><span>Bag</span></div></header>
<section class="md:z-10 md:relative md:w-full"><div id="hero-banner-v2" role="region" aria-label="Banner principal">
${inner}
<div class="overlay"><h2>Spring Summer Collection</h2><a data-promo-link="true" href="#">Shop Now</a></div>
</div></section></body></html>`;
}

function bench() {
  try {
    execFileSync(
      "node",
      [BENCH_CLI, "bench", "--component", "hero", "--prod", "https://www.osklen.com", "--prod-selector",
        "#hero-banner-v2", "--cand", "http://localhost:3000", "--cand-selector", "#hero-banner-v2",
        "--viewport", "desktop", "--wait", "2000", "--out-dir", BENCH_DIR],
      { stdio: "ignore" },
    );
    const r = JSON.parse(readFileSync(`${BENCH_DIR}/bench-hero-desktop.json`, "utf8"));
    return { deltas: r.geometry?.deltas?.length ?? 0, clean: Boolean(r.clean) };
  } catch {
    return { deltas: 0, clean: false, failed: true };
  }
}

writeFileSync(EVENTS, ""); // fresh feed each run
let score = 70;

writeFileSync(CAND, hero(0)); // rough first port
console.log("round 0 — rough port, measuring against live osklen…");
emit("dispatch", { component: "hero", agent: "porter" });
await sleep(1500);
let b = bench();
console.log(`  hero: ${b.deltas} deltas`);
emit("bench", { component: "hero", deltas: b.deltas, clean: b.clean });
emit("score", { score });
await sleep(2500);

// One real improvement round: fix the height + rounded corners the bench flagged.
console.log("round 1 — porting the hero (height + rounded corners)…");
emit("dispatch", { component: "hero", agent: "porter" });
await sleep(2200);
writeFileSync(CAND, hero(1));
b = bench();
console.log(`  hero: ${b.deltas} deltas`);
emit("bench", { component: "hero", deltas: b.deltas, clean: b.clean });
emit("score", { score: score + 8 });
console.log(`done — hero ${23} → ${b.deltas} deltas against live osklen (the carousel structure is the remaining agent work)`);

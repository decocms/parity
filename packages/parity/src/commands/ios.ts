import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { diffScreenshots } from "../diff/visual.ts";
import { scrollBeacons, startProxyServer } from "../server/proxy-server.ts";
import { sectionArgsFromTask } from "./pair.ts";

/**
 * `parity ios` — the page as REAL Mobile Safari renders it, in the Xcode iOS
 * Simulator.
 *
 * Playwright's WebKit is not iOS Safari, and a Chromium with an iPhone user
 * agent is not even WebKit. A bug that lives in Safari (an external
 * `<use href>` sprite that does not paint, a `100vh` that is not the viewport)
 * passes both. The first carousel task "refuted" exactly such a theory in
 * desktop engines; this is the instrument that could have settled it.
 *
 * The Simulator can open a URL and take a screenshot, not script a page — so
 * the page goes through parity's proxy (the Simulator reaches the Mac's
 * 127.0.0.1), whose `scrollTo` puts the element in view first.
 *
 * Discipline, because several tasks share one machine: a Simulator it booted,
 * it shuts down (one costs 1–2 GB of RAM); runs take a lock so two tasks do not
 * drive the same device at once.
 */

export interface IosOptions {
  url?: string;
  prod?: string;
  cand?: string;
  selector?: string;
  candSelector?: string;
  task?: string;
  device: string;
  wait: string;
  outDir: string;
  json?: boolean;
}

const LOCK = join(homedir(), ".parity", "ios.lock");

function simctl(...args: string[]): string {
  return execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", timeout: 180_000 }).trim();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function takeLock(): Promise<void> {
  mkdirSync(join(homedir(), ".parity"), { recursive: true });
  const until = Date.now() + 5 * 60_000;
  for (;;) {
    const holder = existsSync(LOCK) ? Number(readFileSync(LOCK, "utf8")) : 0;
    if (!holder || !alive(holder) || holder === process.pid) break;
    if (Date.now() > until)
      throw new Error(`the iOS Simulator is busy (held by pid ${holder}) for over 5 min`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
  writeFileSync(LOCK, String(process.pid));
}

function findDevice(name: string): { udid: string; state: string; name: string } {
  const list = JSON.parse(simctl("list", "devices", "available", "-j")) as {
    devices: Record<string, Array<{ name: string; udid: string; state: string }>>;
  };
  const all = Object.entries(list.devices)
    .filter(([runtime]) => runtime.includes("iOS"))
    .flatMap(([, ds]) => ds);
  const d = all.find((x) => x.name === name) ?? all.find((x) => x.name.startsWith("iPhone"));
  if (!d)
    throw new Error("no iOS Simulator device installed — add one in Xcode › Settings › Platforms");
  return d;
}

export async function iosCommand(opts: IosOptions): Promise<number> {
  try {
    execFileSync("xcrun", ["simctl", "help"], { stdio: "ignore" });
  } catch {
    // "Not measured" is an answer; a pass is not.
    console.error(
      chalk.yellow(
        "xcrun simctl is not available — install Xcode to test on iOS Safari. Nothing was measured.",
      ),
    );
    return 2;
  }
  let { prod, cand, selector, candSelector } = opts;
  if (opts.task) {
    const a = sectionArgsFromTask(opts.task);
    prod ??= a.prod;
    cand ??= a.cand;
    selector ??= a.selector;
    candSelector ??= a.candSelector;
  }
  const sides: Array<{ side: string; url: string; sel?: string }> = opts.url
    ? [{ side: "page", url: opts.url, sel: selector }]
    : prod && cand
      ? [
          { side: "prod", url: prod, sel: selector },
          { side: "cand", url: cand, sel: candSelector ?? selector },
        ]
      : [];
  if (!sides.length) {
    console.error("ios needs --url, or --prod and --cand (or --task <dir>)");
    return 2;
  }

  await takeLock();
  const out = resolve(opts.outDir);
  mkdirSync(out, { recursive: true });
  const scratch = join(tmpdir(), `parity-ios-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  let bootedHere = false;
  const device = findDevice(opts.device);
  const proxy = await startProxyServer(scratch);
  const shots: Record<string, string> = {};
  /** Per side: true = the element was found and centred; false = not found;
   *  null = the page never reported (still loading when the shot was taken). */
  const found: Record<string, boolean | null> = {};
  try {
    if (device.state !== "Booted") {
      simctl("boot", device.udid);
      bootedHere = true;
    }
    simctl("bootstatus", device.udid, "-b");
    // First-run Safari tips and system notifications land on whatever page is
    // open first; let them land on this one, not on prod.
    simctl("openurl", device.udid, `${proxy.url}__parity/health`);
    await new Promise((r) => setTimeout(r, 4_000));
    for (const s of sides) {
      const seen = scrollBeacons.length;
      const via = `${proxy.url}proxy?url=${encodeURIComponent(s.url)}${s.sel ? `&scrollTo=${encodeURIComponent(s.sel)}` : ""}`;
      simctl("openurl", device.udid, via);
      await new Promise((r) => setTimeout(r, Number(opts.wait)));
      const file = join(out, `ios-${s.side}.png`);
      simctl("io", device.udid, "screenshot", "--type=png", file);
      shots[s.side] = file;
      if (s.sel) {
        const b = scrollBeacons.slice(seen).find((x) => x.selector === s.sel);
        found[s.side] = b ? b.ok : null;
      }
    }
  } finally {
    await proxy.close();
    if (bootedHere) {
      try {
        simctl("shutdown", device.udid);
      } catch {
        /* already down */
      }
    }
    rmSync(scratch, { recursive: true, force: true });
    if (existsSync(LOCK) && Number(readFileSync(LOCK, "utf8")) === process.pid) rmSync(LOCK);
  }

  // No diff unless both sides are showing the element: two page tops (or two
  // footers) compared would be a number about the wrong thing.
  const missing = Object.entries(found)
    .filter(([, v]) => v !== true)
    .map(([k]) => k);
  let diff: ReturnType<typeof diffScreenshots> | null = null;
  if (shots.prod && shots.cand && !missing.length)
    diff = diffScreenshots(shots.prod, shots.cand, join(out, "ios-diff.png"));
  const report = {
    device: device.name,
    shots,
    found,
    diff: diff
      ? { pctDiff: diff.pctDiff, diffPixels: diff.diffPixels, heatmap: diff.heatmapPath }
      : null,
    // The whole screen, Safari's own chrome included: the same on both sides,
    // so it cancels out; the clock in the status bar does not, a few pixels.
    note: "full-screen captures in Mobile Safari; the status bar clock differs by a few pixels",
  };
  if (opts.json) console.log(JSON.stringify(report));
  else {
    console.log(`${chalk.bold("iOS Safari")} · ${device.name}`);
    for (const [k, v] of Object.entries(shots)) console.log(`  ${k.padEnd(5)} ${v}`);
    for (const side of missing) {
      console.log(
        chalk.yellow(
          `  ${side}: the element was ${found[side] === false ? "not found" : "not reported"} in Safari — no diff (pass a selector that holds, e.g. from \`parity pair\`)`,
        ),
      );
    }
    if (diff)
      console.log(
        `  diff  ${(diff.pctDiff * 100).toFixed(2)}% (${diff.diffPixels} px) → ${diff.heatmapPath}`,
      );
  }
  return missing.length ? 2 : 0;
}

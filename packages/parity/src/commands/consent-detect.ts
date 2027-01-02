import chalk from "chalk";
import { launchBrowser } from "../engine/browser.ts";
import { type ConsentEntry, consentText } from "../engine/capture-options.ts";
import { detectConsent } from "../engine/consent-detect.ts";
import type { Viewport } from "../types/schema.ts";

/**
 * `parity consent-detect` — which one entry keeps the site's consent banner away, proven on fresh visitors. Exit 0 =
 * found and proven, 2 = not (the reason is said).
 */
export async function consentDetectCommand(opts: {
  url: string;
  viewport: Viewport;
  json?: boolean;
}): Promise<number> {
  const browser = await launchBrowser({ headless: true, capture: { blockTags: true } });
  try {
    const f = await detectConsent(browser, opts.url, { viewport: opts.viewport });
    if (opts.json) console.log(JSON.stringify(f));
    else if (f.found) {
      const e = { where: f.where, name: f.name, value: f.accept } as ConsentEntry;
      console.log(chalk.green(`  ${f.reason}`));
      console.log(`  --consent '${consentText(e)}'`);
      console.log(chalk.dim(`  after a reject: ${f.reject ?? "not read"}`));
    } else console.log(chalk.yellow(`  ${f.reason}`));
    return f.found ? 0 : 2;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

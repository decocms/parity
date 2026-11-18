import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HUB_HTML } from "./ui.ts";

/** Where `scripts/postbuild.ts` puts the cockpit: beside `cli.js`; from `src/` it is `../../dist`. */
export function defaultUiDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  return (
    [join(here, "cockpit"), join(here, "..", "..", "dist", "cockpit")].find((d) =>
      existsSync(join(d, "index.html")),
    ) ?? null
  );
}

/**
 * The document behind `ui://parity/hub`: the React cockpit built as one self-contained file
 * (`mcp.html`, packages/cockpit/vite.config.mcp.ts). Without a build (a bare checkout, a test) the
 * vanilla page is the fallback, so the resource is never empty.
 */
export function hubAppHtml(uiDir: string | null = defaultUiDir()): string {
  const f = uiDir && join(uiDir, "mcp.html");
  return f && existsSync(f) ? readFileSync(f, "utf8") : HUB_HTML;
}

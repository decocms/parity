import { defineConfig } from "vitest/config";
import base from "./vitest.config.ts";

// The default suite excludes `tests/e2e/**` (a browser, a minute each); `bun run test:e2e` runs only them. The lists
// are replaced, not merged: `mergeConfig` concatenates arrays, which would run the default suite and still skip these.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["tests/e2e/**/*.test.ts"], exclude: ["node_modules", "dist"] },
});

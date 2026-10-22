import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The package's `exports` point at `dist/` for node; tests should not need a build first.
  resolve: {
    alias: {
      "@decocms/vtex-cms": fileURLToPath(new URL("../vtex-cms/src/index.ts", import.meta.url)),
      "@decocms/catalog": fileURLToPath(new URL("../catalog/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    exclude: ["node_modules", "dist", "tests/e2e/**"],
    setupFiles: ["./tests/setup.ts"],
    testTimeout: 10_000,
    hookTimeout: 10_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/cli.ts",
        "src/commands/**",
        "src/engine/browser.ts",
        "src/engine/collect.ts",
        "src/engine/flows.ts",
        "src/server/**",
        "**/*.test.ts",
        "**/*.d.ts",
      ],
    },
  },
});

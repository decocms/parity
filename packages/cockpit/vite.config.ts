import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The vendored deco design system (`vendor/decocms-ui`, synced by
// scripts/sync-ui.ts) is imported through `@ui/*`. Its own files import each
// other with relative paths, so no `@decocms/ui` alias is needed — only this
// one for the app's own imports.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@ui": here("./vendor/decocms-ui"),
      "@": here("./src"),
    },
  },
  server: { port: 5599 },
  // Emitted assets are embedded into the parity CLI's dist and served by the
  // local cockpit server; a relative base keeps them path-independent.
  base: "./",
  build: { outDir: "dist", emptyOutDir: true },
});

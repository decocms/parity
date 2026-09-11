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
  // In dev, proxy the data API + the site proxy to a running `parity cockpit`
  // server (override the target with PARITY_COCKPIT). When it's not running,
  // the app's api.ts falls back to bundled sample data, so dev still works.
  // Reads (board/page/bench/context/proxy) go to `parity cockpit`; the write +
  // events layer (notes, events, SSE) goes to the cockpit daemon. Specific keys
  // first so /api/notes and /api/events don't fall into the general /api rule.
  server: {
    port: 5599,
    proxy: {
      "/api/notes": { target: process.env.PARITY_DAEMON ?? "http://127.0.0.1:7788", changeOrigin: true },
      "/api/events": { target: process.env.PARITY_DAEMON ?? "http://127.0.0.1:7788", changeOrigin: true },
      "/api/embeddable": { target: process.env.PARITY_DAEMON ?? "http://127.0.0.1:7788", changeOrigin: true },
      "/events": { target: process.env.PARITY_DAEMON ?? "http://127.0.0.1:7788", changeOrigin: true },
      "/api": { target: process.env.PARITY_COCKPIT ?? "http://127.0.0.1:7799", changeOrigin: true },
      "/proxy": { target: process.env.PARITY_COCKPIT ?? "http://127.0.0.1:7799", changeOrigin: true },
    },
  },
  // Emitted assets are embedded into the parity CLI's dist and served by the
  // local cockpit server; a relative base keeps them path-independent.
  base: "./",
  build: { outDir: "dist", emptyOutDir: true },
});

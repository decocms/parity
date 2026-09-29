import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const DAEMON = process.env.PARITY_DAEMON ?? "http://127.0.0.1:7788";
const COCKPIT = process.env.PARITY_COCKPIT ?? "http://127.0.0.1:7799";

// A proxy entry that stays quiet when the backend is down — the app falls back
// to bundled sample data, so standalone UI dev doesn't need the cockpit/daemon
// running and shouldn't spam ECONNREFUSED in the terminal.
const quiet = (target: string): ProxyOptions => ({
  target,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on("error", (_err, _req, res) => {
      const r = res as { headersSent?: boolean; writeHead?: (n: number) => void; end?: () => void };
      try {
        if (r && !r.headersSent && typeof r.writeHead === "function") {
          r.writeHead(503);
          r.end?.();
        }
      } catch {
        /* socket already gone */
      }
    });
  },
});

// The vendored deco design system (`vendor/decocms-ui`, synced by
// scripts/sync-ui.ts) is imported through `@ui/*`.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@ui": here("./vendor/decocms-ui"),
      "@": here("./src"),
    },
  },
  // Reads (board/page/bench/context/proxy) → `parity cockpit`; writes + events
  // (notes, events, SSE, embeddable) → the cockpit daemon. Specific keys first
  // so /api/notes etc. don't fall into the general /api rule. All quiet when the
  // backend is off, so `bun run dev` alone is enough to work on the UI.
  server: {
    port: 5599,
    proxy: {
      "/api/notes": quiet(DAEMON),
      "/api/events": quiet(DAEMON),
      "/api/embeddable": quiet(DAEMON),
      "/events": quiet(DAEMON),
      "/api/tasks": quiet("http://127.0.0.1:7800"),
      "/api/overview": quiet("http://127.0.0.1:7800"),
      "/api/settings": quiet("http://127.0.0.1:7800"),
      "/api/plan/": quiet("http://127.0.0.1:7800"),
      "/api/reindex": quiet("http://127.0.0.1:7800"),
      "/api/jobs": quiet("http://127.0.0.1:7800"),
      "/api": quiet(COCKPIT),
      "/proxy": quiet("http://127.0.0.1:7800"),
    },
  },
  // Emitted assets are embedded into the parity CLI's dist and served by the
  // local cockpit server; a relative base keeps them path-independent.
  base: "./",
  build: { outDir: "dist", emptyOutDir: true },
});

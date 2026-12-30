import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The app talks to the hub server only (reads, the inbox, the scoped /proxy). For UI work run
// `parity hub --dir <.parity> --cand <url> --port 4400` (or `parity cockpit … --port 4400` to see the
// write controls) and `bun run dev`; with no server up, the app shows its empty states instead of
// spamming ECONNREFUSED.
const HUB = process.env.PARITY_HUB ?? "http://127.0.0.1:4400";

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
  server: {
    port: 5599,
    proxy: {
      "/api": quiet(HUB),
      "/events": quiet(HUB),
      "/proxy": quiet(HUB),
      "/hub-shots": quiet(HUB),
      "/m": quiet(HUB),
      "/auth": quiet(HUB),
    },
  },
  // Emitted assets are embedded into the parity CLI's dist and served by the
  // local cockpit server; a relative base keeps them path-independent.
  base: "./",
  build: { outDir: "dist", emptyOutDir: true },
});

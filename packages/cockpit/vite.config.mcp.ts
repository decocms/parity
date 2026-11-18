import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The MCP App build: one HTML with script, style and fonts inlined — a host's sandbox has no
// `resourceDomains`, so any external URL would simply not load. Lands beside the browser build
// (`dist/mcp.html`); `emptyOutDir: false` because `vite build` ran first.
export default defineConfig({
  plugins: [
    {
      // ~800 kB of variable fonts would triple the document, and a host view reads fine in the
      // system stack the design tokens already fall back to. Runs before singlefile's own
      // generateBundle, so it inlines a stylesheet that no longer names them.
      name: "no-embedded-fonts",
      generateBundle: { order: "post", handler(_o, bundle) {
        for (const [name, f] of Object.entries(bundle)) {
          if (f.type === "asset" && name.endsWith(".woff2")) delete bundle[name];
          else if (f.type === "asset" && name.endsWith(".css")) f.source = String(f.source).replace(/@font-face\s*\{[^}]*\}/g, "");
        }
      } },
    },
    react(),
    tailwindcss(),
    viteSingleFile(),
  ],
  define: { __MCP__: true },
  resolve: { alias: { "@ui": here("./vendor/decocms-ui"), "@": here("./src") } },
  build: { outDir: "dist", emptyOutDir: false, rollupOptions: { input: here("./mcp.html") } },
});

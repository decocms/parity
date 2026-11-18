import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { McpApp } from "./McpApp.tsx";
import { bridgeSource, createBridge, useSource } from "./lib/api.ts";
import "./styles.css";

// The host owns the iframe: handshake first (it sends nothing before `initialized`), then render.
let migration: string | null = null;
const bridge = createBridge(window.parent, window, (method, params) => {
  const t = (params as { theme?: string } | undefined)?.theme;
  if (method === "ui/notifications/host-context-changed" && t) document.documentElement.classList.toggle("dark", t === "dark");
});
useSource(bridgeSource(bridge.rpc, () => migration));

const root = createRoot(document.getElementById("root")!);
const mount = () =>
  root.render(
    <StrictMode>
      <McpApp bridge={bridge} onMigration={(id) => (migration = id)} />
    </StrictMode>,
  );
bridge.init().then(
  (r) => {
    if (r.hostContext?.theme) document.documentElement.classList.toggle("dark", r.hostContext.theme === "dark");
    mount();
  },
  () => mount(), // a host that skips the handshake still answers tools/call
);

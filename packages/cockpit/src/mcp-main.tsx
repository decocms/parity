import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { McpApp } from "./McpApp.tsx";
import { type Host, type HostContext, bridgeSource, createBridge, useSource } from "./lib/api.ts";
import "./styles.css";

// The host owns the iframe: handshake first (it sends nothing before `initialized`), then render.
let migration: string | null = null;
// One function for every render: the App loads again when it changes, and a host changes its context on every resize.
const onMigration = (id: string | null) => void (migration = id);
let host: Host = { context: {}, capabilities: {} };
const bridge = createBridge(window.parent, window, (method, params) => {
  if (method === "ui/notifications/host-context-changed") onContext(params as HostContext);
});
useSource(bridgeSource(bridge.rpc, () => migration));

const root = createRoot(document.getElementById("root")!);
const mount = () =>
  root.render(
    <StrictMode>
      <McpApp bridge={bridge} host={host} onContext={onContext} onMigration={onMigration} />
    </StrictMode>,
  );
/** The host sends only what changed. */
function onContext(changed?: HostContext) {
  host = { ...host, context: { ...host.context, ...changed } };
  if (changed?.theme) document.documentElement.classList.toggle("dark", changed.theme === "dark");
  mount();
}
bridge.init().then(
  (r) => {
    host = { ...host, capabilities: r.hostCapabilities ?? {} };
    onContext(r.hostContext);
  },
  () => mount(), // a host that skips the handshake still answers tools/call
);

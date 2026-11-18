import { agentKey, personaOf, personaTip } from "../lib/personas.ts";

// The MCP build (vite.config.mcp.ts) defines __MCP__: ~300 kB of faces would blow the single file's
// size budget, so a host view draws the persona's colour and initials instead. The ternary keeps the
// glob's imports unreferenced there, and rollup drops them.
declare const __MCP__: boolean | undefined;
const FACES: Record<string, string> = typeof __MCP__ !== "undefined" && __MCP__
  ? {}
  : import.meta.glob<string>("../assets/agents/*.svg", { eager: true, query: "?url", import: "default" });
const face = (k: string) => FACES[`../assets/agents/${k}.svg`];

const SIZES = { sm: "size-5 text-[9px]", md: "size-6 text-[10px]", lg: "size-8 text-xs" } as const;

/** A persona's face (deco-lime team photo, ringed in the persona's own colour); an unknown agent type falls back to initials in a neutral disc. */
export function AgentAvatar({ agent, size = "md", now, className = "" }: { agent: string; size?: keyof typeof SIZES; now?: string; className?: string }) {
  const k = agentKey(agent);
  const p = personaOf(agent);
  const src = p && face(k);
  const cls = `${SIZES[size]} shrink-0 rounded-full ${className}`;
  const title = personaTip(agent, now);
  if (src) return <img src={src} alt={p.name} title={title} loading="lazy" style={{ boxShadow: `0 0 0 1.5px ${p.color}` }} className={`${cls} object-cover`} />;
  return (
    <span title={title} style={p ? { background: p.color } : undefined} className={`${cls} grid place-items-center font-semibold uppercase ${p ? "text-black/70" : "bg-muted text-muted-foreground"}`}>
      {(p?.name ?? k).slice(0, 2) || "—"}
    </span>
  );
}

/** "Fátima Fix" for a known agent, the bare key otherwise. */
export const agentName = (agent: string) => personaOf(agent)?.name ?? agentKey(agent);

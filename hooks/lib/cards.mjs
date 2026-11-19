// Card comments (`inbox` items with kind "comment"). A card is a plan component
// that passes through several short-lived agents; the orchestrator is the only
// one that talks to them, so a comment has to go through it. This file only
// decides WHO is working on the card right now, from the lifecycle events.

// An agent is "on" a component while its agent-start (carrying `component`, from
// the dispatch target line) has no agent-stop. A foreground stop repeats the
// start's `id`; a background one only knows `agentId`, joined via agent-backgrounded.
export function agentOn(events, component, sessionId) {
  const stoppedIds = new Set();
  const stoppedAgentIds = new Set();
  const agentIdOf = new Map();
  for (const e of events) {
    if (e.type === "agent-stop" || e.type === "agent-orphaned") {
      if (e.id) stoppedIds.add(e.id);
      if (e.agentId) stoppedAgentIds.add(e.agentId);
    } else if (e.type === "agent-backgrounded" && e.id && e.agentId) agentIdOf.set(e.id, e.agentId);
  }
  for (const e of [...events].reverse()) {
    if (e.type !== "agent-start" || e.component !== component) continue;
    if (sessionId && e.session && e.session !== sessionId) continue;
    const bg = agentIdOf.get(e.id);
    if (stoppedIds.has(e.id) || (bg && stoppedAgentIds.has(bg))) continue;
    return { agent: e.agent, id: bg ?? e.id };
  }
  return null;
}

export function commentMessage(item, events, sessionId, parityDir) {
  const text = JSON.stringify(item.text);
  const page = item.page ? `, "page":${JSON.stringify(item.page)}` : "";
  const rec = (relayed, agent) =>
    `\`parity event card-comment --dir ${parityDir} --data '{"task":"${item.id}","component":${JSON.stringify(item.component)}${page},"text":${text},"relayed":${relayed}${agent ? `,"agent":${JSON.stringify(agent)}` : ""}}'\` and \`parity card log --dir ${parityDir} ${item.component} --kind comment --text ${text}\``;
  const on = agentOn(events, item.component, sessionId);
  const ask = "If the comment also asks for new work, ALSO handle it as an owner task (your judgement, written reason, task-status).";
  return on
    ? `owner COMMENT [${item.id}] on card ${JSON.stringify(item.component)}: ${text}. ${on.agent} (id ${on.id}) is working on it now: relay the text to it with SendMessage immediately, then record via runner ${rec(true, on.agent)}. ${ask}`
    : `owner COMMENT [${item.id}] on card ${JSON.stringify(item.component)}: ${text}. No agent is working on it: record via runner ${rec(false)}; the card thread keeps it and your next dispatch on this card carries it. ${ask}`;
}

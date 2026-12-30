// Moved to packages/parity/src/agent-runtime/ (#907): the published CLI imports it, and the plugin
// hooks re-export it from here until the plugin is removed, so there is one copy of the code.
export * from "../../packages/parity/src/agent-runtime/parity-result.mjs";

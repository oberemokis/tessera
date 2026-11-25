import { Plugin } from "@opencode/plugin";

// OpenCode loads the default export of server.ts from the plugin directory. The command, the
// worker agent and the stage_report tool will be registered here; the plugin talks to the
// runtime only through @oso/contract.
export default Plugin.define({
  id: "opencode-session-orchestrator",
  setup: async () => {},
});

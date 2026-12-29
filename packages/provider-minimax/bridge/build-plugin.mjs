// Local build policy for the pinned OSS sources. Keep the vendor CLI and files intact.
import * as NodeFSP from "node:fs/promises";

export const t3Plugin = {
  name: "t3-runtime-policy",
  setup(build) {
    build.onLoad(
      {
        filter:
          /\/(llm-retry|mcp\/initialize|local-mcp\.service|embedded-host|bash-runner|runtime-session-composition|background-task\/service|local-turn-tool-catalog|local-turn-tool-ptc-policy)\.ts$/,
      },
      async ({ path }) => {
        let edits;
        if (path.endsWith("/local-runtime-v2/src/service/mcp/initialize.ts")) {
          edits = [
            [
              "  const unbind = options.bindRuntime?.(capability);",
              "  globalThis.__t3McpControl = service;\n  const unbind = options.bindRuntime?.(capability);",
            ],
          ];
        } else if (path.endsWith("/service/mcp/runtime/local-mcp.service.ts")) {
          edits = [
            [
              "return { success: true, toolCount: tools.length };",
              "return { success: true, toolCount: tools.length, tools: tools.map(t=>t.name) };",
            ],
          ];
        } else if (path.endsWith("/agent-core/src/pi-turn-runner/llm-retry.ts")) {
          // Keep retries inside the model's pre-commit boundary. Never replay a whole turn.
          edits = [
            [
              "          cannotRecover ||",
              "          (decision.kind === 'retry' && [400,401,403,404,422].includes(failure.normalized?.facts.httpStatus)) || cannotRecover ||",
            ],
            ["maxRetries: 10,", "maxRetries: 2,"],
            ["baseDelayMs: 5_000,", "baseDelayMs: 800,"],
            ["maxDelayMs: 30_000,", "maxDelayMs: 3_000,"],
            ["maxRetryElapsedMs: 300_000,", "maxRetryElapsedMs: 12_000,"],
          ];
        } else if (path.endsWith("/local-runtime/src/background-task/bash-runner.ts")) {
          // Tap the existing foreground output writer after permission checks.
          edits = [
            [
              "      onOutput: output.push,",
              `      onOutput: (text, bytes) => {
        output.push(text, bytes);
        if (input.executionMode === 'managed_foreground')
          globalThis.__t3Output?.(input.parentSession.sessionId, input.toolCtx, input.command, text);
      },`,
            ],
          ];
        } else if (
          path.endsWith("/local-runtime-v2/src/application/session/runtime-session-composition.ts")
        ) {
          // Use the runtime's text-only completion path. It has no Agent tools.
          edits = [
            [
              "  createProductionSessionTitleModel,",
              "  createProductionModelTextCompletion, createProductionSessionTitleModel,",
            ],
            [
              "  executionSessionSystem = sessionSystem;",
              `  executionSessionSystem = sessionSystem;
  if(globalThis.__t3BindText){
    const complete = createProductionModelTextCompletion({agents:product.agents,preparation}, input.nowMs);
    globalThis.__t3BindText(async (id, request) => complete({
      ...request,session:await sessionSystem.sessions.records.requireSession(id)
    }));
  }`,
            ],
          ];
        } else if (path.endsWith("/local-runtime/src/background-task/service.ts")) {
          // The TUI port lists shell jobs but only exposes stop for delegated agents.
          // Reuse MiniMax's own task service and its session visibility checks.
          edits = [
            [
              "    this.stopRuntime = options.stopRuntime;",
              `    this.stopRuntime = options.stopRuntime;
    globalThis.__t3Tasks?.(this);`,
            ],
          ];
        } else if (path.endsWith("/tui/src/runtime/embedded-host.ts")) {
          // Our distribution offers the runtime's open-source advisor on explicit opt-in.
          // Respect config.yaml opt-out and leave account access and all other features alone.
          edits = [
            [
              "      ...config.memory,\n      enabled: false,",
              `      ...config.memory,
      enabled: globalThis.__t3Memory === true && config.memory?.enabled === true,
      ...(globalThis.__t3Memory === false ? {
        v2: { ...config.memory?.v2, writeEnabled: false, recallEnabled: false },
      } : {}),`,
            ],
            [
              "advisor: isMcodeAdvisorAvailable(config.beta?.advisor, buildIdentity),",
              "advisor: globalThis.__t3Advisor === true && config.beta?.advisor !== false,",
            ],
          ];
        } else if (path.endsWith("/harness/src/agent-host/assembly/local-turn-tool-catalog.ts")) {
          // Keep the tool specific to the host's active root session and use
          // MiniMax's TypeBox instance for argument validation.
          edits = [
            [
              "    ...threadGoalTools,",
              `    ...threadGoalTools,
          ...(globalThis.__t3LivingUi?.(input.sessionId, T3Type) ?? []),`,
            ],
          ];
        } else if (
          path.endsWith("/harness/src/agent-host/runner/policy/local-turn-tool-ptc-policy.ts")
        ) {
          // Interactive output is a direct tool, even with run_code enabled.
          edits = [["  'ask_user',", "  'ask_user', 'html_render',"]];
        } else return;
        let contents = await NodeFSP.readFile(path, "utf8");
        for (const [before, after] of edits) {
          if (contents.split(before).length !== 2)
            throw new Error("MiniMax build source changed: " + before);
          contents = contents.replace(before, after);
        }
        if (path.endsWith("/local-turn-tool-catalog.ts"))
          contents += '\nimport { Type as T3Type } from "@sinclair/typebox";\n';
        return { contents, loader: "ts" };
      },
    );
  },
};

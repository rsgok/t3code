import {
  buildServerProvider,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as ChildProcess from "effect/process/ChildProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { MiniMaxSettings } from "../settings.ts";

const ModelList = Schema.Array(
  Schema.Struct({ slug: Schema.NonEmptyString, name: Schema.NonEmptyString }),
);
const decodeCatalog = Schema.decodeEffect(Schema.fromJsonString(ModelList));
const capabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "mode",
      label: "MiniMax Code mode",
      type: "select",
      currentValue: "code",
      options: [
        { id: "code", label: "Code", isDefault: true },
        { id: "plan", label: "Plan" },
      ],
    },
  ],
});
const snapshot = Effect.fn("MiniMax.snapshot")(function* (
  settings: MiniMaxSettings,
  installed: boolean,
  message?: string,
  models: typeof ModelList.Type = [],
) {
  return buildServerProvider({
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    slashCommands: installed
      ? [
          {
            name: "mm",
            description: "MiniMax command help or native side question",
            input: { hint: "btw question" },
          },
          {
            name: "goal",
            description: "Manage an autonomous MiniMax goal",
            input: { hint: "[--budget tokens] objective | status | pause | resume | clear" },
          },
          {
            name: "review",
            description: "Review uncommitted changes",
            input: { hint: "Optional focus" },
          },
          {
            name: "compact",
            description: "Summarize the conversation",
            input: { hint: "Optional instructions" },
          },
          { name: "context", description: "Show context usage" },
          {
            name: "tasks",
            description: "Inspect or stop background tasks",
            input: { hint: "show ID | stop ID" },
          },
          { name: "permissions", description: "Show the MiniMax permission policy" },
          { name: "models", description: "List enabled MiniMax models" },
          { name: "usage", description: "Refresh Token Plan quotas" },
          {
            name: "memory",
            description: "Manage project notes",
            input: { hint: "list | add text | forget ID" },
          },
          {
            name: "bunny",
            description: "Message the shared MiniMax coordinator",
            input: { hint: "prompt | tasks | artifacts" },
          },
        ]
      : [],
    presentation: {
      displayName: "MiniMax Code",
      showInteractionModeToggle: true,
      supportedRuntimeModes: ["approval-required", "full-access"],
      reportsContextWindow: true,
    },
    models: providerModelsFromSettings(
      [
        { slug: "default", name: "MiniMax Code default", isCustom: false, capabilities },
        ...models.map(({ slug, name }) => ({ slug, name, isCustom: false, capabilities })),
      ],
      settings.customModels,
      capabilities,
    ),
    probe: {
      installed,
      version: null,
      auth: { status: "unknown" },
      status: installed ? "ready" : "warning",
      ...(message ? { message } : {}),
    },
  });
});
export const buildInitialMiniMaxProviderSnapshot = (settings: MiniMaxSettings) =>
  snapshot(
    settings,
    false,
    settings.enabled ? "Checking the MiniMax Code bridge…" : "MiniMax Code is disabled.",
  );

export const checkMiniMaxProviderStatus = Effect.fn("MiniMax.check")(function* (
  settings: MiniMaxSettings,
  environment: NodeJS.ProcessEnv,
) {
  if (!settings.enabled) return yield* buildInitialMiniMaxProviderSnapshot(settings);
  // Check the protocol before invoking any other command.
  const installed = yield* Effect.gen(function* () {
    const env = providerProbeEnvironment(environment);
    const cmd = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], { env });
    const result = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(cmd.command, cmd.args, { env, extendEnv: false, shell: cmd.shell }),
    );
    return result.code === 0 && /^t3-mcode 3\b/.test(result.stdout);
  }).pipe(
    Effect.scoped,
    Effect.timeout(5000),
    Effect.orElseSucceed(() => false),
  );
  const models = installed
    ? yield* Effect.gen(function* () {
        const env = providerProbeEnvironment(environment);
        const cmd = yield* resolveSpawnCommand(settings.binaryPath, ["--catalog"], { env });
        const result = yield* spawnAndCollect(
          settings.binaryPath,
          ChildProcess.make(cmd.command, cmd.args, {
            env,
            extendEnv: false,
            shell: cmd.shell,
            stdin: "ignore",
          }),
        );
        if (result.code !== 0) return [];
        return yield* decodeCatalog(result.stdout.trim());
      }).pipe(
        Effect.scoped,
        Effect.timeout(8000),
        Effect.orElseSucceed(() => []),
      )
    : [];
  return yield* snapshot(
    settings,
    installed,
    installed
      ? undefined
      : "Run packages/provider-minimax/bridge/install.sh in the T3 Code source tree, then refresh.",
    models,
  );
});

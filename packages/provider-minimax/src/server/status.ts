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
import type { MiniMaxSettings } from "../settings.ts";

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
) {
  return buildServerProvider({
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    presentation: {
      displayName: "MiniMax Code",
      showInteractionModeToggle: true,
      supportedRuntimeModes: ["approval-required", "full-access"],
      reportsContextWindow: true,
    },
    models: providerModelsFromSettings(
      [{ slug: "default", name: "MiniMax Code default", isCustom: false, capabilities }],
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
  // Do not initialize MiniMax, inspect credentials or read a project during discovery.
  const installed = yield* Effect.gen(function* () {
    const env = providerProbeEnvironment(environment);
    const cmd = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], { env });
    const result = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(cmd.command, cmd.args, { env, extendEnv: false, shell: cmd.shell }),
    );
    return result.code === 0 && /^t3-mcode 2\b/.test(result.stdout);
  }).pipe(
    Effect.scoped,
    Effect.timeout(5000),
    Effect.orElseSucceed(() => false),
  );
  return yield* snapshot(
    settings,
    installed,
    installed
      ? undefined
      : "Run packages/provider-minimax/bridge/install.sh in the T3 Code source tree, then refresh.",
  );
});

import { makeMiniMaxControl } from "./control.ts";
import { makeTextGeneration } from "./textGeneration.ts";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { MiniMaxSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { miniMaxUsageReader, type MiniMaxUsageEnv } from "./usage.ts";
import type { MiniMaxAdapterDriverEnv } from "./adapter.ts";
import { MiniMaxProviderCapabilities } from "./capabilities.ts";
import {
  discoverSkills,
  buildInitialMiniMaxProviderSnapshot,
  checkMiniMaxProviderStatus,
} from "./status.ts";

const DRIVER_KIND = ProviderDriverKind.make("minimax");
const decodeMiniMaxSettings = Schema.decodeSync(MiniMaxSettings);
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

export type MiniMaxDriverEnv =
  | MiniMaxAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | ProviderHost.ProviderHost;

export const MiniMaxDriver: ProviderDriver<MiniMaxSettings, MiniMaxDriverEnv, MiniMaxUsageEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "MiniMax Code",
    supportsMultipleInstances: true,
  },
  usage: miniMaxUsageReader,
  configSchema: MiniMaxSettings,
  defaultConfig: (): MiniMaxSettings => decodeMiniMaxSettings({}),
  create: Effect.fn("MiniMaxDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    usageAccess,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Use MiniMax's profile unless this instance explicitly supplied credentials.
    const baseEnv = { ...(yield* HostProcess.Environment) };
    for (const key of [
      "MINIMAX_API_KEY",
      "MINIMAX_AUTH_TOKEN",
      "MINIMAX_ACCESS_TOKEN",
      "MCODE_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
    ])
      delete baseEnv[key];
    const processEnv = yield* mergeProviderInstanceEnvironment(environment, baseEnv);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies MiniMaxSettings;
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MiniMaxSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialMiniMaxProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkMiniMaxProviderStatus(effectiveConfig, processEnv, usageAccess).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build MiniMax snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(MiniMaxProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeMiniMaxAdapter }) =>
        makeMiniMaxAdapter(instanceId, effectiveConfig, processEnv),
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverSkills(effectiveConfig, processEnv, cwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "MiniMax workspace skill discovery failed.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machine, skills]) => ({
                ...machine,
                skills,
                slashCommandsPending: false,
              })),
            ),
      miniMaxControl: yield* makeMiniMaxControl(effectiveConfig.binaryPath, processEnv),
      textGeneration: yield* makeTextGeneration(effectiveConfig.binaryPath, processEnv),
    } satisfies ProviderInstance;
  }),
};

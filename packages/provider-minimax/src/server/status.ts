import {
  buildServerProvider,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { MiniMaxModel, modelCapabilities } from "./options.ts";
import { ServerProviderSkill } from "@t3tools/contracts/server";
import { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as ChildProcess from "effect/process/ChildProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { MiniMaxSettings } from "../settings.ts";

const Inspection = Schema.Struct({
  models: Schema.Array(MiniMaxModel),
  version: Schema.String,
  status: Schema.String,
  managed: Schema.Boolean,
  source: Schema.optional(Schema.String),
  quota: Schema.optional(Schema.String),
  tier: Schema.optional(Schema.String),
  windows: Schema.Array(ServerProviderUsageWindow),
});
const decodeCatalog = Schema.decodeEffect(Schema.fromJsonString(Inspection));
const decodeSkills = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(ServerProviderSkill)));
const capabilities = modelCapabilities();
export const discoverSkills = Effect.fn("MiniMax.skills")(
  function* (settings: MiniMaxSettings, environment: NodeJS.ProcessEnv, cwd: string) {
    const env = providerProbeEnvironment(environment);
    const cmd = yield* resolveSpawnCommand(settings.binaryPath, ["--skills"], { env });
    const result = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(cmd.command, cmd.args, {
        env,
        cwd,
        extendEnv: false,
        shell: cmd.shell,
        stdin: "ignore",
      }),
    );
    if (result.code !== 0) return yield* Effect.fail("MiniMax skill discovery failed");
    return yield* decodeSkills(result.stdout.trim());
  },
  Effect.scoped,
  Effect.timeout(12000),
);
const snapshot = Effect.fn("MiniMax.snapshot")(function* (
  settings: MiniMaxSettings,
  installed: boolean,
  message?: string,
  info?: typeof Inspection.Type,
  usage = false,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const auth =
    info?.status === "needs-login"
      ? "unauthenticated"
      : info?.managed || info?.status === "ready"
        ? "authenticated"
        : "unknown";
  const selected = info?.models.find((m) => m.selected);
  const describe = (m: typeof MiniMaxModel.Type) => {
    const [provider, ...parts] = m.slug.split("/");
    const id = parts.join("/");
    const label = m.name === id ? id : m.name + " (" + id + ")";
    const route = provider?.startsWith("custom_provider:")
      ? provider.slice("custom_provider:".length) + " · Custom API"
      : provider === "minimax"
        ? "MiniMax account"
        : provider === "minimax_api"
          ? "MiniMax API"
          : provider;
    return label + " · " + route;
  };
  const label =
    auth === "unauthenticated"
      ? "Sign in required"
      : info?.source === "byok"
        ? "Custom API"
        : info?.tier || (info?.managed ? "MiniMax account" : undefined);
  return buildServerProvider({
    enabled: settings.enabled,
    checkedAt,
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
        {
          slug: "default",
          name: selected ? "Default · " + describe(selected) : "MiniMax Code default",
          isCustom: false,
          capabilities: selected ? modelCapabilities(selected) : capabilities,
        },
        ...(info?.models ?? []).map((m) => ({
          slug: m.slug,
          name: describe(m),
          // T3 reserves isCustom for local overrides. Native custom routes are discovered models.
          isCustom: false,
          capabilities: modelCapabilities(m),
        })),
      ],
      settings.customModels,
      capabilities,
    ),
    probe: {
      installed,
      version: info?.version ?? null,
      auth: { status: auth, ...(label ? { label, type: label } : {}) },
      ...(installed
        ? {
            usageLimits: !usage
              ? { checkedAt, windows: [], needsUsageAccess: true }
              : info?.windows.length
                ? { checkedAt, windows: info.windows }
                : {
                    checkedAt,
                    windows: [],
                    // Limits treats an unsupported account without a message as a normal empty state.
                    unavailable:
                      info?.quota === "not-subscribed" || info?.source === "byok"
                        ? { reason: "unsupported" }
                        : { reason: "probeFailed", message: "Token Plan quota unavailable" },
                  },
          }
        : {}),
      status: installed && auth !== "unauthenticated" ? "ready" : "warning",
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
  usageAccess: Effect.Effect<boolean> = Effect.succeed(false),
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
    return result.code === 0 && /^t3-mcode 5\b/.test(result.stdout);
  }).pipe(
    Effect.scoped,
    Effect.timeout(5000),
    Effect.orElseSucceed(() => false),
  );
  const usage = yield* usageAccess;
  const info = installed
    ? yield* Effect.gen(function* () {
        const env = providerProbeEnvironment(environment);
        const cmd = yield* resolveSpawnCommand(
          settings.binaryPath,
          [usage ? "--inspect-usage" : "--inspect"],
          { env },
        );
        const result = yield* spawnAndCollect(
          settings.binaryPath,
          ChildProcess.make(cmd.command, cmd.args, {
            env,
            extendEnv: false,
            shell: cmd.shell,
            stdin: "ignore",
          }),
        );
        if (result.code !== 0) return undefined;
        return yield* decodeCatalog(result.stdout.trim());
      }).pipe(
        Effect.scoped,
        Effect.timeout(8000),
        Effect.orElseSucceed(() => undefined),
      )
    : undefined;
  return yield* snapshot(
    settings,
    installed,
    installed
      ? undefined
      : "Run packages/provider-minimax/bridge/install.sh in the T3 Code source tree, then refresh.",
    info,
    usage,
  );
});

// Shared with the client settings form; keep schema code browser-safe.
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MiniMaxSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("~/.local/bin/t3-mcode").pipe(
      Schema.annotateKey({
        title: "Command",
        description:
          "MiniMax Code native bridge installed with packages/provider-minimax/bridge/install.sh.",
        providerSettingsForm: { placeholder: "~/.local/bin/t3-mcode", clearWhenEmpty: "omit" },
      }),
    ),
    advisorModel: Schema.optional(Schema.String).pipe(
      Schema.annotateKey({
        title: "Advisor model",
        description:
          "Optional MiniMax Code provider/model. The agent can send conversation context to this second model for advice. Leave empty to disable.",
        providerSettingsForm: { placeholder: "provider/model", clearWhenEmpty: "omit" },
      }),
    ),
    autoPermissions: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Auto permissions",
        providerSettingsForm: { control: "switch" },
        description:
          "Allow MiniMax to classify supervised actions automatically in new sessions. Full access still takes precedence.",
      }),
    ),
    memory: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Memory",
        providerSettingsForm: { control: "switch" },
        description:
          "Enable native MiniMax memory where permitted and /memory project notes. New conversations can receive saved context.",
      }),
    ),
    bunny: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Bunny coordinator",
        providerSettingsForm: { control: "switch" },
        description:
          "Allow /bunny to send explicit requests to the shared MiniMax coordinator. Its history and task list span projects.",
      }),
    ),
    usageT3Only: Schema.optional(Schema.Boolean).pipe(
      Schema.annotateKey({
        title: "Only count T3 Code sessions",
        providerSettingsForm: { control: "switch" },
        description:
          "With Show in Usage enabled, include only MiniMax sessions run by T3 Code. Turn off to include all sessions in this profile.",
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "autoPermissions", "memory", "bunny", "advisorModel", "usageT3Only"],
  },
);
export type MiniMaxSettings = typeof MiniMaxSettings.Type;

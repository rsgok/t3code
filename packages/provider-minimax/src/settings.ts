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
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "advisorModel"],
  },
);
export type MiniMaxSettings = typeof MiniMaxSettings.Type;

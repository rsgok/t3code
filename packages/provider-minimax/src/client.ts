import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { MiniMaxSettings } from "./settings.ts";

export const minimaxClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("minimax"),
  label: "MiniMax Code",
  settingsSchema: MiniMaxSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#DE355F", dark: "#FF7795" },
    paths: [{ d: "M1 19V5h3l4 7 4-7 4 7 4-7h3v14h-3v-8l-4 7-4-7-4 7-4-7v8Z" }],
  },
});

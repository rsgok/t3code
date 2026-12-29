import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";

export const MiniMaxModel = Schema.Struct({
  slug: Schema.NonEmptyString,
  selected: Schema.optional(Schema.Boolean),
  name: Schema.NonEmptyString,
  effort: Schema.optional(Schema.String),
  efforts: Schema.optional(Schema.Array(Schema.String)),
  context: Schema.optional(Schema.Number),
  windows: Schema.optional(Schema.Array(Schema.Number)),
  costly: Schema.optional(Schema.Array(Schema.Number)),
});
export function modelCapabilities(model?: typeof MiniMaxModel.Type) {
  const descriptors: ProviderOptionDescriptor[] = [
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
    {
      id: "permission",
      label: "Supervised policy",
      type: "select",
      currentValue: "inherit",
      options: [
        { id: "inherit", label: "Provider default", isDefault: true },
        { id: "ask", label: "Ask" },
        { id: "auto", label: "Auto" },
      ],
    },
  ];
  if (model?.efforts?.length) {
    const selected = model.effort ?? model.efforts[0];
    descriptors.push({
      id: "thinking",
      label: "Thinking",
      type: "select",
      currentValue: selected,
      options: model.efforts.map((id) => ({
        id,
        label: id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1),
        isDefault: id === selected,
      })),
    });
  }
  if (model?.windows && model.windows.length > 1) {
    const selected = model.context ?? model.windows[0];
    descriptors.push({
      id: "contextWindow",
      label: "Context window",
      type: "select",
      currentValue: String(selected),
      options: model.windows.map((n) => ({
        id: String(n),
        label:
          (n >= 1000000 ? n / 1000000 + "M" : n / 1000 + "K") +
          (model.costly?.includes(n) ? " · higher usage" : ""),
        isDefault: n === selected,
      })),
    });
  }
  return createModelCapabilities({ optionDescriptors: descriptors });
}
export const selectedOptions = (model: ModelSelection) => ({
  effort: getModelSelectionStringOptionValue(model, "thinking"),
  window: getModelSelectionStringOptionValue(model, "contextWindow"),
  permission: getModelSelectionStringOptionValue(model, "permission"),
});

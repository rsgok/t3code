// Built alongside MiniMax's native tools. T3 owns publication and the
// attachment reference. The model and runtime only get a success or error.
export function livingUiTool(Type, publish) {
  const name = "html_render";
  return {
    def: {
      name,
      label: "Living UI",
      description:
        "Show a working, interactive HTML component directly in this T3 chat. Use for interactive answers, calculators, charts, demos and visualizations. Supply a complete self-contained document with inline CSS and JavaScript, accessible controls, responsive layout, and no external dependencies. Let content determine height, never use vh, vb, vmax or height:100% on html/body. Do not start a server or repeat the HTML in your reply. The user sees the result inline. Local interaction stays inside the page.",
      schema: Type.Object(
        {
          title: Type.String({ minLength: 1, maxLength: 200 }),
          height: Type.Integer({
            minimum: 80,
            maximum: 2000,
            description: "Initial height in CSS pixels.",
          }),
          html: Type.String({ minLength: 1, maxLength: 512000 }),
        },
        { additionalProperties: false },
      ),
      executionMode: "sequential",
      loading: "default",
    },
    impl: {
      async execute(ctx, input, signal) {
        const error = await publish(ctx, input, signal);
        const text =
          error ?? "Displayed in the conversation. Only add information the page does not show.";
        return { tool_name: name, text, content: [{ type: "text", text }], isError: !!error };
      },
    },
  };
}

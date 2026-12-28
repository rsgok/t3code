import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

const readFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);
const rejection = (text: string) =>
  Option.match(readFailure(text), {
    onSome: (failure) => failure.message,
    onNone: () => text,
  }).slice(0, 900) || "T3 rejected this HTML page.";

export const RenderFrame = Schema.Struct({
  type: Schema.Literal("render"),
  turnId: Schema.String,
  requestId: Schema.String,
  title: Schema.String,
  height: Schema.Number,
  html: Schema.String,
});

// Keep the thread credential in T3. The bridge can only send inline markup,
// never a file path, an attachment id, a destination thread, or an MCP method.
export const publishLivingUi = Effect.fn("MiniMax.publishLivingUi")(
  function* (
    sessions: McpProviderSessions["Service"],
    threadId: ThreadId,
    session: McpProviderSessionConfig,
    frame: typeof RenderFrame.Type,
  ) {
    const input = { title: frame.title, height: frame.height, html: frame.html };
    const client = yield* McpClient.make({ name: "t3-code-minimax", version: "1.0.0" }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.http({
          url: session.endpoint,
          protocol: McpProtocol.v2025_06_18,
          headers: { authorization: session.authorizationHeader },
        }),
      ),
    );
    const tool = (yield* client.listTools()).find((t) => t.name === HTML_RENDER_TOOL_NAME);
    if (!tool) return { error: "T3 does not offer HTML in this thread." } as const;
    const result = yield* client.callTool({ tool, arguments: input });
    if (result.isError) {
      const text = result.content.find((part) => part.type === "text");
      return {
        error: text?.type === "text" ? rejection(text.text) : "T3 rejected this HTML page.",
      } as const;
    }
    // Only reference a page that the server just published in the calling thread.
    const page = yield* sessions.takeHtmlRender(threadId, input);
    if (!page) return { error: "No saved page was returned by T3." } as const;
    return { page } as const;
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.timeout(25000),
  Effect.orElseSucceed(
    () =>
      ({ error: "T3 could not publish this HTML page. Check the connection and retry." }) as const,
  ),
);

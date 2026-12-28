import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderRef,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { makeStdioRpc } from "@t3tools/provider-core/server/stdioRpc";
import { AgentScope, createScopeStopper, trackAgentProcess } from "@t3tools/shared/AgentScope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { MiniMaxSettings } from "../settings.ts";
import { MiniMaxProviderCapabilities as capabilities } from "./capabilities.ts";

const driver = ProviderDriverKind.make("minimax");
const ref = (nativeId: string): OrchestrationV2ProviderRef => ({
  driver,
  nativeId,
  strength: "strong",
});
const error = (detail: string) => new Adapter.ProviderAdapterProtocolError({ driver, detail });
class RpcError extends Schema.TaggedError<RpcError>()("MiniMaxRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return (
      this.detail ??
      `MiniMax Code ${this.operation} failed. Check the bridge path and Node installation.`
    );
  }
}
class Timeout extends Schema.TaggedError<Timeout>()("MiniMaxTimeout", {
  operation: Schema.String,
  timeoutMs: Schema.Number,
}) {
  override get message() {
    return `MiniMax Code ${this.operation} timed out`;
  }
}
const connect = makeStdioRpc("t3-mcode", RpcError, Timeout);
const isHello = Schema.is(Schema.Struct({ protocol: Schema.Literal(1) }));
const optionalText = Schema.optional(Schema.String);
const Tool = Schema.Struct({
  id: optionalText,
  name: Schema.String,
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
});
const Step = Schema.Struct({
  id: Schema.String,
  header: optionalText,
  question: Schema.String,
  selectionMode: Schema.Unknown,
  options: Schema.optional(
    Schema.Array(Schema.Struct({ label: Schema.String, description: optionalText })),
  ),
});
const Frame = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["delta", "message"]),
    turnId: Schema.String,
    itemId: optionalText,
    text: optionalText,
    thinking: optionalText,
    tools: Schema.optional(Schema.Array(Tool)),
  }),
  Schema.Struct({
    type: Schema.Literal("request"),
    turnId: Schema.String,
    requestId: Schema.String,
    tool: optionalText,
    description: optionalText,
    input: optionalText,
    reason: optionalText,
    rules: Schema.optional(Schema.Array(Schema.String)),
    steps: Schema.optional(Schema.Array(Step)),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    turnId: Schema.String,
    status: Schema.String,
    answer: Schema.optional(Schema.NullOr(Schema.String)),
    error: optionalText,
  }),
]);
const decodeFrame = Schema.decodeUnknownEffect(Frame);

interface Pending {
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
}
interface Item {
  key: string;
  startedAt: DateTime.Utc;
  ordinal: number;
  text: string;
  kind: "assistant_message" | "reasoning" | "tool_call";
  done: boolean;
  tool?: typeof Tool.Type;
}
interface Turn {
  input: Adapter.ProviderAdapterTurnInput;
  nativeId: string;
  entity: OrchestrationV2ProviderTurn;
  items: Map<string, Item>;
  pending: Map<string, Pending>;
  ordinal: number;
}
export type MiniMaxAdapterDriverEnv =
  | SecureRandom.SecureRandom
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner;

export const makeMiniMaxAdapter = Effect.fn("makeMiniMaxAdapter")(function* (
  instanceId: ProviderInstanceId,
  settings: MiniMaxSettings,
  environment: NodeJS.ProcessEnv,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const agentScope = yield* AgentScope;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return Adapter.ProviderAdapter.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("MiniMax.getCapabilities")(() => Effect.succeed(capabilities)),
    planSelectionTransition: Effect.fn("MiniMax.planSelectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession: Effect.fn("MiniMax.open")(function* (
      input: Adapter.ProviderAdapterOpenSessionInput,
    ) {
      const { providerSessionId, runtimePolicy } = input;
      if (
        runtimePolicy.interactionMode === "plan" ||
        !["approval-required", "full-access"].includes(runtimePolicy.runtimeMode)
      )
        return yield* error("Unsupported MiniMax runtime policy");
      const scope = yield* Effect.scope;
      const cwd = runtimePolicy.cwd ?? host.paths.cwd;
      const env = { ...environment, T3CODE_THREAD_ID: input.threadId };
      const launch = yield* agentScope.wrap({
        name: "minimax",
        command: settings.binaryPath,
        args: [],
        env,
        threadId: input.threadId,
      });
      const unit = launch.unit;
      const stopper = createScopeStopper(agentScope, unit);
      yield* Effect.addFinalizer(() => stopper.stop());
      const connection = yield* connect({
        command: launch.command,
        args: launch.args,
        cwd,
        env,
        hold: (pid) =>
          unit === undefined
            ? trackAgentProcess(agentScope, scope, pid, "minimax", input.threadId)
            : agentScope.hold(unit, pid),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((e) => error(e.message)),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopper.beginTeardown));
      const track = host.trackAgent;
      if (track)
        yield* Effect.acquireRelease(Effect.sync(track), (release) => Effect.sync(release));
      const rpc = (record: Record<string, unknown>) =>
        connection.request(record).pipe(
          Effect.tapError((e) =>
            e._tag === "MiniMaxTimeout" ? connection.terminate : Effect.void,
          ),
          Effect.mapError((e) => error(e.message)),
        );
      const hello = yield* rpc({ type: "open", mode: runtimePolicy.runtimeMode });
      if (!isHello(hello)) return yield* error("Unsupported MiniMax bridge version");
      const now = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities,
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        Adapter.ProviderAdapterEvent,
        Adapter.ProviderAdapterError
      >();
      const emit = (event: Adapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      // A fast bridge can publish tokens or a terminal before the prompt response is consumed.
      const serial = (yield* Semaphore.make(1)).withPermits(1);
      let thread: OrchestrationV2ProviderThread | undefined;
      let active: Turn | undefined;
      const register = Effect.fn("MiniMax.thread")(function* (
        opts: Adapter.ProviderAdapterEnsureThreadInput,
      ) {
        if (active) return yield* error("Cannot switch a running MiniMax session");
        const old = opts.existingProviderThread;
        const sessionId = opts.forceNewNativeThread
          ? undefined
          : (old?.nativeThreadRef?.nativeId ?? input.initialNativeThreadId);
        // T3 allocates a placeholder provider thread before its first native turn.
        if (input.requireExistingSession && !sessionId)
          return yield* error("Missing native MiniMax session id");
        const id = yield* rpc({ type: "thread", sessionId, model: opts.modelSelection.model });
        if (typeof id !== "string" || !id || (sessionId && id !== sessionId))
          return yield* error("Invalid MiniMax session identity");
        const at = yield* DateTime.now;
        thread = {
          id:
            old?.id ?? ids.derive.providerThread({ driver, nativeThreadId: instanceId + ":" + id }),
          driver,
          providerInstanceId: instanceId,
          ownerNodeId: null,
          nativeConversationHeadRef: null,
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          createdAt: at,
          ...old,
          providerSessionId,
          appThreadId: opts.threadId,
          nativeThreadRef: ref(id),
          status: "idle",
          updatedAt: at,
        };
        yield* emit({ type: "provider_thread.updated", driver, providerThread: thread });
        return thread;
      });
      const update = Effect.fn("MiniMax.update")(function* (
        t: Turn,
        running: boolean,
        at: DateTime.Utc,
        lastError: string | null = null,
      ) {
        const base = thread ?? t.input.providerThread;
        thread = {
          ...base,
          status: running ? "active" : "idle",
          firstRunOrdinal: base.firstRunOrdinal ?? t.input.runOrdinal,
          lastRunOrdinal: t.input.runOrdinal,
          updatedAt: at,
        };
        session = {
          ...session,
          status: running ? "running" : lastError ? "error" : "ready",
          model: t.input.modelSelection.model,
          updatedAt: at,
          lastError,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: t.input.threadId,
          providerTurn: t.entity,
        });
        yield* emit({ type: "provider_thread.updated", driver, providerThread: thread });
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });
      const common = (t: Turn) => ({
        threadId: t.input.threadId,
        runId: t.input.runId,
        providerThreadId: t.entity.providerThreadId,
        providerTurnId: t.entity.id,
      });
      const publish = Effect.fnUntraced(function* (
        t: Turn,
        it: Item,
        at: DateTime.Utc,
        status: "running" | "completed" | "failed" | "interrupted",
      ) {
        const nativeItemId = t.nativeId + ":" + it.key;
        const identity = { driver, nativeItemId };
        const nodeId = ids.derive.nodeFromProviderItem(identity);
        const streaming = status === "running";
        const completedAt = streaming ? null : at;
        const shared = {
          ...common(t),
          nativeItemRef: ref(nativeItemId),
          startedAt: it.startedAt,
          status,
          completedAt,
        };
        const base = {
          ...shared,
          id: ids.derive.turnItemFromProviderItem(identity),
          nodeId,
          parentItemId: null,
          ordinal: it.ordinal,
          updatedAt: at,
          title: null,
        };
        const root = t.input.rootNodeId;
        yield* emit({
          type: "node.updated",
          driver,
          node: {
            ...shared,
            id: nodeId,
            kind: it.kind,
            rootNodeId: root,
            parentNodeId: root,
            countsForRun: false,
            runtimeRequestId: null,
            checkpointScopeId: null,
          },
        });
        const text = it.text;
        if (it.kind === "assistant_message") {
          const messageId = ids.derive.messageFromProviderItem(identity);
          yield* emit({
            type: "message.updated",
            driver,
            message: {
              id: messageId,
              threadId: t.input.threadId,
              runId: t.input.runId,
              nodeId,
              role: "assistant",
              text,
              attachments: [],
              streaming,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: it.startedAt,
              updatedAt: at,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: { ...base, type: "assistant_message", messageId, text, streaming },
          });
        } else if (it.kind === "reasoning") {
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: { ...base, type: "reasoning", text, streaming },
          });
        } else if (it.tool) {
          const { name, input: args, output, error: failure } = it.tool;
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...base,
              type: "dynamic_tool",
              toolName: name,
              title: name,
              input: args ?? {},
              output: failure ?? output,
            },
          });
        }
        it.done = !streaming;
      });
      const item = (t: Turn, kind: Item["kind"], id: string, at: DateTime.Utc): Item => {
        const key = kind + ":" + id;
        const existing = t.items.get(key);
        if (existing) return existing;
        const it = { key, kind, text: "", startedAt: at, ordinal: ++t.ordinal, done: false };
        t.items.set(key, it);
        return it;
      };
      const interaction = Effect.fn("MiniMax.interaction")(function* (
        t: Turn,
        p: Pending,
        state: "pending" | "resolved" | "cancelled",
        at: DateTime.Utc,
      ) {
        const resolvedAt = state === "pending" ? null : at;
        const status =
          state === "pending" ? "waiting" : state === "resolved" ? "completed" : "cancelled";
        yield* emit({
          type: "runtime_request.updated",
          driver,
          threadId: t.input.threadId,
          runtimeRequest: { ...p.request, status: state, resolvedAt },
        });
        yield* emit({
          type: "node.updated",
          driver,
          node: { ...p.node, status, completedAt: resolvedAt },
        });
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: { ...p.item, status, completedAt: resolvedAt, updatedAt: at },
        });
        if (resolvedAt) t.pending.delete(p.request.id);
      });
      const handle = Effect.fnUntraced(function* (frame: typeof Frame.Type) {
        const t = active;
        if (!t || frame.turnId !== t.nativeId) return;
        const at = yield* DateTime.now;
        if (frame.type === "request") {
          const nativeRequestId = frame.requestId;
          const requestId = yield* ids.allocate.runtimeRequest({
            driver,
            providerTurnId: t.entity.id,
            nativeRequestId,
          });
          const nodeId = ids.derive.approvalNode({ requestId });
          const root = t.input.rootNodeId;
          const title = frame.tool || "MiniMax Code";
          const kind = frame.steps
            ? "user_input"
            : /edit|write|patch/i.test(title)
              ? "file-change"
              : "command";
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: t.entity.id,
            nativeRequestRef: ref(nativeRequestId),
            kind,
            status: "pending",
            responseCapability: { type: "live", providerSessionId },
            createdAt: at,
            resolvedAt: null,
          };
          const shared = {
            ...common(t),
            nativeItemRef: ref(nativeRequestId),
            status: "waiting" as const,
            startedAt: at,
            completedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            ...shared,
            id: nodeId,
            kind: frame.steps ? "user_input_request" : "approval_request",
            parentNodeId: root,
            rootNodeId: root,
            countsForRun: false,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
          };
          const base = {
            ...shared,
            id: ids.derive.approvalTurnItem({ requestId }),
            nodeId,
            requestId,
            title,
            parentItemId: null,
            ordinal: ++t.ordinal,
            updatedAt: at,
          };
          const turnItem: OrchestrationV2TurnItem = frame.steps
            ? {
                ...base,
                type: "user_input_request",
                questions: frame.steps.map((s) => ({
                  id: s.id,
                  header: s.header || title,
                  question: s.question,
                  multiSelect: s.selectionMode === "multiple" || s.selectionMode === 1,
                  options: (s.options ?? []).map((o) => ({
                    label: o.label,
                    description: o.description || o.label,
                  })),
                })),
              }
            : {
                ...base,
                type: "approval_request",
                requestKind: kind === "file-change" ? kind : "command",
                prompt:
                  [frame.description, frame.input, frame.reason, ...(frame.rules ?? [])]
                    .filter(Boolean)
                    .join("\n") || title,
              };
          const p = { node, request, item: turnItem };
          t.pending.set(requestId, p);
          yield* interaction(t, p, "pending", at);
          return;
        }
        if (frame.type === "terminal") {
          const status =
            frame.status === "cancelled"
              ? "interrupted"
              : frame.status === "succeeded"
                ? "completed"
                : "failed";
          if (
            frame.answer &&
            ![...t.items.values()].some((it) => it.kind === "assistant_message" && it.text)
          ) {
            item(t, "assistant_message", "final", at).text = frame.answer;
          }
          for (const it of t.items.values()) if (!it.done) yield* publish(t, it, at, status);
          for (const p of t.pending.values()) yield* interaction(t, p, "cancelled", at);
          const failure =
            status === "failed"
              ? {
                  class: "provider_error" as const,
                  message: (frame.error?.trim() || "MiniMax Code failed").slice(0, 4096),
                  code: null,
                  retryable: null,
                }
              : null;
          t.entity = { ...t.entity, status, completedAt: at };
          yield* update(t, false, at, failure?.message ?? null);
          active = undefined;
          yield* emit({
            type: "turn.terminal",
            driver,
            providerThreadId: t.entity.providerThreadId,
            providerTurnId: t.entity.id,
            runOrdinal: t.input.runOrdinal,
            ...(failure
              ? { status: "failed" as const, failure, failureItemOrdinal: ++t.ordinal }
              : {
                  status:
                    status === "interrupted" ? ("interrupted" as const) : ("completed" as const),
                  failure: null,
                }),
            threadDisposition: "reusable",
          });
          return;
        }
        for (const kind of ["reasoning", "assistant_message"] as const) {
          const part = kind === "reasoning" ? frame.thinking : frame.text;
          if (!part) continue;
          const it = item(t, kind, frame.itemId ?? "main", at);
          if (it.done && frame.type === "delta") continue;
          it.text = frame.type === "message" ? part : it.text + part;
          yield* publish(t, it, at, frame.type === "message" ? "completed" : "running");
        }
        for (const tool of frame.tools ?? []) {
          if (!tool.id) continue;
          const it = item(t, "tool_call", tool.id, at);
          if (it.done) continue;
          it.tool = { ...it.tool, ...tool, input: tool.input ?? it.tool?.input };
          const state = String(tool.status).toLowerCase();
          yield* publish(
            t,
            it,
            at,
            tool.error || ["3", "failed", "error"].includes(state)
              ? "failed"
              : tool.output !== undefined ||
                  ["2", "completed", "succeeded", "success"].includes(state)
                ? "completed"
                : "running",
          );
        }
      });
      yield* Stream.fromQueue(connection.events).pipe(
        Stream.runForEach((record) =>
          decodeFrame(record).pipe(Effect.flatMap((frame) => serial(handle(frame)))),
        ),
        Effect.catch((e) => Queue.fail(events, error(e.message))),
        Effect.forkIn(scope),
      );
      const prompt = (message: Adapter.ProviderAdapterTurnInput["message"]) =>
        providerMessageTextWithAttachmentPaths({
          text: message.text,
          attachments: message.attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
      const runtime: Adapter.ProviderAdapterSessionRuntime = {
        driver,
        instanceId,
        providerSessionId,
        get providerSession() {
          return session;
        },
        events: Stream.fromQueue(events),
        canResumeAfterRestart: true,
        backgroundTasksEndWithProcess: true,
        ensureThread: (opts) => serial(register(opts)),
        resumeThread: (opts) =>
          serial(
            register({
              threadId: opts.threadId ?? opts.providerThread.appThreadId ?? input.threadId,
              existingProviderThread: opts.providerThread,
              modelSelection: opts.modelSelection ?? input.modelSelection,
              runtimePolicy: opts.runtimePolicy ?? runtimePolicy,
            }),
          ),
        startTurn: (opts) =>
          serial(
            Effect.gen(function* () {
              const sessionId = thread?.nativeThreadRef?.nativeId;
              if (
                active ||
                !sessionId ||
                opts.providerThread.id !== thread?.id ||
                opts.runtimePolicy.runtimeMode !== runtimePolicy.runtimeMode ||
                opts.runtimePolicy.interactionMode === "plan"
              )
                return yield* error("No matching idle MiniMax session");
              const text = yield* prompt(opts.message);
              const nativeId = "turn_" + (yield* secureRandom.uuidV7());
              const at = yield* DateTime.now;
              const entity: OrchestrationV2ProviderTurn = {
                id: ids.derive.providerTurn({ driver, nativeTurnId: nativeId }),
                providerThreadId: opts.providerThread.id,
                nodeId: opts.rootNodeId,
                runAttemptId: opts.attemptId,
                nativeTurnRef: ref(nativeId),
                nativeThreadRef: ref(sessionId),
                ordinal: opts.providerTurnOrdinal,
                status: "running",
                startedAt: at,
                completedAt: null,
              };
              if (opts.onPromptOffer) yield* opts.onPromptOffer;
              yield* rpc({
                type: "prompt",
                sessionId,
                turnId: nativeId,
                text,
                model: opts.modelSelection.model,
              }).pipe(Effect.onInterrupt(() => connection.terminate));
              active = {
                input: opts,
                nativeId,
                entity,
                items: new Map(),
                pending: new Map(),
                ordinal: opts.providerTurnOrdinal * 100,
              };
              yield* update(active, true, at);
            }),
          ),
        steerTurn: (opts) =>
          serial(
            Effect.gen(function* () {
              if (!active || active.entity.id !== opts.providerTurnId)
                return yield* error("No matching turn to steer");
              yield* rpc({
                type: "steer",
                turnId: active.nativeId,
                text: yield* prompt(opts.message),
              });
              yield* emit({
                type: "steer.updated",
                driver,
                threadId: opts.threadId,
                runId: opts.runId,
                messageId: opts.message.messageId,
                status: "completed",
              });
            }),
          ),
        interruptTurn: (opts) =>
          serial(
            Effect.gen(function* () {
              if (active?.entity.id === opts.providerTurnId)
                yield* rpc({ type: "abort", turnId: active.nativeId });
            }),
          ),
        respondToRuntimeRequest: (opts) =>
          serial(
            Effect.gen(function* () {
              const t = active;
              const p = t?.pending.get(opts.requestId);
              if (!t || !p) return yield* error("MiniMax request expired");
              const answers =
                opts.answers &&
                Object.fromEntries(
                  Object.entries(opts.answers).map(([key, value]) => [
                    key,
                    Array.isArray(value) ? value : typeof value === "string" ? [value] : [],
                  ]),
                );
              yield* rpc({
                type: "reply",
                turnId: t.nativeId,
                requestId: p.request.nativeRequestRef?.nativeId,
                answers,
                approved:
                  opts.decision === "accept" ||
                  opts.decision === "acceptForSession" ||
                  opts.decision === "acceptAlways",
              });
              yield* interaction(t, p, "resolved", yield* DateTime.now);
            }),
          ),
        readThreadSnapshot: () => Effect.fail(error("Native snapshot unavailable")),
        rollbackThread: () => Effect.fail(error("MiniMax rollback unavailable")),
        forkThread: () => Effect.fail(error("MiniMax fork unavailable")),
      };
      return runtime;
    }),
  });
});

import { projectTool } from "./toolItems.ts";
import { selectedOptions } from "./options.ts";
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
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { RenderFrame, publishLivingUi } from "./livingUi.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { makeStdioRpc } from "@t3tools/provider-core/server/stdioRpc";
import { AgentScope, createScopeStopper, trackAgentProcess } from "@t3tools/shared/AgentScope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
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
const isSnapshot = Schema.is(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String,
      time: Schema.Number,
    }),
  ),
);
const isHello = Schema.is(
  Schema.Struct({ protocol: Schema.Literal(5), livingUi: Schema.optional(Schema.Boolean) }),
);
const optionalText = Schema.optional(Schema.String);
const Tool = Schema.Struct({
  partial: optionalText,
  id: optionalText,
  name: Schema.String,
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
});
const Step = Schema.Struct({
  allowOther: Schema.optional(Schema.Boolean),
  id: Schema.String,
  header: optionalText,
  question: Schema.String,
  selectionMode: Schema.Unknown,
  options: Schema.optional(
    Schema.Array(Schema.Struct({ label: Schema.String, description: optionalText })),
  ),
});
const Task = Schema.Struct({
  type: Schema.Literal("task"),
  turnId: Schema.String,
  taskId: Schema.String,
  status: Schema.String,
  child: optionalText,
  title: Schema.String,
  prompt: optionalText,
  result: optionalText,
});
const Frame = Schema.Union([
  RenderFrame,
  Task,
  Schema.Struct({ type: Schema.Literal("settled"), turnId: Schema.String, taskId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    turnId: Schema.String,
    attempt: Schema.Number,
    limit: Schema.Number,
    delay: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("usage"),
    turnUsage: Schema.optional(TurnTokenUsage),
    turnId: Schema.String,
    usedTokens: Schema.Number,
    maxTokens: Schema.optional(Schema.Number),
    totalProcessedTokens: Schema.optional(Schema.Number),
  }),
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
    plan: optionalText,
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
    plan: optionalText,
    historyTurnId: optionalText,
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
  todoId?: Extract<OrchestrationV2TurnItem, { type: "todo_list" }>["planId"];
  input: Adapter.ProviderAdapterTurnInput;
  nativeId: string;
  entity: OrchestrationV2ProviderTurn;
  items: Map<string, Item>;
  pending: Map<string, Pending>;
  interrupted: Deferred.Deferred<void>;
  ordinal: number;
}
export type MiniMaxAdapterDriverEnv =
  | SecureRandom.SecureRandom
  | McpProviderSessions.McpProviderSessions
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner;

export const makeMiniMaxAdapter = Effect.fn("makeMiniMaxAdapter")(function* (
  instanceId: ProviderInstanceId,
  settings: MiniMaxSettings,
  environment: NodeJS.ProcessEnv,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sessions = yield* McpProviderSessions.McpProviderSessions;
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
      if (!["approval-required", "full-access"].includes(runtimePolicy.runtimeMode))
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
      const advisor = settings.advisorModel?.trim() || undefined;
      const hello = yield* rpc({
        type: "open",
        mode: runtimePolicy.runtimeMode,
        advisor,
        autoPermissions: settings.autoPermissions,
        memory: settings.memory,
        bunny: settings.bunny,
      });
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
      const publishPlan = Effect.fnUntraced(function* (
        t: Turn,
        markdown: string,
        at: DateTime.Utc,
      ) {
        const key = { driver, nativeItemId: t.nativeId + ":plan:" + t.ordinal };
        const nodeId = ids.derive.nodeFromProviderItem(key);
        const planId = yield* ids.allocate.plan({
          driver,
          threadId: t.input.threadId,
          runId: t.input.runId,
        });
        const base = {
          ...common(t),
          nativeItemRef: ref(key.nativeItemId),
          status: "completed" as const,
          startedAt: at,
          completedAt: at,
        };
        yield* emit({
          type: "node.updated",
          driver,
          node: {
            ...base,
            id: nodeId,
            kind: "plan",
            rootNodeId: t.input.rootNodeId,
            parentNodeId: t.input.rootNodeId,
            countsForRun: false,
            runtimeRequestId: null,
            checkpointScopeId: null,
          },
        });
        yield* emit({
          type: "plan.updated",
          driver,
          plan: {
            id: planId,
            threadId: t.input.threadId,
            runId: t.input.runId,
            nodeId,
            kind: "proposed_plan",
            status: "active",
            markdown: markdown,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...base,
            id: ids.derive.turnItemFromProviderItem(key),
            nodeId,
            parentItemId: null,
            ordinal: ++t.ordinal,
            title: null,
            updatedAt: at,
            type: "proposed_plan",
            planId,
            markdown: markdown,
            streaming: false,
          },
        });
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
          const projection = projectTool(it.tool);
          if (projection?.type === "todo_list") {
            const planId =
              t.todoId ??
              (yield* ids.allocate.plan({
                driver,
                threadId: t.input.threadId,
                runId: t.input.runId,
              }));
            t.todoId = planId;
            const steps = projection.steps;
            yield* emit({
              type: "plan.updated",
              driver,
              plan: {
                id: planId,
                threadId: t.input.threadId,
                runId: t.input.runId,
                nodeId,
                kind: "todo_list",
                status: steps.every((step) => step.status === "completed") ? "completed" : "active",
                steps,
              },
            });
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: { ...base, ...projection, planId },
            });
            it.done = !streaming;
            return;
          }
          if (projection) {
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: { ...base, ...projection },
            });
            it.done = !streaming;
            return;
          }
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
      // An outliving task retains its originating run until the native delivery
      // turn (including the final assistant message) has drained.
      const background = new Map<string, Turn>();
      const taskEvent = Effect.fnUntraced(function* (
        t: Turn,
        f: typeof Task.Type,
        at: DateTime.Utc,
      ) {
        const first = !background.has(f.taskId);
        const running = f.status === "running";
        const status = running
          ? "running"
          : f.status === "succeeded"
            ? "completed"
            : f.status === "canceled"
              ? "interrupted"
              : "failed";
        if (first) {
          if (![...background.values()].includes(t))
            yield* emit({
              type: "background_work.updated",
              driver,
              providerTurnId: t.entity.id,
              pending: true,
            });
          background.set(f.taskId, t);
        }
        const baseThread = thread ?? t.input.providerThread;
        const info = { driver, nativeItemId: t.nativeId + ":task:" + f.taskId };
        const nodeId = ids.derive.nodeFromProviderItem(info);
        const childThreadId = f.child
          ? ids.derive.subagentThread({ driver, nativeThreadId: instanceId + ":" + f.child })
          : undefined;
        const pending = (baseThread.pendingBackgroundTasks ?? []).filter(
          (task) => task.taskId !== f.taskId,
        );
        if (running)
          pending.push(
            childThreadId
              ? {
                  kind: "subagent",
                  childThreadId,
                  taskId: f.taskId,
                  description: f.title,
                  providerInstanceId: instanceId,
                }
              : { kind: "background_task", taskId: f.taskId, description: f.title },
          );
        thread = { ...baseThread, pendingBackgroundTasks: pending, updatedAt: at };
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: thread,
          pendingBackgroundWork: true,
        });
        const meta = item(t, "tool_call", "task:" + f.taskId, at);
        meta.done = true;
        const shared = {
          ...common(t),
          status,
          startedAt: meta.startedAt,
          completedAt: running ? null : at,
          nativeItemRef: ref(f.child ?? f.taskId),
        } as const;
        const base = {
          ...shared,
          id: ids.derive.turnItemFromProviderItem(info),
          nodeId,
          ordinal: meta.ordinal,
          parentItemId: null,
          updatedAt: at,
          title: f.title,
        };
        const node = {
          ...shared,
          id: nodeId,
          rootNodeId: t.input.rootNodeId,
          parentNodeId: t.input.rootNodeId,
          countsForRun: false,
          runtimeRequestId: null,
          checkpointScopeId: null,
        };
        if (childThreadId) {
          const prompt = f.prompt || f.title;
          const childRoot = ids.derive.nodeFromProviderItem({
            driver,
            nativeItemId: info.nativeItemId + ":root",
          });
          if (first)
            yield* emit({
              type: "app_thread.created",
              driver,
              runId: t.input.runId,
              createOnly: true,
              appThread: makeSubagentChildThread({
                parentThread: t.input.appThread,
                childThreadId,
                parentNodeId: nodeId,
                activeProviderThreadId: null,
                providerInstanceId: instanceId,
                modelSelection: t.input.modelSelection,
                title: f.title,
                now: at,
                createdBy: "agent",
                creationSource: "provider",
              }),
            });
          const sub = {
            origin: "provider_native" as const,
            driver,
            providerInstanceId: instanceId,
            childThreadId,
            prompt,
            result: f.result ?? null,
          };
          yield* emit({ type: "node.updated", driver, node: { ...node, kind: "subagent" } });
          yield* emit({
            type: "subagent.updated",
            driver,
            subagent: {
              ...sub,
              id: nodeId,
              threadId: t.input.threadId,
              runId: t.input.runId,
              parentNodeId: t.input.rootNodeId,
              createdBy: "agent",
              providerThreadId: null,
              nativeTaskRef: shared.nativeItemRef,
              title: f.title,
              model: null,
              status,
              startedAt: meta.startedAt,
              completedAt: shared.completedAt,
              updatedAt: at,
            },
          });
          yield* emit({
            type: "node.updated",
            driver,
            node: {
              ...node,
              id: childRoot,
              kind: "root_turn",
              rootNodeId: childRoot,
              parentNodeId: null,
              threadId: childThreadId,
              runId: null,
              providerThreadId: null,
              providerTurnId: null,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: { ...base, ...sub, type: "subagent", subagentId: nodeId },
          });
          for (const role of ["user", "assistant"] as const) {
            const text = role === "user" ? (first ? prompt : undefined) : f.result;
            if (!text) continue;
            const key = { driver, nativeItemId: info.nativeItemId + ":" + role };
            const artifacts = makeSubagentConversationArtifacts({
              senderThreadId: t.input.threadId,
              messageId: ids.derive.messageFromProviderItem(key),
              turnItemId: ids.derive.turnItemFromProviderItem(key),
              threadId: childThreadId,
              rootNodeId: childRoot,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: ref(key.nativeItemId),
              role,
              text,
              ordinal: role === "user" ? 100 : 101,
              now: at,
            });
            yield* emit({ type: "message.updated", driver, message: artifacts.message });
            yield* emit({ type: "turn_item.updated", driver, turnItem: artifacts.turnItem });
          }
        } else {
          yield* emit({ type: "node.updated", driver, node: { ...node, kind: "tool_call" } });
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...base,
              type: "dynamic_tool",
              toolName: "background_task",
              input: { taskId: f.taskId },
              output: f.result ?? status,
            },
          });
        }
        if (!running)
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...base,
              id: ids.derive.turnItemFromProviderItem({
                driver,
                nativeItemId: info.nativeItemId + ":notice",
              }),
              ordinal: ++t.ordinal,
              type: "system_notice",
              message: f.title + " · " + status + (f.result ? "\n" + f.result.slice(0, 512) : ""),
            },
          });
      });
      const render = Effect.fn("MiniMax.render")(function* (frame: typeof RenderFrame.Type) {
        const turn = active;
        if (!turn || frame.turnId !== turn.nativeId) return;
        const sessionConfig = yield* sessions.read(turn.input.threadId);
        const result =
          hello.livingUi && sessionConfig?.providerInstanceId === instanceId
            ? yield* Effect.raceFirst(
                publishLivingUi(sessions, turn.input.threadId, sessionConfig, frame),
                Deferred.await(turn.interrupted),
              )
            : { error: "Living UI is unavailable in this session." };
        yield* serial(
          Effect.gen(function* () {
            if (!result || active !== turn || (yield* Deferred.isDone(turn.interrupted))) return;
            const at = yield* DateTime.now;
            const it = item(turn, "tool_call", "living-ui:" + frame.requestId, at);
            const failure = "error" in result ? result.error : undefined;
            it.tool = {
              name: "t3-code." + HTML_RENDER_TOOL_NAME,
              input: { title: frame.title, height: frame.height },
              ...("page" in result ? { output: { htmlRender: result.page } } : { error: failure }),
            };
            yield* publish(turn, it, at, failure ? "failed" : "completed");
            yield* rpc({
              type: "render_result",
              turnId: frame.turnId,
              requestId: frame.requestId,
              error: failure,
            });
          }),
        );
      });
      const handle = Effect.fnUntraced(function* (
        frame: Exclude<typeof Frame.Type, typeof RenderFrame.Type>,
      ) {
        const t =
          active?.nativeId === frame.turnId
            ? active
            : [...background.values()].find((value) => value.nativeId === frame.turnId);
        if (!t) return;
        const at = yield* DateTime.now;
        if (frame.type === "task") return yield* taskEvent(t, frame, at);
        if (frame.type === "settled") {
          if (background.get(frame.taskId) !== t) return;
          background.delete(frame.taskId);
          if (![...background.values()].includes(t))
            yield* emit({
              type: "background_work.updated",
              driver,
              providerTurnId: t.entity.id,
              pending: false,
            });
          return;
        }
        if (frame.type === "usage") {
          const { usedTokens, maxTokens, totalProcessedTokens } = frame;
          t.entity = {
            ...t.entity,
            ...(frame.turnUsage ? { turnTokenUsage: frame.turnUsage } : {}),
            tokenUsage: {
              usedTokens,
              ...(maxTokens ? { maxTokens } : {}),
              updatedAt: DateTime.formatIso(at),
            },
          };
          yield* emit({
            type: "provider_turn.updated",
            driver,
            threadId: t.input.threadId,
            providerTurn: t.entity,
          });
          thread = {
            ...(thread ?? t.input.providerThread),
            contextUsage: {
              usedTokens,
              ...(maxTokens ? { maxTokens } : {}),
              ...(totalProcessedTokens !== undefined ? { totalProcessedTokens } : {}),
            },
            updatedAt: at,
          };
          yield* emit({ type: "provider_thread.updated", driver, providerThread: thread });
          return;
        }
        if (frame.type === "retry") {
          const key = { driver, nativeItemId: t.nativeId + ":retry:" + t.ordinal };
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...common(t),
              nodeId: t.input.rootNodeId,
              id: ids.derive.turnItemFromProviderItem(key),
              parentItemId: null,
              ordinal: ++t.ordinal,
              status: "completed",
              nativeItemRef: ref(key.nativeItemId),
              startedAt: at,
              updatedAt: at,
              completedAt: at,
              title: null,
              type: "system_notice",
              message:
                "MiniMax retry " + frame.attempt + "/" + frame.limit + " in " + frame.delay + " ms",
            },
          });
          return;
        }
        if (frame.type === "request") {
          if (frame.plan?.trim()) yield* publishPlan(t, frame.plan, at);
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
                  ...(s.allowOther === undefined ? {} : { allowCustomAnswer: s.allowOther }),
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
          if (t !== active) return;
          if (frame.status === "succeeded" && frame.plan?.trim()) {
            yield* publishPlan(t, frame.plan, at);
          }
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
                  retryable: /timeout|overload|network|rate.limit|429|5\d\d/i.test(
                    frame.error ?? "",
                  )
                    ? true
                    : null,
                }
              : null;
          // A goal or questionnaire may finish on a later native turn. Anchor
          // history operations there while keeping the T3 run identity stable.
          t.entity = {
            ...t.entity,
            status,
            completedAt: at,
            ...(frame.historyTurnId ? { nativeTurnRef: ref(frame.historyTurnId) } : {}),
          };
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
          // The trusted publication callback above is the only source of HTML references.
          if (!tool.id || resolveT3McpToolId(tool.name) === HTML_RENDER_TOOL_NAME) continue;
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
        Stream.runForEach(
          Effect.fnUntraced(function* (record) {
            const frame = yield* decodeFrame(record);
            if (frame.type === "render") {
              // Wait for the prompt RPC to establish ownership. Leave interrupt
              // and approval RPCs available while T3 measures and saves the page.
              const current = yield* serial(Effect.sync(() => active?.nativeId === frame.turnId));
              if (current) yield* render(frame);
            } else yield* serial(handle(frame));
          }),
        ),
        Effect.catch((e) => Queue.fail(events, error(e.message))),
        Effect.forkIn(scope),
      );
      const prompt = Effect.fnUntraced(function* (
        message: Adapter.ProviderAdapterTurnInput["message"],
      ) {
        const attachments = [];
        for (const file of message.attachments) {
          if (!isProviderNativeImageAttachment(file)) continue;
          const filePath = host.resolveAttachmentPath(file);
          if (!filePath) return yield* error("MiniMax image unavailable: " + file.name);
          attachments.push({
            type: "image",
            fileName: file.name,
            filePath,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
          });
        }
        const text = yield* providerMessageTextWithAttachmentPaths({
          text: message.text,
          attachments: message.attachments.filter((file) => !isProviderNativeImageAttachment(file)),
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        return { text, ...(attachments.length ? { attachments } : {}) };
      });
      const startTurn = (opts: Adapter.ProviderAdapterTurnInput, compact = false) =>
        serial(
          Effect.gen(function* () {
            const sessionId = thread?.nativeThreadRef?.nativeId;
            if (
              active ||
              !sessionId ||
              opts.providerThread.id !== thread?.id ||
              opts.runtimePolicy.runtimeMode !== runtimePolicy.runtimeMode
            )
              return yield* error("No matching idle MiniMax session");
            const content = compact ? { text: "/compact" } : yield* prompt(opts.message);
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
              ...selectedOptions(opts.modelSelection),
              livingUi:
                hello.livingUi === true &&
                (yield* sessions.read(opts.threadId))?.providerInstanceId === instanceId,
              sessionId,
              turnId: nativeId,
              ...content,
              advisor,
              plan:
                opts.runtimePolicy.interactionMode === "plan" ||
                opts.modelSelection.options?.some((o) => o.id === "mode" && o.value === "plan") ===
                  true ||
                /^\s*\/plan(?:\s|$)/i.test(opts.message.text),
              model: opts.modelSelection.model,
            }).pipe(Effect.onInterrupt(() => connection.terminate));
            active = {
              input: opts,
              nativeId,
              entity,
              items: new Map(),
              pending: new Map(),
              interrupted: yield* Deferred.make<void>(),
              ordinal: opts.providerTurnOrdinal * 100,
            };
            yield* update(active, true, at);
          }),
        );
      const snapshot = Effect.fn("MiniMax.history")(function* (
        providerThread: OrchestrationV2ProviderThread,
        target?: Adapter.ProviderAdapterRollbackTarget,
      ) {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (!sessionId || active) return yield* error("MiniMax history requires an idle thread");
        const turnId =
          target?.type === "provider_turn"
            ? target.providerTurn.nativeTurnRef?.nativeId
            : undefined;
        if (
          target?.type === "provider_turn" &&
          (!turnId || target.providerTurn.providerThreadId !== providerThread.id)
        )
          return yield* error("Missing MiniMax rewind point");
        const rows = yield* rpc({
          type: target ? "rewind" : "snapshot",
          sessionId,
          turnId,
          start: target?.type === "thread_start",
        });
        if (!isSnapshot(rows)) return yield* error("Invalid MiniMax snapshot");
        const messages = rows.map((row) => {
          const at = row.time > 0 ? DateTime.makeUnsafe(row.time) : providerThread.createdAt;
          return {
            id: ids.derive.messageFromProviderItem({
              driver,
              nativeItemId: sessionId + ":" + row.id,
            }),
            threadId: providerThread.appThreadId ?? input.threadId,
            runId: null,
            nodeId: null,
            role: row.role,
            text: row.text,
            attachments: [],
            streaming: false,
            createdBy: row.role === "user" ? ("user" as const) : ("agent" as const),
            creationSource: "provider" as const,
            createdAt: at,
            updatedAt: at,
          };
        });
        return { providerThread, messages, runtimeRequests: [] };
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
        hasPendingBackgroundWork: Effect.sync(() => background.size > 0),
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
        startTurn: (opts) => startTurn(opts),
        compactThread: (opts) => startTurn(opts, true),
        steerTurn: (opts) =>
          serial(
            Effect.gen(function* () {
              if (!active || active.entity.id !== opts.providerTurnId)
                return yield* error("No matching turn to steer");
              yield* rpc({
                type: "steer",
                turnId: active.nativeId,
                ...(yield* prompt(opts.message)),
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
              if (active?.entity.id === opts.providerTurnId) {
                yield* Deferred.succeed(active.interrupted, undefined);
                yield* rpc({ type: "abort", turnId: active.nativeId });
              }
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
        readThreadSnapshot: (opts) => serial(snapshot(opts.providerThread)),
        rollbackThread: (opts) => serial(snapshot(opts.providerThread, opts.target)),
        forkThread: (opts) =>
          serial(
            Effect.gen(function* () {
              const source = opts.sourceProviderThread;
              const sessionId = source.nativeThreadRef?.nativeId;
              if (!sessionId || active) return yield* error("MiniMax fork requires an idle source");
              const turnId = opts.sourceProviderTurns?.find(
                (t) => t.id === opts.providerTurnId && t.providerThreadId === source.id,
              )?.nativeTurnRef?.nativeId;
              if (opts.providerTurnId && !turnId) return yield* error("Missing MiniMax fork point");
              const id = yield* rpc({ type: "fork", sessionId, turnId });
              if (typeof id !== "string" || !id || id === sessionId)
                return yield* error("Invalid MiniMax fork identity");
              const at = yield* DateTime.now;
              return yield* register({
                threadId: opts.targetThreadId,
                modelSelection: opts.modelSelection ?? input.modelSelection,
                runtimePolicy: opts.runtimePolicy ?? input.runtimePolicy,
                existingProviderThread: {
                  ...source,
                  id: ids.derive.providerThread({ driver, nativeThreadId: instanceId + ":" + id }),
                  providerSessionId,
                  appThreadId: opts.targetThreadId,
                  ownerNodeId: opts.ownerNodeId ?? null,
                  nativeThreadRef: ref(id),
                  nativeConversationHeadRef: null,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  pendingBackgroundTasks: [],
                  forkedFrom: {
                    providerThreadId: source.id,
                    ...(opts.providerTurnId ? { providerTurnId: opts.providerTurnId } : {}),
                  },
                  createdAt: at,
                  updatedAt: at,
                },
              });
            }),
          ),
      };
      return runtime;
    }),
  });
});

// Built as an additional entry point inside the pinned MiniMax Code source tree.
// Keep stdout exclusively for the same LF-delimited request/response transport as Pi.
import {
  inspectRuntime,
  discoverSkills,
  withSkills,
  generateText,
  selectModel,
  streamOutput,
} from "./t3-features.mjs";
import { control, failureHint } from "./t3-control.mjs";
import { history, inWorkspace } from "./t3-history.mjs";
import {
  quota,
  catalog,
  parseCommand,
  executeCommand,
  projectMemory,
  goalSummary,
} from "./t3-commands.mjs";
import * as NodeTimersPromises from "node:timers/promises";
import { livingUiTool } from "./t3-living-ui.mjs";
import * as NodeReadline from "node:readline";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import { prepareTuiDataDir } from "./runtime/data-dir.js";
import { createTuiRuntime, shutdownTuiRuntime } from "./runtime/lifecycle.js";
import { TuiRunCoordinator } from "./application/run-coordinator.js";
import { requireTuiAgentAccess } from "./application/login-gate.js";
import { parseAdvisorOverride, parseHeadlessModelOverride } from "./headless/model-selection.js";
import { MINIMAX_CODE_DEFAULT_AGENT_NAME } from "./product-context.js";

const write = process.stdout.write.bind(process.stdout);
console.log = console.info = console.debug = console.error;
const send = (value) => write(JSON.stringify(value) + "\n");
const workspace = NodeFS.realpathSync(process.cwd());
const version = __CLI_VERSION__;
let initialPolicy, memory, bunny, runtime, api, coordinator, session, active, closing;
const pending = new Map();
const taskServices = new Set();
const errorText = (error) => (error instanceof Error ? error.message : String(error));

const renders = new Map();
function publishHtml(ctx, input, signal) {
  const turn = active;
  if (
    !turn?.livingUi ||
    turn.stopped ||
    signal?.aborted ||
    ctx.sessionId !== session?.sessionId ||
    ctx.turnId !== turn.nativeId
  )
    return "Living UI needs an active T3 conversation.";
  const id = NodeCrypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      renders.delete(id);
      resolve(error);
    };
    const cancel = () => finish("HTML publication cancelled.");
    const timer = setTimeout(() => finish("T3 did not confirm HTML publication."), 35000);
    signal?.addEventListener("abort", cancel, { once: true });
    renders.set(id, { turn, finish, cancel });
    send({
      type: "render",
      turnId: turn.id,
      requestId: id,
      html: input.html,
      title: input.title,
      height: input.height,
    });
  });
}

async function open(request) {
  if (runtime) throw new Error("Already initialized");
  if (!["approval-required", "full-access"].includes(request.mode))
    throw new Error("Unsupported permission mode");
  globalThis.__t3LivingUi = (id, Type) =>
    active?.livingUi && id === session?.sessionId ? [livingUiTool(Type, publishHtml)] : [];
  globalThis.__t3Output = (id, ctx, cmd, text) => {
    if (
      active?.target.sessionId === id &&
      ctx.turnId === active.nativeId &&
      !active.stopped &&
      ctx.toolCallId
    )
      streamOutput(active, ctx.toolCallId, cmd, text, send);
  };
  globalThis.__t3Advisor = !!request.advisor;
  const dataDir = await prepareTuiDataDir();
  bunny = request.bunny === true;
  globalThis.__t3Tasks = (service) => taskServices.add(service);
  globalThis.__t3Memory = request.memory === true;
  memory = projectMemory(dataDir, workspace, globalThis.__t3Memory);
  runtime = await createTuiRuntime({
    dataDir,
    workspaceDir: request.catalog ? dataDir : workspace,
    version,
    permissionModeScope: "process",
    permissionMode:
      request.mode === "full-access"
        ? "bypassPermissions"
        : request.autoPermissions === true
          ? "auto"
          : "default",
    promptMode: "tui",
    surface: "tui",
    ptcDefaultOn: true,
    diagnosticUploadsEnabled: false,
  });
  api = runtime.adapter;
  initialPolicy =
    request.mode === "full-access"
      ? "bypassPermissions"
      : request.autoPermissions
        ? "auto"
        : "default";
  coordinator = new TuiRunCoordinator(api);
  void watch().catch((e) => {
    if (watching.signal.aborted) return;
    active?.waiting?.reject(e);
    console.error(errorText(e));
    void shutdown();
  });
  return { protocol: 5, version, livingUi: true };
}

async function checkAccess(model, sessionId) {
  await requireTuiAgentAccess(
    api,
    sessionId,
    "Sign in to MiniMax Code with ~/.local/bin/t3-mcode login, then retry.",
    undefined,
    model && model !== "default" ? { model: parseHeadlessModelOverride(model) } : undefined,
  );
}

// A runtime may serve multiple threads. Never present (or reply to) another session's requests.
async function interactions(turn) {
  if (active !== turn || turn.polling) return;
  turn.polling = true;
  try {
    const agent = turn.target.agentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
    const permissions = await api.listPendingPermissions();
    if (active !== turn) return;
    function offer(id, data, agentName) {
      if (!id || pending.has(id)) return;
      pending.set(id, { agentName, data });
      send({ type: "request", turnId: turn.id, requestId: id, ...data });
    }
    for (const p of permissions) {
      if (
        p.sessionId !== turn.target.sessionId &&
        !turn.peers.has(p.sessionId) &&
        !workers.has(p.sessionId)
      )
        continue;
      offer(
        p.requestId,
        {
          tool: p.toolName,
          description: p.toolDescription,
          reason: p.reason,
          input: p.toolInput,
          rules: p.ruleContents,
        },
        p.agentName ?? agent,
      );
    }
  } finally {
    turn.polling = false;
  }
}

async function respond({ requestId, approved, answers }) {
  const entry = pending.get(requestId);
  if (!entry || entry.done) throw new Error("Interaction expired");
  const { agentName, data } = entry;
  let accepted;
  if (data.steps) {
    if (!answers) {
      accepted = await api.dismissQuestionnaire(agentName, requestId);
      if (accepted) entry.turn.waiting.resolve({ status: "cancelled" });
    } else {
      const values = data.steps.map((step) => {
        const labels = answers[step.id] ?? [];
        const selected = (step.options ?? []).filter((o) => labels.includes(o.label));
        const other = labels.filter((l) => !selected.some((o) => o.label === l));
        if (other.length && !step.allowOther && step.options?.length)
          throw new Error("Unknown answer");
        return {
          stepId: step.id,
          selectedOptionIds: selected.map((o) => o.id),
          ...(other.length ? { selectedOther: true, otherText: other.join("\n") } : {}),
          ...(!labels.length ? { skipped: true } : {}),
        };
      });
      const previous = entry.turn.nativeId;
      const waiting = entry.turn.waiting;
      entry.turn.replying = true;
      try {
        accepted = await api.replyQuestionnaire(agentName, requestId, values);
        // The local runtime starts a new native turn for the answer. Do not
        // time out human input or long-running tools, only a missing handoff.
        if (accepted && entry.turn.nativeId === previous) {
          entry.turn.handoffTimer = setTimeout(() => {
            if (entry.turn.waiting === waiting && entry.turn.nativeId === previous)
              waiting.reject(
                new Error("MiniMax did not start the answer continuation. Retry the message."),
              );
          }, 15000);
        }
      } finally {
        if (!accepted) entry.turn.replying = false;
      }
    }
  } else {
    accepted = await api.replyPermission(
      agentName,
      requestId,
      approved === true ? "allowOnce" : "deny",
    );
  }
  if (!accepted) throw new Error("MiniMax could not apply the response");
  entry.done = true;
}

const watching = new AbortController();
const tasks = new Map();
const deliveries = new Map();
const workers = new Map();
let baseline = new Set();
let eventQueue = Promise.resolve();
let taskTimer;

function present(turn, event, nativeId = turn.id) {
  if (event.type !== "message" && event.type !== "delta") return;
  const m = event.message ?? event;
  if ((m.role && m.role !== "assistant") || (m.turnId && m.turnId !== nativeId)) return;
  for (const tool of m.toolCalls ?? []) {
    if (tool.name === "task" && tool.input?.prompt) turn.workerPrompt = tool.input.prompt;
    if (turn.outputs?.has(tool.id) && (tool.output !== undefined || tool.error)) {
      clearTimeout(turn.outputs.get(tool.id).timer);
      turn.outputs.delete(tool.id);
    }
    const details = tool.output?.details;
    if (details?.task_id && details.session_id && tool.input?.prompt)
      workers.set(details.session_id, tool.input.prompt);
  }
  send({
    type: event.type,
    turnId: turn.id,
    itemId: m.messageId ?? m.id ?? nativeId,
    text: m.content,
    thinking: m.thinking,
    tools: m.toolCalls
      ?.filter((tool) => tool.name !== "html_render")
      .map(({ id, name, input, output, status, error }) => ({
        id,
        name,
        input,
        output,
        status,
        error,
      })),
  });
}

function summarizeTurn(rows, ids, context) {
  const matching = (rows ?? []).filter((r) => r.turnId && ids.has(r.turnId));
  if (!matching.length) return;
  const count = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
  const sum = (key) => matching.reduce((n, r) => n + count(r[key]), 0);
  const cachedInputTokens = sum("cacheReadTokens"),
    cacheCreationTokens = sum("cacheWriteTokens");
  const costUsd = matching.every((r) => Number.isFinite(r.costUsd) && r.costUsd > 0)
    ? matching.reduce((s, r) => s + r.costUsd, 0)
    : undefined;
  return {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens: sum("inputTokens") + cachedInputTokens + cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: matching.reduce(
      (s, r) => s + Math.max(count(r.outputTokens), count(r.reasoningTokens)),
      0,
    ),
    reasoningTokens: sum("reasoningTokens"),
    models: [...new Set(matching.map((r) => r.model).filter(Boolean))],
    costUsd,
    contextComponents: (context.components ?? []).map((c) => ({
      kind: String(c.kind),
      tokens: count(c.tokens),
    })),
  };
}

async function usage(turn) {
  const [snapshot, ledger] = await Promise.all([
    api.getContextSnapshot(session.sessionId),
    api.getSessionUsage(session.sessionId).catch(() => undefined),
  ]);
  const n = snapshot?.contextUsage?.usedTokens;
  const max = snapshot?.contextUsage?.contextWindowTokens ?? snapshot?.model?.contextWindow;
  if (Number.isSafeInteger(n) && n >= 0)
    send({
      type: "usage",
      turnId: turn.id,
      usedTokens: n,
      maxTokens: max > 0 ? max : undefined,
      totalProcessedTokens: ledger?.summary?.totalTokens,
      turnUsage: summarizeTurn(ledger?.rows, turn.usageIds, snapshot.contextUsage),
    });
}

function trackTasks() {
  if (taskTimer || !tasks.size) return;
  taskTimer = setTimeout(() => {
    taskTimer = undefined;
    enqueue(async () => {
      try {
        await syncTasks();
      } finally {
        trackTasks();
      }
    });
  }, 400);
}

const finished = (task) => !["queued", "running", "stopping"].includes(task.status);
async function syncTasks(origin) {
  const list = await api.listBackgroundTasks(session.sessionId, { machineStatus: true });
  for (const task of list.reverse()) {
    const id = task.taskId;
    if (baseline.has(id)) continue;
    let state = tasks.get(id);
    if (!state) {
      if (!origin) continue;
      state = { turn: origin };
      tasks.set(id, state);
    }
    const { turn } = state;

    const child = task.childSessionId;
    const ended = finished(task);
    if (state.status !== task.status) {
      const messages = child ? await api.getMessages(child, 80).catch(() => []) : [];
      const prompt =
        workers.get(child) ?? messages.find((m) => m.role === "user")?.content ?? task.description;
      const result =
        task.lastError ?? messages.findLast((m) => m.role === "assistant" && m.content)?.content;
      const info = {
        type: "task",
        turnId: turn.id,
        taskId: id,
        child,
        prompt,
        title: task.description ?? task.command ?? task.kind,
      };
      if (!state.status) send({ ...info, status: "running" });
      if (ended) send({ ...info, status: task.status, result });
      state.status = task.status;
      if (ended) {
        state.endedAt = Date.now();
        workers.delete(child);
      }
    }
    // Foreground tasks do not generate a second session turn. Background delivery
    // can start just after the task settles, so keep its owning run subscribed.
    if (
      ended &&
      !state.delivering &&
      (state.delivered || task.deliveredAtMs || Date.now() - state.endedAt > 3500)
    ) {
      tasks.delete(id);
      baseline.add(id);
      send({ type: "settled", turnId: turn.id, taskId: id });
    }
  }
  trackTasks();
}

function enqueue(job) {
  eventQueue = eventQueue.then(job).catch((e) => {
    console.error(errorText(e));
    if (active?.waiting) active.waiting.reject(e);
  });
  return eventQueue;
}

async function observe(event) {
  if (!session) return;
  if (
    event.type === "session.created" &&
    event.parentSessionId === session.sessionId &&
    active &&
    event.sessionKind === "task"
  ) {
    workers.set(event.sessionId, active.workerPrompt);
    await syncTasks(active);
  }
  const turn = active?.target.sessionId === event.sessionId ? active : undefined;
  if (!turn && event.sessionId !== session.sessionId) return;
  if (
    turn?.goal &&
    event.type === "session.start" &&
    event.runSource !== "background-task-delivery"
  ) {
    turn.nativeId = event.turnId;
    turn.usageIds.add(event.turnId);
    turn.goalIds.add(event.turnId);
  }
  if (
    turn?.goalIds?.has(event.turnId) &&
    ["session.finish", "session.error", "session.abort"].includes(event.type)
  ) {
    const messages = await api.getMessages(event.sessionId, 100);
    for (const message of messages)
      if (message.turnId === event.turnId && message.role === "assistant")
        present(turn, { type: "message", message }, event.turnId);
    turn.goalIds.delete(event.turnId);
  }
  if (
    event.type === "session.llm_retry" &&
    turn &&
    event.turnId === turn.nativeId &&
    event.status === "waiting"
  ) {
    if (!Number.isFinite(event.retryAttempt) || !Number.isFinite(event.delayMs)) return;
    send({
      type: "retry",
      turnId: turn.id,
      attempt: event.retryAttempt,
      limit: event.maxRetries,
      delay: event.delayMs,
    });
  }
  if (event.type === "session.start" && event.runSource === "background-task-delivery") {
    if (!tasks.has(event.taskId)) await syncTasks(turn);
    const state = tasks.get(event.taskId);
    if (state) {
      state.delivering = true;
      deliveries.set(event.turnId, state);
    }
  } else if (
    event.type === "session.start" &&
    turn?.waiting &&
    turn.replying &&
    event.turnId !== turn.nativeId
  ) {
    clearTimeout(turn.handoffTimer);
    turn.nativeId = event.turnId;
    turn.usageIds.add(event.turnId);
  }
  if (event.type !== "session.finish") return;
  const delivery = deliveries.get(event.turnId);
  const continuation =
    turn?.waiting && turn.replying && turn.nativeId === event.turnId && turn.nativeId !== turn.id;
  if (!delivery && !continuation) return;
  const owner = delivery?.turn ?? turn;
  const messages = (await api.getMessages(event.sessionId, 100)).filter(
    (m) => m.turnId === event.turnId && m.role === "assistant",
  );
  for (const message of messages) present(owner, { type: "message", message }, event.turnId);
  if (delivery) {
    deliveries.delete(event.turnId);
    delivery.delivering = false;
    delivery.delivered = true;
    await usage(owner).catch(() => {});
    await syncTasks(owner);
  } else {
    const answer = messages.findLast((m) => m.content)?.content;
    turn.waiting.resolve({
      answer,
      status: event.error || !messages.length ? "failed" : "succeeded",
      error: event.error?.message,
    });
  }
}
async function watch() {
  for await (const event of api.watchEvents(watching.signal)) {
    if (watching.signal.aborted) return;
    void enqueue(() => observe(event));
  }
}

async function stop(turn) {
  turn.stopped = true;
  await Promise.allSettled([...turn.peers.values()].map((peer) => peer.abort()));
  if (turn.goal) {
    await api.patchGoal(session.sessionId, { status: "paused" }).catch(() => {});
    if (turn.goalIds.has(turn.nativeId))
      await api
        .abortSession({ id: session.sessionId, turnId: turn.nativeId, reason: "user_stop" })
        .catch(() => {});
  }
  for (const render of renders.values()) if (render.turn === turn) render.cancel();
  if (turn.waiting) {
    for (const [id, entry] of pending) {
      if (entry.turn === turn && !entry.done)
        await api.dismissQuestionnaire(entry.agentName, id).catch(() => false);
    }
    turn.waiting.resolve({ status: "cancelled" });
    if (turn.nativeId !== turn.id)
      await api.abortSession({ id: turn.target.sessionId, turnId: turn.nativeId, reason: "abort" });
  }
  await coordinator.abort();
}

function notice(turn, text) {
  send({ type: "message", turnId: turn.id, itemId: NodeCrypto.randomUUID(), text });
}
async function followGoal(turn, start) {
  turn.goal = true;
  const id = session.sessionId;
  try {
    if (turn.model && !(await api.selectSessionModel(turn.model, id)))
      throw new Error("MiniMax could not select the goal model");
    const goal = await start();
    turn.ownsGoal = true;
    notice(turn, goalSummary(goal));
    for (;;) {
      await NodeTimersPromises.setTimeout(250);
      if (turn.stopped) {
        await api.patchGoal(id, { status: "paused" }).catch(() => {});
        return "Goal paused";
      }
      const current = await api.getGoal(id);
      if (!current || current.goalId !== goal.goalId) return "Goal cleared";
      if (
        current.status !== "active" &&
        (!turn.goalIds.size || ["idle", "terminal"].includes((await api.getActiveRun(id)).state))
      ) {
        await eventQueue;
        if (current.statusReason === "paused(infra_retryable)")
          throw new Error(
            "Goal paused after a MiniMax runtime failure. Check the model and account before resuming.",
          );
        return goalSummary(current);
      }
      const q = await api.getPendingQuestionnaire(session.agentName, id);
      if (q?.steps?.length && !pending.has(q.id)) {
        const waiting = Promise.withResolvers();
        turn.waiting = waiting;
        pending.set(q.id, {
          agentName: q.requester?.agentName ?? session.agentName,
          data: { steps: q.steps },
          turn,
        });
        send({
          type: "request",
          turnId: turn.id,
          requestId: q.id,
          steps: q.steps,
          plan: q.modePayload?.planReview?.markdown,
        });
        const result = await waiting.promise;
        pending.delete(q.id);
        turn.waiting = undefined;
        turn.replying = false;
        if (result.status === "cancelled") {
          await api.patchGoal(id, { status: "paused" });
          return "Goal paused";
        }
      }
    }
  } catch (error) {
    if (turn.ownsGoal) await api.patchGoal(id, { status: "paused" }).catch(() => {});
    throw error;
  } finally {
    turn.goal = false;
  }
}

function context(turn, request, concurrent = false) {
  return {
    api,
    session,
    workspace,
    version,
    memory,
    bunny,
    turn,
    concurrent,
    taskServices,
    model: turn.model,
    attachments: request.attachments,
    followGoal: (start) => followGoal(turn, start),
  };
}

async function run(turn, request, model) {
  const poll = () =>
    interactions(turn).catch((error) => {
      if (active !== turn) return;
      turn.failure = errorText(error);
      void stop(turn).catch(() => {});
    });
  const timer = setInterval(poll, 500);
  let terminal;
  try {
    const cmd = parseCommand(request.text);
    const ctx = context(turn, request);
    if (cmd) {
      const answer = await executeCommand(cmd, ctx);
      if (answer !== undefined) {
        notice(turn, answer);
        terminal = { status: "succeeded", answer };
        return;
      }
    }
    const target = turn.target;
    const plan = (await api.getSession(target.sessionId))?.interactionMode === "plan";
    const content =
      target === session
        ? await memory.content(await withSkills(api, workspace, ctx.content ?? request.text))
        : ctx.content;
    if (request.plan && !plan && !(await api.getPlanModeCapabilities()).entryEnabled)
      throw new Error("MiniMax Plan Mode is disabled");
    if (turn.stopped) return;
    const { outcome } = await coordinator.execute(
      {
        turnId: turn.id,
        session: Promise.resolve(target),
        content,
        reviewRequest: ctx.reviewRequest,
        displayContent: content === request.text ? undefined : request.text,
        attachments: request.attachments,
        clientIntent:
          target !== session
            ? undefined
            : plan === !!request.plan
              ? undefined
              : request.plan
                ? "plan-entry"
                : "plan-exit",
        workspace: target.workspaceDir ?? workspace,
        version,
        model,
      },
      (event) => {
        if (event.turnId && event.turnId !== turn.id) return;
        if (event.type === "generic" && /permission|action-required/.test(event.eventType))
          void poll();
        present(turn, event);
      },
    );
    terminal = { status: outcome.status, answer: outcome.answer, error: outcome.error?.message };
    // ask_user ends the original native run. Only expose the question once
    // the continuation listener is in place, and keep T3's turn open.
    while (!turn.stopped) {
      const agent = turn.target.agentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
      const q = await api.getPendingQuestionnaire(agent, target.sessionId);
      if (
        turn.stopped ||
        !q ||
        (q.requester?.runId && q.requester.runId !== turn.nativeId) ||
        (q.requester?.sessionId && q.requester.sessionId !== target.sessionId)
      )
        break;
      if (q.modePayload?.planReview) turn.reviewed = true;
      if (!q.steps?.length) throw new Error("MiniMax returned an empty questionnaire");
      const waiting = Promise.withResolvers();
      turn.waiting = waiting;
      turn.replying = false;
      pending.set(q.id, {
        agentName: q.requester?.agentName ?? agent,
        data: { steps: q.steps },
        turn,
      });
      send({
        type: "request",
        turnId: turn.id,
        requestId: q.id,
        steps: q.steps,
        plan: q.modePayload?.planReview?.markdown,
      });
      terminal = await waiting.promise;
      turn.waiting = undefined;
      pending.delete(q.id);
      if (terminal.status === "cancelled") break;
    }
    if (request.plan && !turn.reviewed && terminal.status === "succeeded" && !terminal.plan)
      terminal.plan = terminal.answer ?? undefined;
  } catch (error) {
    terminal = { status: "failed", error: errorText(error) };
  } finally {
    if (terminal?.error) terminal.error = failureHint(terminal.error) ?? terminal.error;
    turn.finishing = true;
    for (const state of turn.outputs?.values() ?? []) clearTimeout(state.timer);
    await Promise.allSettled(turn.sides);
    clearInterval(timer);
    clearTimeout(turn.handoffTimer);
    await enqueue(() => syncTasks(turn));
    await usage(turn).catch(() => {});
    for (const render of renders.values()) if (render.turn === turn) render.cancel();
    active = undefined;
    pending.clear();
    send({
      type: "terminal",
      turnId: turn.id,
      ...(turn.target === session && turn.nativeId !== turn.id
        ? { historyTurnId: turn.nativeId }
        : {}),
      ...(turn.failure
        ? { status: "failed", error: failureHint(turn.failure) ?? turn.failure }
        : turn.stopped
          ? { status: "cancelled" }
          : terminal),
    });
  }
}

async function command(req) {
  switch (req.type) {
    case "open":
      return open(req);
    case "snapshot":
    case "fork":
    case "rewind":
      if (active || !req.sessionId) throw new Error("No idle MiniMax session");
      return history(api, workspace, req);
    case "thread": {
      if (active || (tasks.size && req.sessionId !== session?.sessionId)) throw new Error("Busy");
      if (session && req.sessionId === session.sessionId) return session.sessionId;
      const previous = req.sessionId ? await inWorkspace(api, req.sessionId, workspace) : undefined;
      await checkAccess(req.model, req.sessionId);
      session =
        previous ?? (await api.createSession({ workspaceDir: workspace, title: "T3 Code" }));
      baseline = new Set(
        (await api.listBackgroundTasks(session.sessionId, { machineStatus: true }))
          .filter(finished)
          .map((t) => t.taskId),
      );
      return session.sessionId;
    }
    case "prompt": {
      if (active || !session || req.sessionId !== session.sessionId)
        throw new Error("No matching idle session");
      const policy =
        initialPolicy === "bypassPermissions"
          ? initialPolicy
          : req.permission === "ask"
            ? "default"
            : req.permission === "auto"
              ? "auto"
              : initialPolicy;
      if ((await api.getPermissionMode()) !== policy) await api.setPermissionMode(policy);
      const model = await selectModel(api, session, req);
      if (req.advisor) {
        const selected = await api.selectSessionAdvisor(
          parseAdvisorOverride(req.advisor),
          session.sessionId,
        );
        if (!selected.enabled) throw new Error("Advisor disabled by MiniMax Code configuration");
      }
      active = {
        target: session,
        peers: new Map(),
        sides: new Set(),
        goalIds: new Set(),
        model,
        id: req.turnId,
        nativeId: req.turnId,
        usageIds: new Set([req.turnId]),
        livingUi: req.livingUi === true,
      };
      void run(active, req, model);
      return;
    }
    case "render_result": {
      const pendingRender = renders.get(req.requestId);
      if (pendingRender && pendingRender.turn.id === req.turnId) pendingRender.finish(req.error);
      return;
    }
    case "reply":
    case "abort":
    case "steer": {
      if (!active || req.turnId !== active.id) throw new Error("Turn ended");
      if (req.type === "reply") return respond(req);
      if (req.type === "abort") return stop(active);
      const cmd = parseCommand(req.text);
      if (cmd) {
        const turn = active;
        if (turn.finishing || turn.stopped) throw new Error("Turn ended");
        const side = executeCommand(cmd, context(turn, req, true))
          .then(
            (result) => notice(turn, result),
            (e) => notice(turn, errorText(e)),
          )
          .finally(() => turn.sides.delete(side));
        turn.sides.add(side);
        return;
      }
      return api.steer({
        sessionId: active.target.sessionId,
        source: "api",
        message: { content: req.text, attachments: req.attachments },
        producerId: "t3code",
        idempotencyKey: NodeCrypto.randomUUID(),
        requestedTurnId: active.nativeId,
      });
    }
    default:
      throw new Error("Unknown operation");
  }
}

const inspectMode = process.argv[2];
const single = [
  "--catalog",
  "--usage",
  "--inspect",
  "--inspect-usage",
  "--skills",
  "--control",
  "--generate",
].includes(inspectMode);
const lines = single
  ? undefined
  : NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
lines?.on("line", (line) => {
  chain = chain
    .then(async () => {
      const req = JSON.parse(line);
      const reply = { id: req.id, type: "response", command: req.type };
      try {
        send({ ...reply, success: true, data: await command(req) });
      } catch (error) {
        send({
          ...reply,
          success: false,
          error: failureHint(errorText(error)) ?? errorText(error),
        });
      }
    })
    .catch(shutdown);
});
async function shutdown() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 4000).unref();
  try {
    watching.abort();
    clearTimeout(taskTimer);
    if (active) await stop(active).catch(() => {});
    await coordinator?.abort();
    if (runtime) await shutdownTuiRuntime(runtime);
  } finally {
    process.exit(process.exitCode ?? 0);
  }
}
async function once() {
  let complete;
  if (inspectMode === "--generate")
    globalThis.__t3BindText = (fn) => {
      complete = fn;
    };
  await open({
    mode: "approval-required",
    catalog: inspectMode !== "--skills" && inspectMode !== "--generate",
  });
  if (inspectMode === "--catalog") return catalog(api);
  if (inspectMode === "--usage")
    return quota(
      await api.getAccountStatus(undefined, { includeMembership: true, forceRefresh: true }),
    );
  if (inspectMode === "--skills") return discoverSkills(api, workspace);
  if (inspectMode === "--generate" || inspectMode === "--control") {
    let body = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) body += chunk;
    if (inspectMode === "--control") return control(api, JSON.parse(body));
    return generateText(api, workspace, complete, JSON.parse(body), checkAccess);
  }
  return inspectRuntime(api, version, inspectMode === "--inspect-usage");
}
if (single) {
  chain = once()
    .then((data) => new Promise((resolve) => write(JSON.stringify(data) + "\n", resolve)))
    .catch((e) => {
      process.exitCode = 1;
      console.error("MiniMax command failed:", errorText(e));
    })
    .finally(shutdown);
} else lines.on("close", () => void chain.finally(shutdown));
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

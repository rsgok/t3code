// Built as an additional entry point inside the pinned MiniMax Code source tree.
// Keep stdout exclusively for the same LF-delimited request/response transport as Pi.
import { livingUiTool } from "./t3-living-ui.mjs";
import * as NodeReadline from "node:readline";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import { prepareTuiDataDir } from "./runtime/data-dir.js";
import { createTuiRuntime, shutdownTuiRuntime } from "./runtime/lifecycle.js";
import { TuiRunCoordinator } from "./application/run-coordinator.js";
import { requireTuiAgentAccess } from "./application/login-gate.js";
import {
  parseAdvisorOverride,
  parseHeadlessModelOverride,
  resolveHeadlessModelSelection,
} from "./headless/model-selection.js";
import { MINIMAX_CODE_DEFAULT_AGENT_NAME } from "./product-context.js";

const write = process.stdout.write.bind(process.stdout);
console.log = console.info = console.debug = console.error;
const send = (value) => write(JSON.stringify(value) + "\n");
const workspace = NodeFS.realpathSync(process.cwd());
const version = __CLI_VERSION__;
let runtime, api, coordinator, session, active, closing;
const pending = new Map();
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
  globalThis.__t3Advisor = !!request.advisor;
  runtime = await createTuiRuntime({
    dataDir: await prepareTuiDataDir(),
    workspaceDir: workspace,
    version,
    permissionModeScope: "process",
    permissionMode: request.mode === "full-access" ? "bypassPermissions" : "default",
    promptMode: "tui",
    surface: "tui",
    ptcDefaultOn: true,
    diagnosticUploadsEnabled: false,
  });
  api = runtime.adapter;
  coordinator = new TuiRunCoordinator(api);
  void watch().catch((e) => {
    if (watching.signal.aborted) return;
    active?.waiting?.reject(e);
    console.error(errorText(e));
    void shutdown();
  });
  return { protocol: 2, version, livingUi: true };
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
    const agent = session.agentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
    const permissions = await api.listPendingPermissions();
    if (active !== turn) return;
    function offer(id, data, agentName) {
      if (!id || pending.has(id)) return;
      pending.set(id, { agentName, data });
      send({ type: "request", turnId: turn.id, requestId: id, ...data });
    }
    for (const p of permissions) {
      if (p.sessionId !== session.sessionId && !workers.has(p.sessionId)) continue;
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

async function usage(turn) {
  const [snapshot, totals] = await Promise.all([
    api.getContextSnapshot(session.sessionId),
    api.getSessionUsageSummary(session.sessionId),
  ]);
  const n = snapshot?.contextUsage?.usedTokens;
  const max = snapshot?.contextUsage?.contextWindowTokens ?? snapshot?.model?.contextWindow;
  if (Number.isSafeInteger(n) && n >= 0)
    send({
      type: "usage",
      turnId: turn.id,
      usedTokens: n,
      maxTokens: max > 0 ? max : undefined,
      totalProcessedTokens: totals?.totalTokens,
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
  if (event.sessionId !== session.sessionId) return;
  const turn = active;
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
  }
  if (event.type !== "session.finish") return;
  const delivery = deliveries.get(event.turnId);
  const continuation =
    turn?.waiting && turn.replying && turn.nativeId === event.turnId && turn.nativeId !== turn.id;
  if (!delivery && !continuation) return;
  const owner = delivery?.turn ?? turn;
  const messages = (await api.getMessages(session.sessionId, 100)).filter(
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
  for (const render of renders.values()) if (render.turn === turn) render.cancel();
  if (turn.waiting) {
    for (const [id, entry] of pending) {
      if (entry.turn === turn && !entry.done)
        await api.dismissQuestionnaire(entry.agentName, id).catch(() => false);
    }
    turn.waiting.resolve({ status: "cancelled" });
    if (turn.nativeId !== turn.id)
      await api.abortSession({ id: session.sessionId, turnId: turn.nativeId, reason: "abort" });
  }
  await coordinator.abort();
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
    const plan = (await api.getSession(session.sessionId))?.interactionMode === "plan";
    if (request.plan && !plan && !(await api.getPlanModeCapabilities()).entryEnabled)
      throw new Error("MiniMax Plan Mode is disabled");
    if (turn.stopped) return;
    const { outcome } = await coordinator.execute(
      {
        turnId: turn.id,
        session: Promise.resolve(session),
        content: request.text,
        attachments: request.attachments,
        clientIntent:
          plan === !!request.plan ? undefined : request.plan ? "plan-entry" : "plan-exit",
        workspace,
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
      const agent = session.agentName ?? MINIMAX_CODE_DEFAULT_AGENT_NAME;
      const q = await api.getPendingQuestionnaire(agent, session.sessionId);
      if (
        turn.stopped ||
        !q ||
        (q.requester?.runId && q.requester.runId !== turn.nativeId) ||
        (q.requester?.sessionId && q.requester.sessionId !== session.sessionId)
      )
        break;
      if (q.modePayload?.planReview?.markdown) {
        terminal = { status: "succeeded", plan: q.modePayload.planReview.markdown };
        await api.dismissQuestionnaire(agent, q.id);
        break;
      }
      if (!q.steps?.length) throw new Error("MiniMax returned an empty questionnaire");
      const waiting = Promise.withResolvers();
      turn.waiting = waiting;
      turn.replying = false;
      pending.set(q.id, {
        agentName: q.requester?.agentName ?? agent,
        data: { steps: q.steps },
        turn,
      });
      send({ type: "request", turnId: turn.id, requestId: q.id, steps: q.steps });
      terminal = await waiting.promise;
      turn.waiting = undefined;
      pending.delete(q.id);
      if (terminal.status === "cancelled") break;
    }
    if (request.plan && terminal.status === "succeeded" && !terminal.plan)
      terminal.plan = terminal.answer ?? undefined;
  } catch (error) {
    terminal = { status: "failed", error: errorText(error) };
  } finally {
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
      ...(turn.failure
        ? { status: "failed", error: turn.failure }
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
    case "thread": {
      if (active || (tasks.size && req.sessionId !== session?.sessionId)) throw new Error("Busy");
      if (session && req.sessionId === session.sessionId) return session.sessionId;
      const previous = req.sessionId ? await api.getSession(req.sessionId) : undefined;
      if (
        req.sessionId &&
        (!previous?.workspaceDir || NodeFS.realpathSync(previous.workspaceDir) !== workspace)
      )
        throw new Error("MiniMax session unavailable in this workspace");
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
      const model = await resolveHeadlessModelSelection({
        runtime: api,
        session,
        model: req.model === "default" ? undefined : req.model,
      });
      if (req.advisor) {
        const selected = await api.selectSessionAdvisor(
          parseAdvisorOverride(req.advisor),
          session.sessionId,
        );
        if (!selected.enabled) throw new Error("Advisor disabled by MiniMax Code configuration");
      }
      active = { id: req.turnId, nativeId: req.turnId, livingUi: req.livingUi === true };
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
      return api.steer({
        sessionId: session.sessionId,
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

const lines = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
lines.on("line", (line) => {
  chain = chain
    .then(async () => {
      const req = JSON.parse(line);
      const reply = { id: req.id, type: "response", command: req.type };
      try {
        send({ ...reply, success: true, data: await command(req) });
      } catch (error) {
        send({ ...reply, success: false, error: errorText(error) });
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
    await coordinator?.abort();
    if (runtime) await shutdownTuiRuntime(runtime);
  } finally {
    process.exit(0);
  }
}
lines.on("close", () => void chain.finally(shutdown));
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

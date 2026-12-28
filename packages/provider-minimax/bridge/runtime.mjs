// Built as an additional entry point inside the pinned MiniMax Code source tree.
// Keep stdout exclusively for the same LF-delimited request/response transport as Pi.
import * as NodeReadline from "node:readline";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import { prepareTuiDataDir } from "./runtime/data-dir.js";
import { createTuiRuntime, shutdownTuiRuntime } from "./runtime/lifecycle.js";
import { TuiRunCoordinator } from "./application/run-coordinator.js";
import { requireTuiAgentAccess } from "./application/login-gate.js";
import {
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

async function open(request) {
  if (runtime) throw new Error("Already initialized");
  if (!["approval-required", "full-access"].includes(request.mode))
    throw new Error("Unsupported permission mode");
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
  return { protocol: 1, version };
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
    const [permissions, question] = await Promise.all([
      api.listPendingPermissions(),
      api.getPendingQuestionnaire(agent, session.sessionId),
    ]);
    if (active !== turn) return;
    function offer(id, data, agentName) {
      if (!id || pending.has(id)) return;
      pending.set(id, { agentName, data });
      send({ type: "request", turnId: turn.id, requestId: id, ...data });
    }
    for (const p of permissions) {
      if (p.sessionId !== session.sessionId) continue;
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
    if (
      question &&
      (!question.requester?.sessionId || question.requester.sessionId === session.sessionId)
    ) {
      offer(question.id, { steps: question.steps }, agent);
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
    if (!answers) accepted = await api.dismissQuestionnaire(agentName, requestId);
    else {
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
      accepted = await api.replyQuestionnaire(agentName, requestId, values);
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

async function run(turn, request, model) {
  const poll = () =>
    interactions(turn).catch((error) => {
      if (active !== turn) return;
      turn.failure = errorText(error);
      void coordinator.abort().catch(() => {});
    });
  const timer = setInterval(poll, 750);
  let terminal;
  try {
    const { outcome } = await coordinator.execute(
      {
        turnId: turn.id,
        session: Promise.resolve(session),
        content: request.text,
        workspace,
        version,
        model,
      },
      (event) => {
        if (event.turnId && event.turnId !== turn.id) return;
        if (event.type === "generic") {
          if (/permission|questionnaire|action-required/.test(event.eventType)) void poll();
          return;
        }
        if (event.type !== "message" && event.type !== "delta") return;
        const m = event.message ?? event;
        if ((m.role && m.role !== "assistant") || (m.turnId && m.turnId !== turn.id)) return;
        send({
          type: event.type,
          turnId: turn.id,
          itemId: m.messageId ?? m.id,
          text: m.content,
          thinking: m.thinking,
          tools: m.toolCalls?.map(({ id, name, input, output, status, error }) => ({
            id,
            name,
            input,
            output,
            status,
            error,
          })),
        });
      },
    );
    terminal = { status: outcome.status, answer: outcome.answer, error: outcome.error?.message };
  } catch (error) {
    terminal = { status: "failed", error: errorText(error) };
  } finally {
    clearInterval(timer);
    active = undefined;
    pending.clear();
    send({
      type: "terminal",
      turnId: turn.id,
      ...(turn.failure ? { status: "failed", error: turn.failure } : terminal),
    });
  }
}

async function command(req) {
  switch (req.type) {
    case "open":
      return open(req);
    case "thread": {
      if (active) throw new Error("Busy");
      const previous = req.sessionId ? await api.getSession(req.sessionId) : undefined;
      if (
        req.sessionId &&
        (!previous?.workspaceDir || NodeFS.realpathSync(previous.workspaceDir) !== workspace)
      )
        throw new Error("MiniMax session unavailable in this workspace");
      await checkAccess(req.model, req.sessionId);
      session =
        previous ?? (await api.createSession({ workspaceDir: workspace, title: "T3 Code" }));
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
      active = { id: req.turnId };
      void run(active, req, model);
      return;
    }
    case "reply":
    case "abort":
    case "steer": {
      if (!active || req.turnId !== active.id) throw new Error("Turn ended");
      if (req.type === "reply") return respond(req);
      if (req.type === "abort") return coordinator.abort();
      return api.steer({
        sessionId: session.sessionId,
        source: "api",
        message: { content: req.text },
        producerId: "t3code",
        idempotencyKey: NodeCrypto.randomUUID(),
        requestedTurnId: req.turnId,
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
    await coordinator?.abort();
    if (runtime) await shutdownTuiRuntime(runtime);
  } finally {
    process.exit(0);
  }
}
lines.on("close", () => void chain.finally(shutdown));
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { BTW_SIDE_SESSION_PURPOSE, BTW_SIDE_SESSION_TITLE } from "./tui/commands/side-session.js";
import { TuiRunCoordinator } from "./application/run-coordinator.js";

const help = [
  "**MiniMax Code**",
  "- `/goal [--budget N] objective` · `/goal status|pause|resume|clear`",
  "- `/mm btw question` · `/review [focus]` · `/context` · `/compact [instructions]`",
  "- `/tasks [show|stop ID]` · `/permissions` · `/models` · `/usage`",
  "- `/memory [add text|forget ID]` · `/bunny [tasks|artifacts|prompt]`",
  "Use T3’s Fork and Rewind controls at the desired message. Use `/mm command` if a shortcut is reserved.",
].join("\n");

export function parseCommand(text) {
  const match = text
    .trim()
    .match(
      /^\/(mm|goal|btw|review|compact|context|tasks|permissions|models|usage|memory|bunny|fork|rewind)(?:\s+([\s\S]*))?$/i,
    );
  if (!match) return;
  const name = match[1].toLowerCase(),
    arg = match[2]?.trim() ?? "";
  if (name === "mm") {
    const [cmd, ...args] = arg.split(/\s+/);
    return { name: cmd.toLowerCase(), arg: args.length ? arg.slice(cmd.length).trim() : "" };
  }
  return { name, arg };
}

export async function catalog(api, id) {
  const models = await api.listModels(id);
  return models
    .filter((m) => m.enabled !== false && m.providerId && m.modelId)
    .map((m) => ({
      slug: m.providerId + "/" + m.modelId,
      name: m.displayName || m.modelId,
      selected: !!m.selected,
      context: m.defaultContextLimit ?? m.contextLimit,
      effort: m.defaultEffort,
      efforts: m.effortOptions,
      windows: m.contextWindowOptions,
      costly: (m.contextWindowOptions ?? []).filter(
        (n) => m.contextWindowOptionHints?.[n] === "higher_usage",
      ),
    }));
}

export function quota(account) {
  const plan = account.tokenPlanSummary;
  const q = account.tokenPlanQuota;
  const time = (n) => (Number.isFinite(n) ? new Date(n).toISOString() : undefined);
  const period = (label, w) =>
    w &&
    label +
      " · " +
      (w.unlimited
        ? "unlimited"
        : w.remainingPercent != null
          ? w.remainingPercent + "% remaining"
          : w.remainingCount != null
            ? w.remainingCount + " remaining"
            : "unavailable") +
      (time(w.resetAtMs) ? " · resets " + time(w.resetAtMs) : "");
  return [
    "**MiniMax Token Plan**",
    plan?.tier,
    plan?.expiresAtMs ? "Expires " + time(plan.expiresAtMs) : null,
    plan?.creditBalance != null ? "Balance " + plan.creditBalance : null,
    q
      ? period("5h", q.fiveHour)
      : (account.tokenPlanQuotaState ?? "Quota unavailable for this account"),
    period("Week", q?.weekly),
    period("Video", q?.video),
  ]
    .filter(Boolean)
    .join("  \n");
}

// Explicit, workspace-local notes stay separate from the agent's profile memory.
// One private file per note so concurrent T3 processes cannot overwrite each other.
export function projectMemory(dir, workspace, enabled) {
  const key = NodeCrypto.createHash("sha256").update(workspace).digest("hex");
  const folder = NodePath.join(dir, "t3-project-memory", key);
  async function list() {
    if (!enabled) return [];
    const files = await NodeFSP.readdir(folder).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return [];
    });
    return Promise.all(
      files
        .filter((f) => /^[a-f0-9]{16}$/.test(f))
        .sort()
        .map(async (id) => ({
          id,
          text: await NodeFSP.readFile(NodePath.join(folder, id), "utf8").catch((e) => {
            if (e.code !== "ENOENT") throw e;
            return "";
          }),
        })),
    );
  }
  return {
    async content(text) {
      const notes = await list();
      return notes.length
        ? "<project_memory>\n" +
            notes.map((n) => n.text).join("\n") +
            "\n</project_memory>\n\n" +
            text
        : text;
    },
    async command(arg) {
      if (!enabled)
        return "Memory is off. Enable Memory in MiniMax provider settings and start a new session.";
      const notes = await list();
      if (!arg || arg === "list")
        return [
          "Memory is on · project notes",
          ...notes.map((n) => "- `" + n.id + "` " + n.text),
        ].join("\n");
      const add = arg.match(/^add\s+([\s\S]+)$/);
      if (add) {
        if (add[1].length > 1000 || notes.length >= 24)
          throw new Error("Limit: 24 project notes, 1000 characters each");
        const id = NodeCrypto.randomBytes(8).toString("hex");
        await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(folder, id), add[1], { flag: "wx", mode: 0o600 });
        return "Saved project note `" + id + "`";
      }
      const note = notes.find((n) => arg === "forget " + n.id);
      if (!note) throw new Error("Use /memory list, /memory add text or /memory forget ID");
      await NodeFSP.unlink(NodePath.join(folder, note.id));
      return "Removed project note `" + note.id + "`";
    },
  };
}

async function taskCommand(api, id, arg, services) {
  const tasks = await api.listBackgroundTasks(id, { machineStatus: true });
  const describe = (t) =>
    "`" + t.taskId + "` · " + t.status + " · " + (t.description ?? t.command ?? t.kind);
  if (!arg || arg === "list")
    return tasks.length
      ? tasks.map((t) => "- " + describe(t)).join("\n")
      : "No background tasks in this session";
  const [action, key] = arg.split(/\s+/);
  const task = tasks.find((t) => t.taskId === key);
  if (!task) throw new Error("Use /tasks show ID or /tasks stop ID with a task from this session");
  if (task.kind === "bash" && ["show", "stop"].includes(action)) {
    for (const service of services) {
      const ctx = { sessionId: id };
      const job = await service.get(ctx, key);
      if (!job || job.ownerSessionId !== id || job.kind !== "bash") continue;
      if (action === "show") {
        const output = await service.readOutput(ctx, key, {
          offset: 0,
          waitMs: 0,
          maxBytes: 16384,
        });
        return [describe(task), task.lastError, output.content?.slice(0, 16384)]
          .filter(Boolean)
          .join("\n\n");
      }
      if (!["queued", "running", "stopping"].includes(job.status)) return describe(task);
      const result = await service.stop(ctx, key, "user_stop");
      if (!result) throw new Error("Shell task unavailable");
      return describe(result);
    }
    throw new Error("Shell task unavailable in this session");
  }
  if (action === "show") {
    const result =
      task.childSessionId &&
      (await api.getMessages(task.childSessionId, 50)).findLast(
        (m) => m.role === "assistant" && m.content,
      )?.content;
    return [describe(task), task.lastError ?? result].filter(Boolean).join("\n\n");
  }
  if (action !== "stop" || !task.childSessionId)
    throw new Error("Use /tasks stop ID for shell jobs or subagents");
  const stop = await api.stopDelegation(id, { targetSessionId: task.childSessionId });
  if (!stop.stoppedSessionIds.includes(task.childSessionId))
    throw new Error("Task already ended or did not stop");
  return "Stopped `" + task.taskId + "`";
}

export function goalSummary(goal) {
  return goal
    ? [
        "**Goal · " + goal.status + "**",
        goal.objective,
        goal.turnsUsed +
          " turns · " +
          goal.tokensUsed +
          " / " +
          (goal.tokenBudget ?? "∞") +
          " tokens",
        goal.statusReason,
      ]
        .filter(Boolean)
        .join("  \n")
    : "No goal in this session";
}

async function goalCommand(api, id, arg, ctx) {
  if (!api.isGoalEnabled()) throw new Error("Goals disabled in MiniMax Code");
  if (!arg || arg === "status") return goalSummary(await api.getGoal(id));
  if (arg === "clear")
    return (await api.clearGoal(id)) ? "Goal cleared" : "No goal in this session";
  if (arg === "pause") return goalSummary(await api.patchGoal(id, { status: "paused" }));
  if (ctx.concurrent) throw new Error("Wait for this turn to finish before starting a goal");
  if (arg === "resume") return ctx.followGoal(() => api.patchGoal(id, { status: "active" }));
  const match = arg.match(/^--budget\s+(\d+)\s+([\s\S]+)$/);
  const tokenBudget = match ? Number(match[1]) : undefined;
  if (arg.startsWith("--budget") && (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1))
    throw new Error("Use /goal --budget N objective");
  return ctx.followGoal(() =>
    api.createGoal({
      sessionId: id,
      objective: match?.[2] ?? arg,
      tokenBudget,
      attachments: ctx.attachments,
    }),
  );
}

async function aside(api, id, arg, ctx) {
  if (!arg) throw new Error("Use /mm btw question");
  const peer = new TuiRunCoordinator(api);
  // There is no native branch boundary until the first assistant reply.
  const hasParent = (await api.getMessages(id, 100)).some((m) => m.role === "assistant");
  const side = await api.createSession({
    workspaceDir: ctx.workspace,
    parentSessionId: hasParent ? id : undefined,
    visibility: "hidden",
    purpose: hasParent ? BTW_SIDE_SESSION_PURPOSE : "peek_one_shot",
    title: BTW_SIDE_SESSION_TITLE,
  });
  if (side.sessionId === id) throw new Error("MiniMax did not create a side session");
  ctx.turn.peers.set(side.sessionId, peer);
  try {
    if (ctx.turn.stopped) throw new Error("Cancelled");
    const { outcome } = await peer.execute(
      {
        turnId: "turn_" + NodeCrypto.randomUUID(),
        session: Promise.resolve(side),
        content: arg,
        model: ctx.model,
        workspace: ctx.workspace,
        version: ctx.version,
        attachments: ctx.attachments,
      },
      () => {},
    );
    if (outcome.status !== "succeeded")
      throw new Error(outcome.error?.message ?? "Side session ended");
    return "**BTW**\n\n" + (outcome.answer ?? "No reply");
  } finally {
    ctx.turn.peers.delete(side.sessionId);
    await api.deleteSession(side.sessionId);
  }
}

export async function executeCommand(cmd, ctx) {
  const { api, session, turn } = ctx;
  const id = session.sessionId;
  const { name, arg } = cmd;
  if (
    ctx.concurrent &&
    !["tasks", "goal", "btw", "context", "permissions", "usage", "models"].includes(name)
  )
    throw new Error("Wait for the current turn to finish");
  switch (name) {
    case "goal":
      return goalCommand(api, id, arg, ctx);
    case "tasks":
      return taskCommand(api, id, arg, ctx.taskServices);
    case "btw":
      return aside(api, id, arg, ctx);
    case "memory":
      return ctx.memory.command(arg);
    case "models":
      return (await catalog(api, id))
        .map(
          (m) =>
            "- " +
            (m.selected ? "✓ " : "") +
            "`" +
            m.slug +
            "`" +
            (m.context ? " · " + m.context : ""),
        )
        .join("\n");
    case "usage":
      return quota(await api.getAccountStatus(id, { includeMembership: true, forceRefresh: true }));
    case "permissions": {
      const mode = await api.getPermissionMode();
      return (
        "MiniMax permissions · " +
        (mode === "default" ? "ask" : mode === "bypassPermissions" ? "full access" : mode)
      );
    }
    case "context": {
      const snap = await api.getContextSnapshot(id);
      return (
        "Context · " +
        (snap.contextUsage?.usedTokens ?? "—") +
        " / " +
        (snap.contextUsage?.contextWindowTokens ?? snap.model?.contextWindow ?? "—") +
        " tokens" +
        (snap.contextUsage?.components ?? [])
          .map((c) => {
            const fraction = Math.min(
              1,
              Math.max(0, c.tokens / Math.max(snap.contextUsage.usedTokens, 1)),
            );
            return (
              "\n\n" +
              c.kind +
              " · " +
              c.tokens +
              " \u0060" +
              "█".repeat(Math.round(fraction * 16)) +
              "░".repeat(16 - Math.round(fraction * 16)) +
              "\u0060"
            );
          })
          .join("")
      );
    }
    case "compact": {
      const result = await api.requestCompaction(id, session.agentName, arg || undefined, "manual");
      if (!result.success) throw new Error(result.error ?? "MiniMax compaction failed");
      return (
        "Compacted · " +
        (result.messagesBefore ?? "—") +
        " → " +
        (result.messagesAfter ?? "—") +
        " messages · " +
        (result.tokensBefore ?? "—") +
        " → " +
        (result.tokensAfter ?? "—") +
        " tokens"
      );
    }
    case "review":
      ctx.reviewRequest = { scope: "local_changes" };
      ctx.content = "Please review my uncommitted changes." + (arg ? "\n" + arg : "");
      return;
    case "bunny": {
      if (!ctx.bunny)
        return "Enable Bunny in MiniMax provider settings first. Bunny uses one shared coordinator across projects.";
      const { mainSessionId } = await api.cliService.getBunnyRoot();
      if (arg === "tasks") {
        const items = await api.listDispatchedTaskSessions({
          assignerSessionIds: [mainSessionId],
          limit: 50,
        });
        return (
          items
            .map(({ session: s }) => "- " + s.status + " · " + s.title + " · " + s.sessionId)
            .join("\n") || "No Bunny tasks"
        );
      }
      if (arg === "artifacts") {
        const { artifacts } = await api.listBunnyArtifacts({ limit: 50 });
        return (
          artifacts.map((a) => "- " + a.name + " · `" + a.path + "`").join("\n") ||
          "No Bunny artifacts"
        );
      }
      if (!arg)
        return "Bunny · shared coordinator · /bunny prompt · /bunny tasks · /bunny artifacts";
      const root = await api.getSession(mainSessionId);
      if (
        root.agentName !== "bunny" ||
        ["running", "decision-blocked"].includes((await api.getActiveRun(mainSessionId)).state)
      )
        throw new Error("Bunny is busy or unavailable");
      turn.target = root;
      ctx.content = arg;
      return;
    }
    default:
      return help;
  }
}

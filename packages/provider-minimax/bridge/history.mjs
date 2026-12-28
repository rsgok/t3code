import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";

export async function inWorkspace(api, sessionId, workspace) {
  const source = await api.getSession(sessionId);
  if (!source?.workspaceDir || NodeFS.realpathSync(source.workspaceDir) !== workspace)
    throw new Error("MiniMax session unavailable in this workspace");
  return source;
}

async function messages(api, id) {
  const chunks = [];
  let before;
  for (let page = 0; page < 500; page++) {
    const result = await api.listMessagePage(id, { limit: 200, before });
    chunks.push(result.messages);
    if (!result.hasMore) return chunks.reverse().flat();
    if (!result.nextCursor || before === result.nextCursor) break;
    before = result.nextCursor;
  }
  throw new Error("Could not read a complete MiniMax session");
}

export async function history(api, workspace, req) {
  const { sessionId, turnId } = req;
  await inWorkspace(api, sessionId, workspace);
  if (req.type !== "snapshot") {
    const run = await api.getActiveRun(sessionId);
    const tasks = await api.listBackgroundTasks(sessionId, { machineStatus: true });
    if (
      ["running", "decision-blocked"].includes(run.state) ||
      tasks.some((t) => ["running", "queued", "stopping"].includes(t.status)) ||
      (api.isGoalEnabled() && (await api.getGoal(sessionId))?.status === "active")
    )
      throw new Error("Wait for MiniMax to finish or stop the active work first");
  }
  let rows = await messages(api, sessionId);
  const boundary = turnId && rows.findLast((m) => m.turnId === turnId && m.role === "assistant");
  if (turnId && !boundary?.id) throw new Error("MiniMax cannot locate this turn in its history");
  const clientRequestId = NodeCrypto.randomUUID();
  if (req.type === "fork") {
    const assistantMessageId = boundary?.id;
    const opts = await api.getSessionForkOptions(sessionId, assistantMessageId);
    if (!opts.canFork) throw new Error(opts.reason ?? "MiniMax cannot fork this session");
    const fork = await api.forkSession({
      sessionId,
      assistantMessageId,
      clientRequestId,
      useSuggestedTitle: true,
      createIsolatedWorktree: false,
    });
    return fork.session.sessionId;
  }
  if (req.type === "rewind") {
    if (!turnId && req.start !== true) throw new Error("Missing rewind boundary");
    const summaries = await api.listSessionInputSummaries(sessionId);
    const inputs = new Set(summaries.map((s) => s.userMessageId));
    const next = rows
      .slice(boundary ? rows.indexOf(boundary) + 1 : 0)
      .find((m) => m.role === "user" && inputs.has(m.id));
    if (next) {
      const userMessageId = next.id;
      await api.getSessionRewindPreview({ sessionId, userMessageId });
      const result = await api.rewindSession({
        sessionId,
        userMessageId,
        clientRequestId,
        rewindTurnDiff: false,
      });
      if (!result.rewound) throw new Error("MiniMax declined the rewind");
      rows = await messages(api, sessionId);
    } else if (
      (!boundary && rows.length) ||
      (boundary && rows.indexOf(boundary) < rows.length - 1)
    ) {
      throw new Error("No safe MiniMax rewind point. The conversation may have been compacted.");
    }
  }
  return rows.flatMap((m) =>
    m.id && ["user", "assistant"].includes(m.role) && typeof m.content === "string" && m.content
      ? [
          {
            id: m.id,
            role: m.role,
            text: m.content,
            time: Number.isFinite(m.timestamp) ? m.timestamp : 0,
          },
        ]
      : [],
  );
}

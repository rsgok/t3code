import * as Predicate from "effect/Predicate";
import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";

const record = (value: unknown): Record<string, unknown> =>
  Predicate.isObject(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const outputText = (output: unknown) => {
  const content = record(output).content;
  return Array.isArray(content)
    ? content.flatMap((part) => text(record(part).text) ?? []).join("\n")
    : text(output);
};
const lines = (s: string) => (s === "" ? 0 : s.split("\n").length - Number(s.endsWith("\n")));
function counts(patch: string) {
  let additions = 0,
    deletions = 0,
    inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return inHunk ? { additions, deletions } : {};
}

export function projectTool(tool: {
  name: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  partial?: string | undefined;
}) {
  const args = record(tool.input),
    details = record(record(tool.output).details);
  if (tool.name === "bash" && typeof args.command === "string") {
    const execution = record(details.execution),
      result = record(details.processOutput);
    const exit = execution.exitCode ?? result.exitCode;
    const output = outputText(tool.output) || text(tool.error) || tool.partial;
    return {
      type: "command_execution",
      input: args.command,
      ...(output ? { output } : {}),
      ...(typeof exit === "number" && Number.isSafeInteger(exit) ? { exitCode: exit } : {}),
      ...(typeof args.description === "string" ? { description: args.description } : {}),
    } as const;
  }
  if (tool.name === "write" || tool.name === "edit") {
    const fileName = (text(args.path) ?? text(args.file_path))?.trim();
    if (!fileName) return;
    const patch = text(details.patch);
    const created = details.created === true;
    const before = created ? "" : (text(args.old_string) ?? text(args.oldText));
    const after = created ? text(args.content) : (text(args.new_string) ?? text(args.newText));
    const applied = tool.output !== undefined && !tool.error;
    return {
      type: "file_change",
      fileName,
      operation: created ? "create" : "edit",
      ...(patch
        ? { diffStr: patch, ...counts(patch) }
        : applied && before !== undefined && after !== undefined
          ? {
              oldStr: before,
              newStr: after,
              ...(created ? { additions: lines(after), deletions: 0 } : {}),
            }
          : {}),
    } as const;
  }
  if (tool.name === "todowrite" && !tool.error) {
    const todos = details.todos ?? args.todos;
    if (!Array.isArray(todos)) return;
    const steps = todos.flatMap((raw, index): OrchestrationV2PlanStep[] => {
      const todo = record(raw);
      const label = text(todo.content)?.trim();
      if (!label || todo.status === "cancelled" || todo.status === "canceled") return [];
      return [
        {
          id: text(todo.id)?.trim() || String(index + 1),
          text: label,
          status:
            todo.status === "completed"
              ? "completed"
              : todo.status === "in_progress"
                ? "running"
                : "pending",
        },
      ];
    });
    return { type: "todo_list", steps } as const;
  }
}

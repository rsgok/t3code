import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  makeStdioRpc,
  type StdioRpcConnection,
  type StdioRpcSpawnOptions,
  type StdioRpcRecord,
} from "@t3tools/provider-core/server/stdioRpc";

const STALE_EXTENSION =
  "A Pi extension used an outdated session. Update or disable the extension and retry.";
const NOT_A_DIRECTORY =
  "Pi could not create a directory. Check whether a file blocks the directory path.";
const PiExitHint = Schema.Literals([STALE_EXTENSION, NOT_A_DIRECTORY]);

export class PiRpcError extends Schema.TaggedError<PiRpcError>()("PiRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  exitHint: Schema.optional(PiExitHint),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const message = `Pi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
    return this.exitHint === undefined ? message : `${message} ${this.exitHint}`;
  }
}

export class PiRpcTimeoutError extends Schema.TaggedError<PiRpcTimeoutError>()(
  "PiRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type PiRpcRecord = StdioRpcRecord;

export function piRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function piRecordString(input: unknown, key: string): string | undefined {
  const value = piRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function piRecordNumber(input: unknown, key: string): number | undefined {
  const value = piRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

// Pi provider names and model ids may both contain "/", so a slug only splits
// reliably through the `{provider, id}` pairs `get_available_models` reported.
export function findReportedPiModel(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = piRecordString(model, "provider");
    const modelId = piRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined && `${provider}/${modelId}` === slug)
      return { provider, modelId };
  }
  return undefined;
}

export function resolvePiModelSlug(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | null {
  const reported = findReportedPiModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

// Only keep the start of the current line. Neither the line nor a captured value may
// reach errors or logs: extension output can contain credentials and prompts.
function makePiStderrDiagnosticTracker() {
  let prefix = "";
  let hint: typeof PiExitHint.Type | undefined;
  let lineNumber = 0;
  let hintLine = 0;
  let confirmedThrough = 0;

  const classify = () => {
    if (/^Error: This extension ctx is stale after session replacement\b/.test(prefix)) {
      hint = STALE_EXTENSION;
    } else if (/^Error: ENOTDIR: not a directory, mkdir\b/.test(prefix)) {
      hint = NOT_A_DIRECTORY;
    } else if (
      /^(?:\w*Error|error|FATAL ERROR|UnhandledPromiseRejection)(?: \[[^\]]+\])?:/.test(prefix)
    ) {
      hint = undefined;
    } else {
      return;
    }
    hintLine = lineNumber;
  };

  return {
    get lastLine() {
      return lineNumber;
    },
    confirmThrough(line: number) {
      confirmedThrough = Math.max(confirmedThrough, line);
    },
    push(chunk: string) {
      let start = 0;
      while (start < chunk.length) {
        if (!prefix) lineNumber++;
        const newline = chunk.indexOf("\n", start);
        const end = newline < 0 ? chunk.length : newline;
        prefix += chunk.slice(start, Math.min(end, start + 96 - prefix.length));
        if (newline < 0) break;
        classify();
        prefix = "";
        start = newline + 1;
      }
    },
    finish() {
      if (prefix) classify();
      // Allow a crash stack trace, but don't report a much earlier warning.
      return hintLine > confirmedThrough && lineNumber - hintLine <= 64 ? hint : undefined;
    },
  };
}

export type PiRpcSpawnOptions = StdioRpcSpawnOptions;
export type PiRpcConnection = StdioRpcConnection<PiRpcError, PiRpcTimeoutError>;
export const makePiRpcConnection = makeStdioRpc(
  "pi",
  PiRpcError,
  PiRpcTimeoutError,
  makePiStderrDiagnosticTracker,
);

// RPC frames are LF-delimited with trailing CR stripped; readline also splits U+2028/U+2029 and corrupts them.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";

import { signalProcessGroup } from "./processGroup.ts";

export type StdioRpcRecord = Record<string, unknown>;
export interface StdioRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Puts the running agent in its agent scope, where the platform can only do that after spawn. */
  readonly hold?: ((pid: number) => Effect.Effect<void>) | undefined;
}

export interface StdioRpcConnection<RpcFailure, Timeout> {
  readonly send: (record: StdioRpcRecord) => Effect.Effect<void, RpcFailure>;
  readonly request: (
    record: StdioRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, RpcFailure | Timeout>;
  readonly events: Queue.Queue<StdioRpcRecord, RpcFailure>;
  readonly exited: Effect.Effect<number, RpcFailure>;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDOUT_CLOSE_DIAGNOSIS_TIMEOUT = Duration.millis(250);
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);

interface PendingRequest<RpcFailure> {
  readonly operation: string;
  readonly stderrLine: number;
  readonly deferred: Deferred.Deferred<unknown, RpcFailure>;
}

// MCP duplicates images in model content and CallToolResult; budget both plus bounded overhead.
const MAX_RPC_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

const DROPPED_RECORD_HEAD_CHARS = 256;

interface DroppedJsonRecord {
  readonly length: number;
  readonly head: string;
}

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const dropped: DroppedJsonRecord[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_RPC_RECORD_CHARS) {
          const head =
            buffer.slice(0, DROPPED_RECORD_HEAD_CHARS) +
            chunk.slice(start, start + Math.max(0, DROPPED_RECORD_HEAD_CHARS - buffer.length));
          dropped.push({ length: buffer.length + end - start, head });
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, dropped };
  };
}

// The agent serializes responses as `{ id, type: "response", ... }`, so the id survives in a dropped record's head.
const DROPPED_RESPONSE_ID = /^\{"id":"([^"\\]*)","type":"response"/;

function droppedResponseId(record: DroppedJsonRecord): string | undefined {
  return DROPPED_RESPONSE_ID.exec(record.head)?.[1];
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const RPC_ERROR_DETAIL_MAX_CHARS = 200;

function summarizeRpcError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > RPC_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, RPC_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

// A child may exit 1 during import without any protocol output.
function describeStdoutClosure(name: string, exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return `${name} process closed stdout`;
  }
  return `${name} process exited with code ${exitCode}`;
}

function parseJsonRecord(line: string): StdioRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `hasExited` is consulted before each signal. Once the original child is
 * gone its pid/pgid can be recycled by the OS, so escalating blindly could
 * deliver SIGKILL to an unrelated process.
 */
const terminateChildProcess = Effect.fn("StdioRpc.terminateChildProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

/** Shared transport for agents using id-tagged response frames and asynchronous events. */
export function makeStdioRpc<RpcFailure, Timeout, ExitHint extends string = never>(
  name: string,
  RpcFailure: new (fields: {
    operation: string;
    detail?: string;
    exitHint?: ExitHint | undefined;
    cause?: unknown;
  }) => RpcFailure,
  Timeout: new (fields: { operation: string; timeoutMs: number }) => Timeout,
  makeStderrDiagnostic?: () => {
    readonly lastLine: number;
    confirmThrough(line: number): void;
    push(chunk: string): void;
    finish(): ExitHint | undefined;
  },
) {
  return Effect.fnUntraced(function* (options: StdioRpcSpawnOptions) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const scope = yield* Effect.scope;

    const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
      env: options.env,
    }).pipe(Effect.mapError((cause) => new RpcFailure({ operation: "spawn", cause })));
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: options.env,
          extendEnv: false,
          shell: spawnCommand.shell,
          detached: platform !== "win32",
          // On stdin EOF the child quits without its SIGTERM handler, so the later SIGTERM kills it mid-cleanup.
          stdin: { stream: "pipe", endOnDone: false },
        }),
      )
      .pipe(Effect.mapError((cause) => new RpcFailure({ operation: "spawn", cause })));

    let childExited = false;
    let diagnosingStdoutClose = false;

    const killProcessGroup = (signal: NodeJS.Signals): boolean => {
      try {
        if (platform === "win32") {
          process.kill(Number(child.pid), signal);
        } else {
          signalProcessGroup(Number(child.pid), signal);
        }
        return true;
      } catch {
        return false;
      }
    };

    const hasExited = (): boolean => {
      if (childExited) return true;
      try {
        if (platform === "win32") process.kill(Number(child.pid), 0);
        else signalProcessGroup(Number(child.pid), 0);
        return false;
      } catch {
        return true;
      }
    };

    // EPERM means a group member is still alive, so only ESRCH ends the SIGTERM grace early.
    const processGroupGone = (): boolean => {
      try {
        signalProcessGroup(Number(child.pid), 0);
        return false;
      } catch (cause) {
        return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
      }
    };

    // Windows process.kill leaves extension children and pipes alive; taskkill /T reaps the tree.
    const terminateWindowsTree = Effect.gen(function* () {
      if (hasExited()) return;
      const taskkill = yield* spawner.spawn(
        ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
          "/PID",
          String(child.pid),
          "/T",
          "/F",
        ]),
      );
      yield* taskkill.exitCode;
    }).pipe(Effect.scoped, Effect.ignore);

    const terminateProcess =
      platform === "win32"
        ? terminateWindowsTree
        : terminateChildProcess(killProcessGroup, hasExited, processGroupGone);

    // Register teardown immediately after spawn so interrupted setup cannot leak a detached process.
    yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));
    if (options.hold !== undefined) yield* options.hold(Number(child.pid));

    const pendingRequests = new Map<string, PendingRequest<RpcFailure>>();
    const events = yield* Queue.unbounded<StdioRpcRecord, RpcFailure>();
    const outgoing = yield* Queue.unbounded<Uint8Array, RpcFailure>();
    const transportDown = yield* Deferred.make<never, RpcFailure>();
    const exitDeferred = yield* Deferred.make<number, RpcFailure>();
    let nextRequestId = 0;

    const failTransport = Effect.fn("StdioRpc.failTransport")(function* (error: RpcFailure) {
      const claimed = yield* Deferred.fail(transportDown, error);
      if (!claimed) return;
      for (const [key, pending] of pendingRequests) {
        pendingRequests.delete(key);
        yield* Deferred.fail(pending.deferred, error);
      }
      yield* Queue.fail(outgoing, error);
      yield* Queue.fail(events, error);
    });

    // Reported before LF arrives so the request fails now instead of waiting out its timeout.
    const routeDroppedRecords = Effect.fnUntraced(function* (
      dropped: ReadonlyArray<DroppedJsonRecord>,
    ) {
      for (const record of dropped) {
        yield* Effect.logWarning(`Dropping oversized ${name} stdout record.`, {
          recordLength: record.length,
          maxRecordLength: MAX_RPC_RECORD_CHARS,
        });
        const id = droppedResponseId(record);
        const pending = id === undefined ? undefined : pendingRequests.get(id);
        if (id === undefined || pending === undefined) continue;
        pendingRequests.delete(id);
        yield* Deferred.fail(
          pending.deferred,
          new RpcFailure({
            operation: pending.operation,
            detail: `response is larger than the ${MAX_RPC_RECORD_CHARS}-character limit`,
          }),
        );
      }
    });

    const stderrDiagnostic = makeStderrDiagnostic?.();
    const routeRecord =
      /* Protocol records and writes include streaming deltas; avoid a span per record. */
      Effect.fnUntraced(function* (record: StdioRpcRecord) {
        if (record["type"] === "response" && typeof record["id"] === "string") {
          const pending = pendingRequests.get(record["id"]);
          if (pending !== undefined) {
            pendingRequests.delete(record["id"]);
            if (record["success"] === true) {
              // Stdout can lag stderr. Only diagnostics seen before this request are obsolete.
              stderrDiagnostic?.confirmThrough(pending.stderrLine);
              yield* Deferred.succeed(pending.deferred, record["data"]);
            } else {
              yield* Deferred.fail(
                pending.deferred,
                new RpcFailure({
                  operation: String(record["command"] ?? "request"),
                  detail: summarizeRpcError(record["error"]),
                  ...(record["error"] === undefined ? {} : { cause: record["error"] }),
                }),
              );
            }
            return;
          }
        }
        yield* Queue.offer(events, record);
      });

    // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
    yield* child.exitCode.pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          Deferred.fail(exitDeferred, new RpcFailure({ operation: "exit", cause })),
        onSuccess: (code) =>
          Effect.suspend(() => {
            childExited = true;
            return Deferred.succeed(exitDeferred, Number(code));
          }),
      }),
      Effect.forkIn(scope),
    );

    const stderrFiber = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          stderrDiagnostic?.push(chunk);
          return chunk.trim().length === 0
            ? Effect.void
            : // Log stderr length only; unbounded text may contain credentials or prompts.
              Effect.logDebug(`${name} stderr`, { stderrLength: chunk.length });
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

    yield* Effect.gen(function* () {
      const frame = makeJsonlFramer();
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            const { lines, dropped } = frame(chunk);
            yield* routeDroppedRecords(dropped);
            for (const line of lines) {
              const record = parseJsonRecord(line);
              if (record === undefined) {
                yield* Effect.logDebug(`Dropping non-JSON ${name} stdout line.`, {
                  lineLength: line.length,
                });
                continue;
              }
              yield* routeRecord(record);
            }
          }),
        ),
      );
      const flushed = frame("\n");
      yield* routeDroppedRecords(flushed.dropped);
      for (const line of flushed.lines) {
        const trailing = parseJsonRecord(line);
        if (trailing !== undefined) yield* routeRecord(trailing);
      }
    }).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => failTransport(new RpcFailure({ operation: "read", cause })),
        // The enclosing operation owns the span for this inline handler.
        onSuccess: Effect.fnUntraced(function* () {
          // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit error.
          diagnosingStdoutClose = true;
          // An extension can inherit stderr. Share the wall-clock deadline with the
          // exit wait and keep the exit code even if the pipe never closes.
          let exitCode: number | undefined;
          yield* Deferred.await(exitDeferred).pipe(
            Effect.tap((code) => {
              exitCode = code;
              return code === 0 || !stderrDiagnostic ? Effect.void : Fiber.await(stderrFiber);
            }),
            Effect.ignore,
            Effect.timeoutOption(STDOUT_CLOSE_DIAGNOSIS_TIMEOUT),
            Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          );
          return yield* failTransport(
            new RpcFailure({
              operation: "read",
              detail: describeStdoutClosure(name, exitCode),
              exitHint: exitCode ? stderrDiagnostic?.finish() : undefined,
            }),
          );
        }),
      }),
      Effect.forkIn(scope),
    );

    // Start the reader first so stdout-close diagnosis can win over broken-pipe stdin.
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(child.stdin),
      Effect.catchCause((cause) =>
        diagnosingStdoutClose
          ? Effect.void
          : failTransport(new RpcFailure({ operation: "write", cause })),
      ),
      Effect.forkIn(scope),
    );

    const send =
      /* Protocol records and writes include streaming deltas; avoid a span per record. */
      Effect.fnUntraced(function* (record: StdioRpcRecord): Effect.fn.Return<void, RpcFailure> {
        const accepted = yield* Queue.offer(
          outgoing,
          new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
        );
        if (!accepted) {
          return yield* Deferred.await(transportDown);
        }
      });

    const request = Effect.fn("StdioRpc.request")(function* (
      record: StdioRpcRecord,
      timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    ): Effect.fn.Return<unknown, RpcFailure | Timeout> {
      const id = `t3-${nextRequestId++}`;
      const deferred = yield* Deferred.make<unknown, RpcFailure>();
      const operation = String(record["type"] ?? "request");
      pendingRequests.set(id, { operation, deferred, stderrLine: stderrDiagnostic?.lastLine ?? 0 });
      yield* send({ ...record, id }).pipe(
        Effect.tapError(() => Effect.sync(() => pendingRequests.delete(id))),
      );
      return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.fail(
              new Timeout({
                operation,
                timeoutMs,
              }),
            ),
        }),
        Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(id))),
        Effect.onError(() => Effect.sync(() => pendingRequests.delete(id))),
      );
    });

    return {
      send,
      request,
      events,
      exited: Deferred.await(exitDeferred),
      terminate: failTransport(
        new RpcFailure({ operation: "terminate", detail: `${name} process was stopped` }),
      ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
    } satisfies StdioRpcConnection<RpcFailure, Timeout>;
  });
}

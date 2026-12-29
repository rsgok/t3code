import * as Semaphore from "effect/Semaphore";
import {
  type MiniMaxControlInput,
  MiniMaxControlResult,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const encodeBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeControl = Schema.decodeEffect(Schema.fromJsonString(MiniMaxControlResult));

export const makeMiniMaxControl = Effect.fn("MiniMax.control")(function* (
  path: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lock = yield* Semaphore.make(1);
  return Effect.fn("MiniMax.request")(function* (input: MiniMaxControlInput) {
    return yield* Effect.gen(function* () {
      const cmd = yield* resolveSpawnCommand(path, ["--control"], { env });
      const body = yield* encodeBody(input);
      const result = yield* spawnAndCollect(
        path,
        ChildProcess.make(cmd.command, cmd.args, {
          env,
          extendEnv: false,
          shell: cmd.shell,
          stdin: Stream.encodeText(Stream.make(body)),
        }),
      );
      if (result.code !== 0) return yield* Effect.fail("MiniMax control failed");
      return yield* decodeControl(result.stdout.trim());
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout(30000),
      Effect.scoped,
      lock.withPermits(1),
      // The stdin payload can contain a key. Never include raw process errors in the RPC.
      Effect.mapError(
        (error) =>
          new ProviderSetupError({
            cause: error instanceof Error ? error.name : "MiniMax request failed",
            instanceId: input.instanceId,
            operation: input.action,
            detail:
              "MiniMax could not apply the request. Refresh connections and check the configuration.",
          }),
      ),
    );
  });
});

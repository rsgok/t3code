import { TextGenerationError } from "@t3tools/contracts/git";
import * as Operations from "@t3tools/provider-core/server/textGenerationOperations";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { selectedOptions } from "./options.ts";

const encodeBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeText = Schema.decodeEffect(Schema.fromJsonString(Schema.NonEmptyString));
export const makeTextGeneration = Effect.fn("MiniMax.textGeneration")(function* (
  path: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const operations = (base?: string) => {
    const run: Operations.Runner = Effect.fn("MiniMax.generate")(function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;
      if (request.investigate && !base)
        return yield* Operations.investigationUnsupported(operation, "MiniMax");
      const text = yield* Effect.gen(function* () {
        const cmd = yield* resolveSpawnCommand(path, ["--generate"], { env });
        const body = yield* encodeBody({
          prompt,
          model: modelSelection.model,
          ...selectedOptions(modelSelection),
          base,
        });
        const result = yield* spawnAndCollect(
          path,
          ChildProcess.make(cmd.command, cmd.args, {
            env,
            cwd,
            extendEnv: false,
            shell: cmd.shell,
            stdin: Stream.encodeText(Stream.make(body)),
          }),
        );
        if (result.code !== 0) return yield* Effect.fail("MiniMax completion failed");
        return yield* decodeText(result.stdout.trim());
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeout(160000),
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              cause,
              detail: "MiniMax could not generate text. Check authentication, model and checkout.",
            }),
        ),
      );
      return yield* Operations.decodeJsonReply(request, "MiniMax", text);
    });
    return Operations.fromRunner("MiniMaxText", run);
  };
  const standard = operations();
  return {
    ...standard,
    generateReviewGuide: (input: Parameters<typeof standard.generateReviewGuide>[0]) =>
      operations(input.baseCommit).generateReviewGuide(input),
  };
});

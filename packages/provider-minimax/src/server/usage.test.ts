import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeSqlite from "node:sqlite";
import { miniMaxUsageReader } from "./usage.ts";

it.live(
  "reuses unchanged rows, appends only new ids and invalidates after pruning or a wider range",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(root, "v2", "sqlite");
      yield* fs.makeDirectory(dir, { recursive: true });
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(dir, "runtime-state.sqlite"))),
        (db) => Effect.sync(() => db.close()),
      );
      db.exec(
        "CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT,turn_id TEXT,model TEXT,ts INTEGER,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,cost_usd REAL)",
      );
      const insert = db.prepare(
        "INSERT INTO local_runtime_token_usage VALUES(NULL,'s','t','minimax/test',?,4,2,1,1,0,0)",
      );
      const reader = miniMaxUsageReader;
      if (reader.kind !== "scan") throw new Error("Expected a scan reader");
      const read = Effect.fn("MiniMaxTest.read")(function* (since: number) {
        const scans = yield* reader.scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("minimax"),
              environment: { MINIMAX_DATA_DIR: root },
              configured: true,
              config: undefined,
            },
          ],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: since,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        return scans[0]?.files?.[0]?.records ?? [];
      });
      insert.run(100);
      insert.run(200);
      const first = yield* read(200);
      assert.lengthOf(first, 1);
      assert.strictEqual(yield* read(200), first);
      insert.run(200);
      const next = yield* read(200);
      assert.lengthOf(next, 2);
      assert.strictEqual(next[0], first[0]);
      assert.notEqual(next[0]?.dedupeKey, next[1]?.dedupeKey);
      assert.lengthOf(yield* read(0), 3);
      db.exec("DELETE FROM local_runtime_token_usage WHERE id=2");
      insert.run(300);
      assert.deepEqual(
        (yield* read(0)).map((r) => r.timestampMs),
        [100, 200, 300],
      );
      assert.lengthOf(yield* read(300), 1);
    }).pipe(Effect.scoped, Effect.provide(Harness.testLayer())),
);

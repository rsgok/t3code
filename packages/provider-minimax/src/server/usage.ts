import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type { MiniMaxSettings } from "../settings.ts";

interface Row {
  readonly id: number;
  readonly session_id: string;
  readonly turn_id: string | null;
  readonly model: string | null;
  readonly ts: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_write_tokens: number;
  readonly cost_usd: number | null;
}

// Keep the gateway in the model identity for breakdowns and per-route overrides.
// Only remove MiniMax's custom provider prefix for the public price lookup.
function rateModel(model: string): string {
  return model.replace(/^custom_provider:[^/]+\/(?=.)/u, "");
}

function asRecord(row: Row): UsageRecord[] {
  if (!Number.isSafeInteger(row.ts) || row.ts < 0 || !row.session_id) return [];
  const totals = {
    uncachedInputTokens: tokenCount(row.input_tokens),
    cachedInputTokens: tokenCount(row.cache_read_tokens),
    cacheCreationTokens: tokenCount(row.cache_write_tokens),
    outputTokens: Math.max(tokenCount(row.output_tokens), tokenCount(row.reasoning_tokens)),
    reasoningTokens: tokenCount(row.reasoning_tokens),
  };
  if (totalTokens(totals) === 0) return [];
  const model = row.model?.trim() || "unknown";
  // The native runtime records zero when the provider has no price configured.
  const cost = row.cost_usd;
  return [
    {
      provider: "minimax",
      timestampMs: row.ts,
      model,
      rateModel: rateModel(model),
      sessionId: row.session_id,
      totals,
      reportedCostUsd: cost !== null && Number.isFinite(cost) && cost > 0 ? cost : null,
      speed: "standard",
      // Multiple requests in one turn can share a millisecond. Use the persisted
      // request row id, stable across scans, profile aliases and database copies.
      dedupeKey: ["minimax", row.session_id, row.turn_id ?? "", row.ts, row.id].join(":"),
    },
  ];
}

const read = Effect.fn("MiniMax.readUsage")(function* (filename: string, since: number) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`
      SELECT id, session_id, turn_id, model, ts, input_tokens, output_tokens,
             reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd
      FROM local_runtime_token_usage WHERE ts >= ${since} ORDER BY id
    `;
    return rows.flatMap(asRecord);
  }).pipe(
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename, readonly: true, writerWorker: true }).pipe(
        Layer.catch(() => NodeSqliteClient.layer({ filename, readonly: true })),
      ),
    ),
  );
});

export type MiniMaxUsageEnv = FileSystem.FileSystem | Path.Path;

export const miniMaxUsageReader: ProviderUsageReader<MiniMaxSettings, MiniMaxUsageEnv> = {
  kind: "scan",
  provider: "minimax",
  rateModel,
  scan: Effect.fn("miniMaxUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory,
  }) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const home = yield* HostProcess.HomeDirectory;
    const roots = new Map<string, boolean>();
    for (const { environment: env, config } of instances) {
      const override = env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim();
      const profile = env.MINIMAX_PROFILE?.trim();
      if (!override && profile && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(profile)) continue;
      const base = env.HOME || env.USERPROFILE || home;
      const root = override
        ? path.resolve(expandHomePath(override, base))
        : path.join(base, profile && profile !== "default" ? ".minimax-" + profile : ".minimax");
      // An allowed all-session view already covers narrower views of this profile.
      roots.set(root, (roots.get(root) ?? true) && config?.usageT3Only === true);
    }
    const results: ProviderUsageScan[] = [];
    for (const [dir, t3Only] of roots) {
      if (fromMemory) {
        results.push({ dir, t3Only, refreshing: true, files: [] });
        continue;
      }
      const filename = path.join(dir, "v2", "sqlite", "runtime-state.sqlite");
      const result = yield* Effect.gen(function* () {
        if (!(yield* fs.exists(filename)))
          return { dir, t3Only, files: null, status: "missing" } as const;
        const records = yield* read(filename, Math.max(windowStartMs, retentionCutoffMs));
        return { dir, t3Only, files: [{ path: filename, records }] } as const;
      }).pipe(
        Effect.orElseSucceed(
          () =>
            ({
              dir,
              t3Only,
              files: null,
              status: "failed",
              message: "Could not read the MiniMax Code usage database.",
            }) as const,
        ),
      );
      results.push(result);
    }
    return results;
  }),
};

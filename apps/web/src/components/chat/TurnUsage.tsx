import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import { createContext, use } from "react";

export type TurnPrices = Readonly<Record<string, UsageModelPriceOverride>>;
export const TurnUsageContext = createContext<{
  turns: ReadonlyMap<string, OrchestrationV2ProviderTurn>;
  prices: TurnPrices;
} | null>(null);

export function TurnUsage({ id }: { id: string }) {
  const gt = useGT();
  const context = use(TurnUsageContext);
  const turn = context?.turns.get(id);
  const usage = turn?.turnTokenUsage;
  if (!turn?.completedAt || !usage?.contextComponents || usage.usageStatus !== "complete")
    return null;
  const {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached = 0,
    cacheCreationTokens: writes = 0,
    models = [],
  } = usage;
  const seconds = turn.startedAt
    ? Math.max(
        0,
        (DateTime.toEpochMillis(turn.completedAt) - DateTime.toEpochMillis(turn.startedAt)) / 1000,
      )
    : null;
  const price = models.length === 1 ? context?.prices[models[0] ?? ""] : undefined;
  const amount = price
    ? ((input - cached - writes) * price.inputCostPerMillionTokens +
        cached * (price.cacheReadCostPerMillionTokens ?? price.inputCostPerMillionTokens) +
        writes * (price.cacheWriteCostPerMillionTokens ?? price.inputCostPerMillionTokens) +
        output * price.outputCostPerMillionTokens) /
      1_000_000
    : usage.costUsd;
  const cost =
    amount === undefined
      ? gt`Unpriced`
      : (price ? "≈" : "") +
        new Intl.NumberFormat(undefined, {
          style: "currency",
          currency: "USD",
          maximumFractionDigits: 8,
        }).format(amount);
  const total = usage.contextComponents.reduce((n, c) => n + c.tokens, 0);
  const names: Record<string, string> = {
    SYSTEM_PROMPT: gt`System prompt`,
    MEMORY: gt`Memory`,
    TOOLS: gt`Tools`,
    SKILLS: gt`Skills`,
    MESSAGES: gt`Messages`,
    OTHER: gt`Other`,
  };
  return (
    <details className="mt-1 text-xs text-muted-foreground tabular-nums">
      <summary className="w-fit cursor-pointer hover:text-foreground">
        {(input + output).toLocaleString()} {gt`tokens`} · {gt`Cache`}{" "}
        {input ? Math.round((100 * cached) / input) + "%" : "–"} · {cost}
        {seconds !== null ? " · " + seconds.toFixed(1) + "s" : null}
      </summary>
      <div className="mt-2 max-w-md space-y-1 rounded-md border p-3">
        <div className="break-all text-foreground">{models.join(", ")}</div>
        <div>
          {gt`Input`} {input.toLocaleString()} · {gt`Output`} {output.toLocaleString()} ·{" "}
          {gt`Cache`} {cached.toLocaleString()}
        </div>
        <div className="pt-1">
          {gt`Context`} {turn.tokenUsage?.usedTokens.toLocaleString()} /{" "}
          {turn.tokenUsage?.maxTokens?.toLocaleString() ?? "–"}
        </div>
        {usage.contextComponents.map((c) => (
          <div key={c.kind} className="grid grid-cols-[7rem_1fr_4rem] items-center gap-2">
            <span>{names[c.kind] ?? c.kind}</span>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-primary/65"
                style={{ width: (100 * c.tokens) / Math.max(1, total) + "%" }}
              />
            </div>
            <span className="text-right">{c.tokens.toLocaleString()}</span>
          </div>
        ))}
      </div>
    </details>
  );
}

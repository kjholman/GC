import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type Anthropic from "@anthropic-ai/sdk";
import { db } from "../db";
import { REGION_PRICE_MULTIPLIER } from "./region";

/** US$ per million tokens: input, output, cache read, cache write (5 min), cache write (1 h). */
const PRICES: Record<string, [number, number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5, 8],
  "claude-sonnet-5-5": [2, 10, 0.2, 2.5, 4],
  "claude-opus-5": [5, 25, 0.5, 6.25, 10],
  "claude-sonnet-5": [2, 10, 0.2, 2.5, 4],
  "claude-fable-5-1": [10, 50, 0.25, 12.5, 20],
  "claude-haiku-4-5": [1, 5, 0.1, 1.25, 2],
};
const WEB_SEARCH_USD = 0.01; // US$10 per 1,000 searches

function priceFor(model: string) {
  const key = Object.keys(PRICES).find((k) => model.startsWith(k));
  return PRICES[key ?? "claude-opus-5-5"];
}

/** Cost of one API response in US$. */
export function costOf(model: string, u: Anthropic.Beta.BetaUsage): number {
  const [inp, out, read, w5, w1h] = priceFor(model);
  const cc = (u as { cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } }).cache_creation;
  const write1h = cc?.ephemeral_1h_input_tokens ?? 0;
  const write5m = cc?.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens ?? 0) - write1h);
  const searches = (u as { server_tool_use?: { web_search_requests?: number } }).server_tool_use?.web_search_requests ?? 0;
  // US-only processing (inference_geo "us", see region.ts) is billed at 1.1x on every token type.
  const geo = (u as { inference_geo?: string | null }).inference_geo;
  const regional = geo === "global" ? 1 : REGION_PRICE_MULTIPLIER;
  return (
    (((u.input_tokens ?? 0) * inp + (u.output_tokens ?? 0) * out + (u.cache_read_input_tokens ?? 0) * read + write5m * w5 + write1h * w1h) / 1_000_000) * regional +
    searches * WEB_SEARCH_USD
  );
}

type Meter = { analysisId?: string; userId?: string | null; purpose: string; usd: number };
const store = new AsyncLocalStorage<Meter>();

/**
 * Runs `fn` with every AI call inside it attributed to `purpose`, the analysis (if given)
 * and the person whose AI credit it uses (`userId`; inherited from an enclosing scope).
 */
export function withMeter<T>(meter: Omit<Meter, "usd">, fn: () => Promise<T>): Promise<T> {
  const parent = store.getStore();
  return store.run({ ...meter, userId: meter.userId ?? parent?.userId ?? null, usd: 0 }, fn);
}

/** Total spent so far inside the current withMeter() scope. */
export const meteredUsd = () => store.getStore()?.usd ?? 0;

/** The analysis the current withMeter() scope belongs to, if any. */
export const currentAnalysisId = () => store.getStore()?.analysisId ?? null;

/** The person whose AI credit the current withMeter() scope uses, if any. */
export const currentUserId = () => store.getStore()?.userId ?? null;

/** The Message Batches API bills every token at half the standard rate. */
export const BATCH_PRICE_MULTIPLIER = 0.5;

/** Records one API response. Never throws. */
export function recordUsage(model: string, usage: Anthropic.Beta.BetaUsage, step: string, opts: { batch?: boolean } = {}) {
  const usd = costOf(model, usage) * (opts.batch ? BATCH_PRICE_MULTIPLIER : 1);
  const m = store.getStore();
  if (m) m.usd += usd;
  void db.aiUsage
    .create({
      data: {
        purpose: m?.purpose ?? "other",
        step,
        analysisId: m?.analysisId ?? null,
        userId: m?.userId ?? null,
        model,
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        usd,
      },
    })
    .catch((err) => console.error("[usage] could not record", err));
}

/** AI spend per deal in US$, every step of every version included (live while an analysis runs). */
export async function spendByDeal(dealIds: string[]): Promise<Map<string, number>> {
  if (!dealIds.length) return new Map();
  const rows = await db.$queryRaw<{ dealId: string; usd: number }[]>`
    SELECT a."dealId" AS "dealId", COALESCE(SUM(u."usd"), 0)::float AS "usd"
    FROM "AiUsage" u JOIN "Analysis" a ON a."id" = u."analysisId"
    WHERE a."dealId" = ANY(${dealIds})
    GROUP BY a."dealId"`;
  return new Map(rows.map((r) => [r.dealId, Number(r.usd)]));
}

/** AI spend so far for one analysis in US$. */
export async function spendForAnalysis(analysisId: string): Promise<number> {
  const r = await db.aiUsage.aggregate({ where: { analysisId }, _sum: { usd: true } });
  return r._sum.usd ?? 0;
}

/** "US$4.37", or "<US$0.01" for tiny amounts. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<US$0.01";
  return `US$${usd.toFixed(2)}`;
}

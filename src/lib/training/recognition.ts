import "server-only";
import { z } from "zod";
import { structuredCall } from "../ai/client";
import { db } from "../db";
import { env } from "../env";

/**
 * Whether the model already knows what became of a past company.
 *
 * A replayed screening is only a fair test if the model cannot simply remember the
 * ending. Before a backtest is scored, the same model that writes the memos is asked,
 * with no materials, what happened to the company after the decision year. If it can
 * name the outcome, the deal is marked recognised and the run page reports agreement
 * on recognised and unrecognised deals separately. Agreement on unrecognised deals is
 * the honest number.
 */

const RecognitionSchema = z.object({
  knowsCompany: z.boolean().describe("true only if you specifically know this company, not just its field."),
  whatHappened: z.string().describe("What you know happened to the company after the year given, in one or two sentences, or an empty string."),
  outcome: z.string().describe("One of: IPO, ACQUIRED, MERGED, WOUND_DOWN, STILL_PRIVATE, DONT_KNOW"),
});

const PROMPT = `You are being tested on what you already know. Answer from memory only. Do not guess from the name: if you do not specifically know this company, say so.`;

/** One question per deal; true when the model names an outcome for a company it says it knows. */
export async function recognises(companyName: string, year: number | null, sector: string | null): Promise<boolean> {
  const { data } = await structuredCall({
    schema: RecognitionSchema,
    system: [{ type: "text", text: PROMPT }],
    content: [
      {
        type: "text",
        text: `Company: ${companyName}${sector ? ` (${sector})` : ""}.${year ? ` An investor looked at it in ${year}.` : ""} Do you know this specific company, and what happened to it afterwards (listing, acquisition, merger, closure, or still private)?`,
      },
    ],
    effort: "low",
    maxTokens: 1500,
    step: "backtest recognition",
  });
  return data.knowsCompany && !/DONT_KNOW/i.test(data.outcome) && data.whatHappened.trim().length > 0;
}

/** Marks every result in the run with whether the model recognised the company. Failures leave it unknown. */
export async function markRecognition(runId: string) {
  if ((process.env.BACKTEST_RECOGNITION ?? "true") === "false") return;
  const rows = await db.backtestResult.findMany({
    where: { runId, recognised: null },
    select: { historicalDealId: true, historicalDeal: { select: { companyName: true, decisionYear: true, sector: true } } },
    distinct: ["historicalDealId"],
  });
  // What a model knows does not change between tests, so an earlier answer from the same model is reused.
  const model = env.anthropicModel;
  for (const r of rows) {
    try {
      const earlier = await db.backtestResult.findFirst({
        where: { historicalDealId: r.historicalDealId, recognised: { not: null }, runId: { not: runId }, run: { config: { path: ["model"], equals: model } } },
        select: { recognised: true },
      });
      const known = earlier?.recognised ?? (await recognises(r.historicalDeal.companyName, r.historicalDeal.decisionYear, r.historicalDeal.sector));
      await db.backtestResult.updateMany({ where: { runId, historicalDealId: r.historicalDealId }, data: { recognised: known } });
    } catch (err) {
      console.warn(`[backtest] recognition check failed for ${r.historicalDeal.companyName}: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
    }
  }
}

/** 95% Wilson interval for a proportion: honest bounds for small samples. */
export function wilson(successes: number, n: number): [number, number] | null {
  if (!n) return null;
  const z = 1.96;
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

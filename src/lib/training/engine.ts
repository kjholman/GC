import "server-only";
import { Prisma, type HistoricalDeal } from "@prisma/client";
import type Anthropic from "@anthropic-ai/sdk";
import { FEEDBACK_AREA_LABEL } from "../feedback/options";
import { db } from "../db";
import { env } from "../env";
import { buildFirmContext, describeError, fingerprint, memoCallArgs, structuredCall, type ContentBlock } from "../ai/analyst";
import { anthropic, batchParams, parseBatchMessage } from "../ai/client";
import { MemoSchema, normaliseMemo, type Memo } from "../ai/schema";
import { GradeSchema, RUBRIC, gradeResult, type RubricScores } from "../ai/rubric";
import { gradeArgs, gradeMemo, graderVersion } from "../ai/grader";
import { meteredUsd, withMeter } from "../ai/usage";
import { assertCredit, isCreditLimitError } from "../credits/limits";
import { configKey, currentConfig, promptVersion } from "../ai/version";
import { coverageNote, prepareFiles, type PreparedFiles } from "../ai/files";
import { SuggestionsSchema } from "../ai/schema";
import { SUGGEST_PRINCIPLES_PROMPT } from "../ai/prompts";
import { findPrecedents } from "./retrieval";
import { markRecognition, wilson } from "./recognition";

// ─── Historical deal ingestion ──────────────────────────────────────────────

/** Original materials (plus the internal memo, except in backtests) as model input. */
async function historicalFiles(h: HistoricalDeal, opts: { includeMemo: boolean; keepUploads?: string[] }): Promise<PreparedFiles> {
  // Batch requests can wait up to 24 hours, so their uploads are kept for 48.
  const prepared = await prepareFiles(
    h.deckData && h.deckFilename && h.deckMimeType
      ? [{ filename: h.deckFilename, mimeType: h.deckMimeType, sizeBytes: h.deckData.length, data: h.deckData, extractedText: h.deckExtractedText, context: "Original materials submitted to Genesys." }]
      : [],
    opts.keepUploads ? { expirySeconds: 48 * 3600 } : {},
  );
  opts.keepUploads?.push(...prepared.uploaded);
  // Extra files attached to this past deal in the Training Studio.
  const extra = await db.knowledgeFile.findMany({ where: { historicalDealId: h.id, status: "READY" }, select: { filename: true, extractedText: true, summary: true } });
  for (const f of extra) {
    const text = f.extractedText ?? f.summary;
    if (text) prepared.blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: text.slice(0, 200_000) }, title: f.filename, context: "Additional file on this past deal, added by the Genesys team." });
  }
  if (opts.includeMemo && h.icMemoText) {
    prepared.blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: h.icMemoText }, title: "Genesys internal memo", context: "Written by the Genesys team at the time." });
  }
  return prepared;
}

/** Reads a historical deal's materials and stores its fingerprint and digest. */
export async function ingestHistoricalDeal(id: string) {
  const h = await db.historicalDeal.findUnique({ where: { id } });
  if (!h) return;
  await db.historicalDeal.update({ where: { id }, data: { ingestStatus: "PROCESSING", ingestError: null } });
  let prepared: PreparedFiles | null = null;
  try {
    prepared = await historicalFiles(h, { includeMemo: true });
    const blocks: ContentBlock[] = prepared.blocks;
    if (!blocks.length) {
      // No materials: the partner-entered fields alone are enough to retrieve on.
      blocks.push({
        type: "text",
        text: `Company: ${h.companyName}\nSector: ${h.sector ?? "?"}\nModality: ${h.modality ?? "?"}\nIndication: ${h.indication ?? "?"}\nStage: ${h.stage ?? "?"}\nGenesys rationale: ${h.decisionRationale}`,
      });
    }
    const fp = await fingerprint(blocks);
    await db.historicalDeal.update({
      where: { id },
      data: {
        ingestStatus: "READY",
        sector: h.sector ?? fp.sector,
        modality: h.modality ?? fp.modality,
        indication: h.indication ?? fp.indication,
        stage: h.stage ?? fp.stage,
        tags: fp.tags,
        digest: fp.digest,
      },
    });
  } catch (err) {
    await db.historicalDeal.update({ where: { id }, data: { ingestStatus: "FAILED", ingestError: describeError(err).slice(0, 1000) } });
  } finally {
    await prepared?.cleanup();
  }
}

// ─── Accuracy tests (the evaluation suite) ──────────────────────────────────
//
// GAIA re-screens past deals from their original materials only, never seeing the
// partners' memo or decision, with precedents limited to earlier years and no web
// research (it would find how things turned out). Each memo is compared with what
// the firm decided, and graded on the partners' rubric by the automated grader.
// Screening each deal more than once measures how consistent the calls and scores
// are. Tests can run through the Message Batches API at half price.

/** What a correct screening call looks like, given what Genesys actually did. */
export function expectedFor(decision: HistoricalDeal["decision"]): "PURSUE" | "DECLINE" {
  return decision === "PASSED_AT_SCREENING" ? "DECLINE" : "PURSUE";
}

export function agrees(expected: string, ai: string) {
  return expected === "DECLINE" ? ai === "REJECT" : ai === "ADVANCE_TO_DILIGENCE" || ai === "PENDING_INFO";
}

export type BacktestMetrics = {
  scored: number;
  agreement: number;
  /** 95% range for agreement, given how few deals were scored. */
  agreementRange?: [number, number] | null;
  /**
   * Agreement split by whether the model already knew what became of the company.
   * Agreement on deals it did not recognise is the fair measure.
   */
  recognition?: {
    checked: number;
    recognised: number;
    unrecognised: { n: number; agreement: number; range: [number, number] | null };
    recognisedAgreement: number | null;
  } | null;
  confusion: Record<string, Record<string, number>>;
  missedWinners: string[];
  avoidedLosses: string[];
  falseAdvances: string[];
  bias: "optimistic" | "pessimistic" | "balanced";
  bySector: { sector: string; n: number; agreement: number }[];
  meanScoreByExpected: Record<string, number>;
  /** Chance a deal the firm pursued scores higher than one it declined (0.5 = no better than chance). */
  auc?: number | null;
  /** Across repeats of the same deal (only when each deal was screened more than once). */
  consistency?: {
    deals: number;
    repeats: number;
    /** Share of deals whose recommendation changed between repeats. */
    flipRate: number;
    /** Average gap between a deal's highest and lowest overall score. */
    meanSpread: number;
    maxSpread: number;
    /** Average gap per scorecard dimension. */
    dimensionSpread: { dimension: string; meanSpread: number }[];
    unstable: { name: string; calls: string[]; scores: number[] }[];
  } | null;
  /** The automated grader's rubric grades (1-5). */
  grades?: { n: number; mean: number; byCriterion: { id: string; label: string; mean: number }[] } | null;
};

type MetricRow = {
  historicalDealId: string;
  attempt: number;
  expected: string;
  aiRecommendation: string | null;
  aiScore: number | null;
  agree: boolean | null;
  recognised?: boolean | null;
  memo?: unknown;
  grade?: unknown;
  gradeScore?: number | null;
  deal: Pick<HistoricalDeal, "companyName" | "decision" | "outcome" | "sector">;
};

function auc(pos: number[], neg: number[]): number | null {
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

export function computeMetrics(rows: MetricRow[]): BacktestMetrics {
  const done = rows.filter((r) => r.aiRecommendation);
  const confusion: Record<string, Record<string, number>> = {};
  for (const r of done) {
    confusion[r.deal.decision] ??= { REJECT: 0, PENDING_INFO: 0, ADVANCE_TO_DILIGENCE: 0 };
    confusion[r.deal.decision][r.aiRecommendation!]++;
  }
  const tooHigh = done.filter((r) => r.expected === "DECLINE" && r.aiRecommendation !== "REJECT").length;
  const tooLow = done.filter((r) => r.expected === "PURSUE" && r.aiRecommendation === "REJECT").length;
  const sectors = new Map<string, { n: number; ok: number }>();
  for (const r of done) {
    const s = r.deal.sector ?? "Unclassified";
    const v = sectors.get(s) ?? { n: 0, ok: 0 };
    v.n++;
    if (r.agree) v.ok++;
    sectors.set(s, v);
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const names = (xs: MetricRow[]) => [...new Set(xs.map((r) => r.deal.companyName))];

  // Consistency across repeats of the same deal.
  const byDeal = new Map<string, MetricRow[]>();
  for (const r of done) byDeal.set(r.historicalDealId, [...(byDeal.get(r.historicalDealId) ?? []), r]);
  const repeated = [...byDeal.values()].filter((xs) => xs.length > 1);
  let consistency: BacktestMetrics["consistency"] = null;
  if (repeated.length) {
    const spread = (xs: number[]) => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0);
    const dims = new Map<string, number[]>();
    for (const xs of repeated) {
      const perDim = new Map<string, number[]>();
      for (const r of xs) {
        for (const s of ((r.memo as { scorecard?: { dimension: string; score: number }[] } | null)?.scorecard ?? [])) {
          perDim.set(s.dimension, [...(perDim.get(s.dimension) ?? []), s.score]);
        }
      }
      for (const [d, v] of perDim) dims.set(d, [...(dims.get(d) ?? []), spread(v)]);
    }
    const spreads = repeated.map((xs) => spread(xs.map((r) => r.aiScore ?? 0)));
    consistency = {
      deals: repeated.length,
      repeats: Math.max(...repeated.map((xs) => xs.length)),
      flipRate: repeated.filter((xs) => new Set(xs.map((r) => r.aiRecommendation)).size > 1).length / repeated.length,
      meanSpread: mean(spreads),
      maxSpread: Math.max(0, ...spreads),
      dimensionSpread: [...dims.entries()].map(([dimension, v]) => ({ dimension, meanSpread: mean(v) })).sort((a, b) => b.meanSpread - a.meanSpread),
      unstable: repeated
        .filter((xs) => new Set(xs.map((r) => r.aiRecommendation)).size > 1 || spread(xs.map((r) => r.aiScore ?? 0)) >= 15)
        .map((xs) => ({ name: xs[0].deal.companyName, calls: xs.map((r) => r.aiRecommendation!), scores: xs.map((r) => r.aiScore ?? 0) })),
    };
  }

  const graded = done.filter((r) => typeof r.gradeScore === "number");
  const grades: BacktestMetrics["grades"] = graded.length
    ? {
        n: graded.length,
        mean: mean(graded.map((r) => r.gradeScore!)),
        byCriterion: RUBRIC.flatMap((c) => {
          const xs = graded.map((r) => (r.grade as { scores?: RubricScores } | null)?.scores?.[c.id]).filter((x): x is number => typeof x === "number");
          return xs.length ? [{ id: c.id, label: c.label, mean: mean(xs) }] : [];
        }),
      }
    : null;

  const agreed = (xs: MetricRow[]) => xs.filter((r) => r.agree).length;
  const checked = done.filter((r) => typeof r.recognised === "boolean");
  const known = checked.filter((r) => r.recognised);
  const unknown = checked.filter((r) => !r.recognised);
  const recognition: BacktestMetrics["recognition"] = checked.length
    ? {
        checked: new Set(checked.map((r) => r.historicalDealId)).size,
        recognised: new Set(known.map((r) => r.historicalDealId)).size,
        unrecognised: { n: unknown.length, agreement: unknown.length ? agreed(unknown) / unknown.length : 0, range: wilson(agreed(unknown), unknown.length) },
        recognisedAgreement: known.length ? agreed(known) / known.length : null,
      }
    : null;

  return {
    scored: done.length,
    agreement: done.length ? agreed(done) / done.length : 0,
    agreementRange: wilson(agreed(done), done.length),
    recognition,
    confusion,
    missedWinners: names(done.filter((r) => r.deal.decision === "INVESTED" && ["IPO", "ACQUIRED", "MERGED"].includes(r.deal.outcome) && r.aiRecommendation === "REJECT")),
    avoidedLosses: names(done.filter((r) => r.deal.decision === "INVESTED" && r.deal.outcome === "WOUND_DOWN" && r.aiRecommendation === "REJECT")),
    falseAdvances: names(done.filter((r) => r.deal.decision === "PASSED_AT_SCREENING" && r.aiRecommendation === "ADVANCE_TO_DILIGENCE")),
    bias: tooHigh > tooLow * 1.5 && tooHigh >= 2 ? "optimistic" : tooLow > tooHigh * 1.5 && tooLow >= 2 ? "pessimistic" : "balanced",
    bySector: [...sectors.entries()].map(([sector, v]) => ({ sector, n: v.n, agreement: v.ok / v.n })).sort((a, b) => b.n - a.n),
    meanScoreByExpected: {
      PURSUE: Math.round(mean(done.filter((r) => r.expected === "PURSUE").map((r) => r.aiScore ?? 0))),
      DECLINE: Math.round(mean(done.filter((r) => r.expected === "DECLINE").map((r) => r.aiScore ?? 0))),
    },
    auc: auc(done.filter((r) => r.expected === "PURSUE").map((r) => r.aiScore ?? 0), done.filter((r) => r.expected === "DECLINE").map((r) => r.aiScore ?? 0)),
    consistency,
    grades,
  };
}

const DECISION_TEXT: Record<string, string> = {
  INVESTED: "Genesys invested",
  PASSED_AFTER_DILIGENCE: "Genesys passed after diligence",
  PASSED_AT_SCREENING: "Genesys declined at screening",
};

/** The reference the grader grades a replayed memo against. */
function referenceFor(h: Pick<HistoricalDeal, "decision" | "decisionRationale" | "outcome" | "outcomeNotes">) {
  return { decision: DECISION_TEXT[h.decision] ?? h.decision, rationale: h.decisionRationale, outcome: `${h.outcome}${h.outcomeNotes ? `: ${h.outcomeNotes}` : ""}` };
}

type ResultWithDeal = Prisma.BacktestResultGetPayload<{ include: { historicalDeal: true } }>;

/** The memo request for one replayed deal. */
async function replayArgs(h: HistoricalDeal, prepared: PreparedFiles, firmContext: string, repeats: number) {
  const precedents = await findPrecedents(h.digest ? { ...h, text: h.digest } : h, { excludeHistoricalId: h.id, beforeYear: h.decisionYear });
  return memoCallArgs({
    companyName: h.companyName,
    docs: prepared.blocks,
    firmContext,
    precedents,
    research: null,
    coverage: coverageNote(prepared),
    backtest: { year: h.decisionYear },
    cache: { firm: true, docs: repeats > 1 },
  });
}

async function saveMemo(result: ResultWithDeal, memo: Memo) {
  await db.backtestResult.update({
    where: { id: result.id },
    data: { aiRecommendation: memo.recommendation, aiScore: memo.overallScore, agree: agrees(result.expected, memo.recommendation), memo: memo as unknown as Prisma.InputJsonValue },
  });
}

async function saveGrade(resultId: string, g: { scores: RubricScores; overall: number; summary: string; reasons: Record<string, string> }) {
  await db.backtestResult.update({
    where: { id: resultId },
    data: { grade: { scores: g.scores, summary: g.summary, reasons: g.reasons, graderVersion: graderVersion() } as Prisma.InputJsonValue, gradeScore: g.overall },
  });
}

/** Replays the analyst on historical deals and scores it against the firm's real decisions. */
export async function runBacktest(runId: string) {
  const run = await db.backtestRun.findUnique({ where: { id: runId } });
  if (!run || run.status === "COMPLETE" || run.status === "FAILED") return;
  await db.backtestRun.update({ where: { id: runId }, data: { status: "RUNNING" } });
  try {
    // The live track record is left out: it describes later deals than the ones replayed.
    const firmContext = await buildFirmContext({ trackRecord: false });
    if (run.useBatch) await runBatched(run.id, firmContext);
    else await runDirect(run.id, run.repeats, run.gradeMemos, firmContext);
    if (!(await stopped(runId))) await finishRun(runId);
  } catch (err) {
    // A partner who pressed Stop already recorded why.
    if (await stopped(runId)) return;
    await db.backtestRun.update({ where: { id: runId }, data: { status: "FAILED", error: describeError(err).slice(0, 1000) } });
  } finally {
    const usd = meteredUsd();
    if (usd > 0) await db.$executeRaw`UPDATE "BacktestRun" SET "costUsd" = COALESCE("costUsd", 0) + ${usd} WHERE "id" = ${runId}`.catch(() => {});
  }
}

async function stopped(runId: string) {
  return (await db.backtestRun.findUnique({ where: { id: runId }, select: { status: true } }))?.status === "FAILED";
}

async function finishRun(runId: string) {
  await markRecognition(runId);
  const rows = await db.backtestResult.findMany({
    where: { runId },
    include: { historicalDeal: { select: { companyName: true, decision: true, outcome: true, sector: true } } },
  });
  const metrics = computeMetrics(rows.map((r) => ({ ...r, deal: r.historicalDeal })));
  await db.backtestRun.update({
    where: { id: runId },
    data: { status: "COMPLETE", completedAt: new Date(), batchState: Prisma.DbNull, completed: rows.length, metrics: metrics as unknown as Prisma.InputJsonValue },
  });
}

/** One deal at a time, its repeats back to back so they share the cached documents. */
async function runDirect(runId: string, repeats: number, grade: boolean, firmContext: string) {
  const pending = await db.backtestResult.findMany({
    where: { runId, OR: [{ aiRecommendation: null, error: null }, ...(grade ? [{ aiRecommendation: { not: null }, gradeScore: null, error: null }] : [])] },
    include: { historicalDeal: true },
    orderBy: [{ historicalDealId: "asc" }, { attempt: "asc" }],
  });
  const byDeal = new Map<string, ResultWithDeal[]>();
  for (const r of pending) byDeal.set(r.historicalDealId, [...(byDeal.get(r.historicalDealId) ?? []), r]);
  for (const results of byDeal.values()) {
    const h = results[0].historicalDeal;
    let prepared: PreparedFiles | null = null;
    try {
      for (const result of results) {
        if (await stopped(runId)) return;
        try {
          let memo = result.memo as unknown as Memo | null;
          if (!result.aiRecommendation) {
            prepared ??= await historicalFiles(h, { includeMemo: false }); // never show the answer key
            if (!prepared.blocks.length) throw new Error("No materials to replay.");
            const { data } = await structuredCall(await replayArgs(h, prepared, firmContext, repeats));
            memo = normaliseMemo(data);
            await saveMemo(result, memo);
          }
          if (grade && memo) await saveGrade(result.id, await gradeMemo({ memo, reference: referenceFor(h) }));
        } catch (err) {
          if (isCreditLimitError(err)) throw err;
          await db.backtestResult.update({ where: { id: result.id }, data: { error: describeError(err).slice(0, 1000) } });
        }
        await db.backtestRun.update({ where: { id: runId }, data: { completed: { increment: 1 } } });
      }
    } finally {
      await prepared?.cleanup();
    }
  }
}

// ─── Batch mode ─────────────────────────────────────────────────────────────

type BatchState = { phase: "memos" | "grades"; batchId: string; fileIds?: string[] };
const POLL_MS = () => Number(process.env.BATCH_POLL_MS ?? 60_000);

/** Waits for a batch to finish, keeping the run's progress up to date. */
async function waitForBatch(runId: string, batchId: string, base: number) {
  for (;;) {
    const b = await anthropic().beta.messages.batches.retrieve(batchId);
    const c = b.request_counts;
    await db.backtestRun.update({ where: { id: runId }, data: { completed: base + c.succeeded + c.errored + c.canceled + c.expired } });
    if (b.processing_status === "ended") return;
    const run = await db.backtestRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (run?.status === "FAILED") {
      await anthropic().beta.messages.batches.cancel(batchId).catch(() => {});
      throw new Error("The test was stopped.");
    }
    await new Promise((r) => setTimeout(r, POLL_MS()));
  }
}

/** Every result of a finished batch, by custom_id. */
async function batchResults(batchId: string) {
  const out = new Map<string, Anthropic.Beta.Messages.BetaMessageBatchIndividualResponse["result"]>();
  for await (const r of await anthropic().beta.messages.batches.results(batchId)) out.set(r.custom_id, r.result);
  return out;
}

const failure = (r: Anthropic.Beta.Messages.BetaMessageBatchIndividualResponse["result"] | undefined) =>
  !r ? "No result came back for this request." : r.type === "errored" ? `The AI service rejected it: ${r.error.error?.message ?? r.error.error?.type ?? "error"}` : r.type === "expired" ? "It expired before it was processed." : "It was cancelled.";

/**
 * Batch mode: every memo goes in one batch, then every grade in a second one. The batch
 * in flight is saved on the run, so a server restart picks it up where it left off.
 */
async function runBatched(runId: string, firmContext: string) {
  const run = await db.backtestRun.findUniqueOrThrow({ where: { id: runId } });
  let state = run.batchState as BatchState | null;

  // Phase 1: memos.
  if (!state || state.phase === "memos") {
    const pending = await db.backtestResult.findMany({ where: { runId, aiRecommendation: null, error: null }, include: { historicalDeal: true } });
    if (!state && pending.length) {
      await assertCredit();
      const fileIds: string[] = [];
      const requests: Anthropic.Beta.Messages.BatchCreateParams.Request[] = [];
      const byDeal = new Map<string, ResultWithDeal[]>();
      for (const r of pending) byDeal.set(r.historicalDealId, [...(byDeal.get(r.historicalDealId) ?? []), r]);
      for (const results of byDeal.values()) {
        const h = results[0].historicalDeal;
        try {
          const prepared = await historicalFiles(h, { includeMemo: false, keepUploads: fileIds });
          if (!prepared.blocks.length) throw new Error("No materials to replay.");
          const args = await replayArgs(h, prepared, firmContext, run.repeats);
          for (const r of results) requests.push({ custom_id: r.id, params: batchParams(args) });
        } catch (err) {
          await db.backtestResult.updateMany({ where: { id: { in: results.map((r) => r.id) } }, data: { error: describeError(err).slice(0, 1000) } });
        }
      }
      if (requests.length) {
        const batch = await anthropic().beta.messages.batches.create({ requests });
        state = { phase: "memos", batchId: batch.id, fileIds };
        await db.backtestRun.update({ where: { id: runId }, data: { batchState: state as unknown as Prisma.InputJsonValue } });
      }
    }
    if (state?.phase === "memos") {
      await waitForBatch(runId, state.batchId, 0);
      const results = await batchResults(state.batchId);
      const rows = await db.backtestResult.findMany({ where: { runId, aiRecommendation: null, error: null }, include: { historicalDeal: true } });
      for (const row of rows) {
        const r = results.get(row.id);
        try {
          if (r?.type !== "succeeded") throw new Error(failure(r));
          const { data } = await parseBatchMessage({ schema: MemoSchema, step: "memo (accuracy test)", effort: "medium", content: [] }, r.message);
          await saveMemo(row, normaliseMemo(data));
        } catch (err) {
          await db.backtestResult.update({ where: { id: row.id }, data: { error: describeError(err).slice(0, 1000) } });
        }
      }
      // The documents uploaded for this batch are no longer needed.
      await Promise.all((state.fileIds ?? []).map((id) => anthropic().files.delete(id).catch(() => undefined)));
      state = null;
      await db.backtestRun.update({ where: { id: runId }, data: { batchState: Prisma.DbNull } });
    }
  }

  // Phase 2: grades.
  if (!run.gradeMemos) return;
  if (!state) {
    const toGrade = await db.backtestResult.findMany({ where: { runId, aiRecommendation: { not: null }, gradeScore: null, error: null }, include: { historicalDeal: true } });
    if (!toGrade.length) return;
    await assertCredit();
    const requests: Anthropic.Beta.Messages.BatchCreateParams.Request[] = [];
    for (const row of toGrade) {
      requests.push({ custom_id: row.id, params: batchParams(await gradeArgs({ memo: row.memo as unknown as Memo, reference: referenceFor(row.historicalDeal) })) });
    }
    const batch = await anthropic().beta.messages.batches.create({ requests });
    state = { phase: "grades", batchId: batch.id };
    await db.backtestRun.update({ where: { id: runId }, data: { batchState: state as unknown as Prisma.InputJsonValue } });
  }
  const memosDone = await db.backtestResult.count({ where: { runId, gradeScore: { not: null } } });
  await waitForBatch(runId, state.batchId, memosDone);
  const results = await batchResults(state.batchId);
  const rows = await db.backtestResult.findMany({ where: { runId, aiRecommendation: { not: null }, gradeScore: null } });
  for (const row of rows) {
    const r = results.get(row.id);
    if (r?.type !== "succeeded") continue; // an ungraded memo still counts for agreement
    try {
      const { data } = await parseBatchMessage({ schema: GradeSchema, step: "memo grading", effort: "medium", content: [] }, r.message);
      await saveGrade(row.id, gradeResult(data));
    } catch (err) {
      console.error("[backtest] could not read a grade", row.id, err);
    }
  }
}

/** Accuracy tests a restart interrupted: picked up where they left off (a batch in flight keeps running at Anthropic). */
export async function resumeBacktests() {
  const runs = await db.backtestRun.findMany({ where: { status: { in: ["RUNNING", "QUEUED"] } }, select: { id: true, createdById: true } });
  for (const r of runs) {
    void withMeter({ purpose: "accuracy tests", userId: r.createdById }, () => runBacktest(r.id)).catch((err) => console.error("[startup] could not resume accuracy test", r.id, err));
  }
  if (runs.length) console.log(`[startup] resumed ${runs.length} accuracy test${runs.length === 1 ? "" : "s"}`);
}

export async function trainingSnapshot() {
  const [principles, exemplars, archive, feedback] = await Promise.all([
    db.investmentPrinciple.count({ where: { active: true } }),
    db.exemplar.count({ where: { active: true } }),
    db.historicalDeal.count({ where: { ingestStatus: "READY" } }),
    db.analysisFeedback.count(),
  ]);
  const config = currentConfig();
  return { principles, exemplars, archive, feedback, model: env.anthropicModel, effort: env.analysisEffort, config, configKey: configKey(config), promptVersion: promptVersion() };
}

// ─── Calibration → principle suggestions ────────────────────────────────────

export async function generatePrincipleSuggestions(): Promise<number> {
  const [feedback, principles] = await Promise.all([
    db.analysisFeedback.findMany({
      orderBy: { createdAt: "desc" },
      take: 150,
      include: { analysis: { select: { recommendation: true, overallScore: true, deal: { select: { companyName: true, sector: true, modality: true } } } } },
    }),
    db.investmentPrinciple.findMany({ where: { active: true } }),
  ]);
  if (feedback.length < 3) throw new Error("At least three partner reviews are needed to look for patterns.");
  const text = [
    "## Partner critiques",
    ...feedback.map(
      (f) =>
        `- ${f.analysis.deal.companyName} (${f.analysis.deal.sector ?? "?"}; ${f.analysis.deal.modality ?? "?"}): AI said ${f.analysis.recommendation} (score ${f.analysis.overallScore}); partner verdict ${f.verdict}${f.correctedRecommendation ? ` → should be ${f.correctedRecommendation}` : ""}${f.areas.length ? `; issues: ${f.areas.map((a) => FEEDBACK_AREA_LABEL[a] ?? a).join("; ")}` : ""}. "${f.comment}"${f.lesson ? ` Lesson drawn: ${f.lesson}` : ""}`,
    ),
    "",
    "## Existing principles",
    ...(principles.length ? principles.map((p) => `- ${p.title}: ${p.body}`) : ["(none)"]),
  ].join("\n");
  const { data } = await structuredCall({
    schema: SuggestionsSchema,
    step: "principle suggestions",
    effort: "medium",
    maxTokens: 16000,
    content: [{ type: "text", text: `${SUGGEST_PRINCIPLES_PROMPT}\n\n${text}` }],
  });
  if (data.suggestions.length) {
    await db.principleSuggestion.createMany({ data: data.suggestions.slice(0, 6) });
  }
  return data.suggestions.length;
}

const SUGGEST_KEY = "training.suggestions_checked_at";

/**
 * Called after each partner review: once three new reviews have come in since the
 * last look, search all feedback for patterns and queue suggested principles in
 * the Training Studio for partners to accept or dismiss. Nothing changes the
 * analyst's principles until a partner accepts.
 */
export async function maybeSuggestPrinciples(): Promise<number> {
  const last = await db.firmSetting.findUnique({ where: { key: SUGGEST_KEY } });
  const since = last?.value ? new Date(last.value) : new Date(0);
  const [total, fresh] = await Promise.all([db.analysisFeedback.count(), db.analysisFeedback.count({ where: { createdAt: { gt: since } } })]);
  if (total < 3 || fresh < 3) return 0;
  await db.firmSetting.upsert({ where: { key: SUGGEST_KEY }, create: { key: SUGGEST_KEY, value: new Date().toISOString() }, update: { value: new Date().toISOString() } });
  return generatePrincipleSuggestions();
}

// ─── Dataset export (for training a proprietary model later) ────────────────

export async function* exportDataset(): AsyncGenerator<string> {
  const archive = await db.historicalDeal.findMany({ where: { ingestStatus: "READY" } });
  for (const h of archive) {
    yield JSON.stringify({
      type: "historical_decision",
      company: h.companyName,
      year: h.decisionYear,
      profile: { sector: h.sector, modality: h.modality, indication: h.indication, stage: h.stage, tags: h.tags },
      materials_digest: h.digest,
      materials_text: h.deckExtractedText,
      label: { decision: h.decision, rationale: h.decisionRationale, outcome: h.outcome, outcome_notes: h.outcomeNotes },
    }) + "\n";
  }
  const exemplars = await db.exemplar.findMany({ where: { active: true } });
  for (const e of exemplars) {
    yield JSON.stringify({ type: "endorsed_memo", title: e.title, profile: { sector: e.sector, modality: e.modality, tags: e.tags }, memo: e.memo, commentary: e.partnerCommentary }) + "\n";
  }
  const feedback = await db.analysisFeedback.findMany({
    include: { analysis: { select: { memo: true, recommendation: true, overallScore: true, deal: { select: { companyName: true, sector: true, modality: true, tags: true } } } } },
  });
  for (const f of feedback) {
    yield JSON.stringify({
      type: "partner_feedback",
      company: f.analysis.deal.companyName,
      profile: { sector: f.analysis.deal.sector, modality: f.analysis.deal.modality, tags: f.analysis.deal.tags },
      ai: { recommendation: f.analysis.recommendation, score: f.analysis.overallScore, memo: f.analysis.memo },
      label: { verdict: f.verdict, corrected_recommendation: f.correctedRecommendation, issues: f.areas, comment: f.comment, lesson: f.lesson, applies_to: f.appliesTo },
    }) + "\n";
  }
}

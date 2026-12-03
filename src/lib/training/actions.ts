"use server";

import { after } from "next/server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { interpretFeedback } from "../feedback/interpret";
import { withMeter } from "../ai/usage";
import { creditBlock } from "../credits/limits";
import type { FieldChange } from "../changes";
import type { HistoricalDecision, PortfolioOutcome, Prisma } from "@prisma/client";
import { db } from "../db";
import { audit } from "../audit";
import { requireRole } from "../auth/session";
import { MAX_FILE_BYTES, extractText, familyOf, resolveMimeType } from "../ai/extract";
import { processKnowledgeFile, storeKnowledgeFile } from "../knowledge/files";
import { MemoSchema, SCORE_DIMENSIONS, normaliseMemo, type Memo } from "../ai/schema";
import { FIRM_SETTINGS, getFirmSettings } from "./settings";
import { expectedFor, generatePrincipleSuggestions, ingestHistoricalDeal, runBacktest, trainingSnapshot } from "./engine";
import { gradeUngraded } from "../ai/grader";

export type TrainState = { ok: boolean; error?: string; message?: string };

const DECISIONS: HistoricalDecision[] = ["INVESTED", "PASSED_AFTER_DILIGENCE", "PASSED_AT_SCREENING"];
const OUTCOMES: PortfolioOutcome[] = ["ACTIVE", "IPO", "ACQUIRED", "MERGED", "WOUND_DOWN", "UNKNOWN"];

function str(fd: FormData, k: string) {
  const v = fd.get(k);
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** A file the model can read as the deal's original deck (used in accuracy tests). */
function isDeckCandidate(f: File) {
  const mime = resolveMimeType(f.name, f.type);
  return !!mime && f.size <= MAX_FILE_BYTES && ["pdf", "pptx", "docx", "image"].includes(familyOf(mime) ?? "");
}

async function prepareDeck(file: File | null) {
  if (!file || file.size === 0) return {};
  const mime = resolveMimeType(file.name, file.type)!;
  const buf = Buffer.from(await file.arrayBuffer());
  return { deckFilename: file.name, deckMimeType: mime, deckData: buf, deckExtractedText: await extractText(buf, mime) };
}

/**
 * Splits a past deal's uploads: the first file the model can read natively becomes
 * the original deck; everything else (any type, any size) is kept as an extra file.
 */
function splitUploads(files: File[]) {
  const deck = files.find(isDeckCandidate) ?? null;
  return { deck, extras: files.filter((f) => f !== deck) };
}

async function storeExtras(dealId: string, extras: File[], userId: string) {
  const ids: string[] = [];
  for (const f of extras) ids.push((await storeKnowledgeFile(f, { scope: "PAST_DEAL", historicalDealId: dealId, uploadedById: userId })).id);
  return ids;
}

function scheduleIngest(userId: string, ids: string[], fileIds: string[] = []) {
  after(async () => {
    await withMeter({ purpose: "reading past deals", userId }, async () => {
      for (const id of fileIds) await processKnowledgeFile(id);
      for (const id of ids) await ingestHistoricalDeal(id);
    });
  });
}

// ─── Deal archive ───────────────────────────────────────────────────────────

export async function addHistoricalDealAction(_: TrainState, fd: FormData): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const blocked = await creditBlock(user.id);
  if (blocked) return { ok: false, error: blocked };
  const companyName = str(fd, "companyName");
  const decision = str(fd, "decision") as HistoricalDecision | null;
  const rationale = str(fd, "decisionRationale");
  if (!companyName || !decision || !DECISIONS.includes(decision) || !rationale) {
    return { ok: false, error: "Company, decision and the partners' rationale are required." };
  }
  const outcome = (str(fd, "outcome") ?? "UNKNOWN") as PortfolioOutcome;
  const year = Number(str(fd, "decisionYear"));
  try {
    const uploads = [...fd.getAll("files"), ...fd.getAll("deck")].filter((f): f is File => f instanceof File && f.size > 0);
    const { deck: deckFile, extras } = splitUploads(uploads);
    const deck = await prepareDeck(deckFile);
    const h = await db.historicalDeal.create({
      data: {
        companyName,
        decision,
        decisionRationale: rationale,
        decisionYear: Number.isInteger(year) && year > 1990 ? year : null,
        outcome: OUTCOMES.includes(outcome) ? outcome : "UNKNOWN",
        outcomeNotes: str(fd, "outcomeNotes"),
        sector: str(fd, "sector"),
        modality: str(fd, "modality"),
        indication: str(fd, "indication"),
        stage: str(fd, "stage"),
        icMemoText: str(fd, "icMemoText"),
        createdById: user.id,
        ...deck,
      },
    });
    const fileIds = await storeExtras(h.id, extras, user.id);
    await audit("training.archive_added", { userId: user.id, entity: "HistoricalDeal", entityId: h.id, meta: { name: companyName } });
    scheduleIngest(user.id, [h.id], fileIds);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  revalidatePath("/training/archive");
  return { ok: true, message: `${companyName} added. The analyst is reading the materials.` };
}


const DECISION_ALIASES: Record<string, HistoricalDecision> = {
  invested: "INVESTED", invest: "INVESTED", yes: "INVESTED",
  passed_after_diligence: "PASSED_AFTER_DILIGENCE", "passed after diligence": "PASSED_AFTER_DILIGENCE", diligence: "PASSED_AFTER_DILIGENCE",
  passed_at_screening: "PASSED_AT_SCREENING", "passed at screening": "PASSED_AT_SCREENING", passed: "PASSED_AT_SCREENING", declined: "PASSED_AT_SCREENING", no: "PASSED_AT_SCREENING",
};

export async function importArchiveCsvAction(_: TrainState, fd: FormData): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const blocked = await creditBlock(user.id);
  if (blocked) return { ok: false, error: blocked };
  const csv = fd.get("csv");
  if (!(csv instanceof File) || csv.size === 0) return { ok: false, error: "Attach the CSV or Excel file." };
  const decks = new Map(
    fd.getAll("decks").filter((f): f is File => f instanceof File && f.size > 0).map((f) => [f.name.toLowerCase(), f]),
  );
  // CSV or Excel, with either the column keys or their labels as headers.
  const { readTable, headerKeys, TEMPLATES } = await import("../knowledge/templates");
  const rows = await readTable(csv);
  if (rows.length < 2) return { ok: false, error: "The file has no data rows." };
  const header = headerKeys(rows[0], TEMPLATES["past-deals"]);
  const col = (r: string[], k: string) => {
    const i = header.indexOf(k);
    return i >= 0 ? r[i]?.trim() || null : null;
  };
  if (!header.includes("company") || !header.includes("decision")) {
    return { ok: false, error: "The file needs at least 'company' and 'decision' columns. Download the template." };
  }

  const created: string[] = [];
  const createdFiles: string[] = [];
  const problems: string[] = [];
  for (const [n, r] of rows.slice(1).entries()) {
    const company = col(r, "company");
    const decision = DECISION_ALIASES[(col(r, "decision") ?? "").toLowerCase()] ?? (DECISIONS.find((d) => d === col(r, "decision")?.toUpperCase()) as HistoricalDecision | undefined);
    if (!company || !decision) {
      problems.push(`row ${n + 2}: missing company or unrecognised decision`);
      continue;
    }
    const outcomeRaw = (col(r, "outcome") ?? "UNKNOWN").toUpperCase().replace(/\s+/g, "_");
    const year = Number(col(r, "year"));
    // deck_filename may list several files separated by ";" (deck, model, memo…).
    const names = (col(r, "deck_filename") ?? "").split(/[;|]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const rowFiles: File[] = [];
    for (const name of names) {
      const f = decks.get(name);
      if (f) rowFiles.push(f);
      else problems.push(`row ${n + 2}: "${name}" not attached`);
    }
    const { deck: deckFile, extras } = splitUploads(rowFiles);
    let deck = {};
    try { deck = await prepareDeck(deckFile); } catch (e) { problems.push(`row ${n + 2}: ${(e as Error).message}`); }
    const h = await db.historicalDeal.create({
      data: {
        companyName: company,
        decision,
        decisionRationale: col(r, "rationale") ?? "(rationale not recorded)",
        decisionYear: Number.isInteger(year) && year > 1990 ? year : null,
        outcome: OUTCOMES.includes(outcomeRaw as PortfolioOutcome) ? (outcomeRaw as PortfolioOutcome) : "UNKNOWN",
        outcomeNotes: col(r, "outcome_notes"),
        sector: col(r, "sector"),
        modality: col(r, "modality"),
        indication: col(r, "indication"),
        stage: col(r, "stage"),
        createdById: user.id,
        ...deck,
      },
    });
    created.push(h.id);
    createdFiles.push(...(await storeExtras(h.id, extras, user.id)));
  }
  await audit("training.archive_imported", { userId: user.id, meta: { rows: created.length } });
  scheduleIngest(user.id, created, createdFiles);
  revalidatePath("/training/archive");
  return {
    ok: true,
    message: `Imported ${created.length} deal${created.length === 1 ? "" : "s"}; ingestion is running in the background.${problems.length ? ` Issues: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? "…" : ""}` : ""}`,
  };
}

export async function retryIngestAction(id: string) {
  const user = await requireRole("PARTNER");
  if (await creditBlock(user.id)) return;
  const h = await db.historicalDeal.findUnique({ where: { id }, select: { companyName: true } });
  await audit("training.archive_retried", { userId: user.id, entity: "HistoricalDeal", entityId: id, meta: { name: h?.companyName } });
  scheduleIngest(user.id, [id]);
  revalidatePath("/training/archive");
}

export async function deleteHistoricalDealAction(id: string) {
  const user = await requireRole("PARTNER");
  const removed = await db.historicalDeal.delete({ where: { id } });
  await audit("training.archive_deleted", {
    userId: user.id, entity: "HistoricalDeal", entityId: id,
    meta: { name: removed.companyName, changes: [{ field: "Past deal", from: `${removed.companyName} (${removed.decisionYear ?? "year unknown"}, ${removed.decision.replaceAll("_", " ").toLowerCase()})`, to: "(removed)" }] },
  });
  revalidatePath("/training/archive");
}

// ─── Exemplars ──────────────────────────────────────────────────────────────

export async function saveExemplarAction(sourceAnalysisId: string, _: TrainState, fd: FormData): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const analysis = await db.analysis.findUnique({ where: { id: sourceAnalysisId }, include: { deal: true } });
  if (!analysis?.memo) return { ok: false, error: "Source memo not found." };
  const base = analysis.memo as unknown as Memo;
  const recommendation = str(fd, "recommendation") as Memo["recommendation"] | null;
  const commentary = str(fd, "partnerCommentary");
  if (!commentary) return { ok: false, error: "Add partner commentary: what makes this the standard to emulate." };

  const edited: Memo = {
    ...base,
    recommendation: recommendation ?? base.recommendation,
    overallScore: Number(str(fd, "overallScore") ?? base.overallScore),
    worthOurTime: {
      verdict: (recommendation ?? base.recommendation) !== "REJECT",
      headline: str(fd, "headline") ?? base.worthOurTime.headline,
      rationale: str(fd, "rationale") ?? base.worthOurTime.rationale,
    },
    executiveSummary: str(fd, "executiveSummary") ?? base.executiveSummary,
    scorecard: base.scorecard.map((s) => {
      const i = SCORE_DIMENSIONS.indexOf(s.dimension);
      return {
        ...s,
        score: Number(str(fd, `score_${i}`) ?? s.score),
        assessment: str(fd, `assessment_${i}`) ?? s.assessment,
      };
    }),
  };
  const parsed = MemoSchema.safeParse(edited);
  if (!parsed.success) return { ok: false, error: "The edited memo is incomplete." };
  const memo = normaliseMemo(parsed.data);

  const ex = await db.exemplar.create({
    data: {
      title: str(fd, "title") ?? analysis.deal.companyName,
      sourceAnalysisId,
      sector: analysis.deal.sector,
      modality: analysis.deal.modality,
      indication: analysis.deal.indication,
      tags: analysis.deal.tags,
      recommendation: memo.recommendation,
      overallScore: memo.overallScore,
      memo: memo as unknown as Prisma.InputJsonValue,
      partnerCommentary: commentary,
      createdById: user.id,
    },
  });
  // A corrected memo is also a calibration signal.
  if (memo.recommendation !== base.recommendation || Math.abs(memo.overallScore - base.overallScore) >= 10) {
    const fb = await db.analysisFeedback.create({
      data: {
        analysisId: sourceAnalysisId,
        userId: user.id,
        verdict: memo.recommendation !== base.recommendation ? "WRONG_DECISION" : memo.overallScore > base.overallScore ? "TOO_PESSIMISTIC" : "TOO_OPTIMISTIC",
        correctedRecommendation: memo.recommendation !== base.recommendation ? memo.recommendation : null,
        comment: commentary,
      },
    });
    after(async () => {
      await withMeter({ purpose: "feedback lessons", analysisId: sourceAnalysisId, userId: user.id }, () => interpretFeedback(fb.id));
    });
  }
  await audit("training.exemplar_saved", { userId: user.id, entity: "Exemplar", entityId: ex.id });
  redirect("/training/exemplars");
}

export async function toggleExemplarAction(id: string, active: boolean) {
  const user = await requireRole("PARTNER");
  const ex = await db.exemplar.update({ where: { id }, data: { active } });
  await audit("training.exemplar_toggled", { userId: user.id, entity: "Exemplar", entityId: id, meta: { active, name: ex.title } });
  revalidatePath("/training/exemplars");
}

// ─── Calibration → principles ───────────────────────────────────────────────

export async function generateSuggestionsAction(): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const blocked = await creditBlock(user.id);
  if (blocked) return { ok: false, error: blocked };
  try {
    const n = await withMeter({ purpose: "principle suggestions", userId: user.id }, () => generatePrincipleSuggestions());
    await audit("training.suggestions_generated", { userId: user.id, meta: { n } });
    revalidatePath("/training/calibration");
    return { ok: true, message: n ? `${n} suggested principle${n === 1 ? "" : "s"} ready for review.` : "No clear pattern in the feedback yet." };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function resolveSuggestionAction(id: string, accept: boolean) {
  const user = await requireRole("PARTNER");
  const s = await db.principleSuggestion.update({ where: { id }, data: { status: accept ? "ACCEPTED" : "DISMISSED" } });
  if (accept) await db.investmentPrinciple.create({ data: { title: s.title, body: s.body } });
  await audit(accept ? "training.suggestion_accepted" : "training.suggestion_dismissed", { userId: user.id, entity: "PrincipleSuggestion", entityId: id, meta: { name: s.title } });
  revalidatePath("/training/calibration");
  revalidatePath("/knowledge");
}

// ─── Backtests ──────────────────────────────────────────────────────────────

export async function startBacktestAction(_: TrainState, fd: FormData): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const blocked = await creditBlock(user.id);
  if (blocked) return { ok: false, error: blocked };
  const limit = Math.min(200, Math.max(1, Number(str(fd, "limit") ?? 25)));
  const repeats = Math.min(3, Math.max(1, Number(str(fd, "repeats") ?? 1) || 1));
  const useBatch = fd.get("batch") === "on";
  const gradeMemos = fd.get("grade") !== "off";
  const candidates = await db.historicalDeal.findMany({
    where: { ingestStatus: "READY", deckData: { not: null } },
    select: { id: true, decision: true },
    orderBy: { decisionYear: "desc" },
  });
  if (!candidates.length) return { ok: false, error: "Add historical deals with their original decks to the archive first." };
  // Balanced sample across decision types so agreement isn't flattered by the majority class.
  const byDecision = DECISIONS.map((d) => candidates.filter((c) => c.decision === d));
  const sample: typeof candidates = [];
  for (let i = 0; sample.length < Math.min(limit, candidates.length); i++) {
    for (const group of byDecision) if (group[i] && sample.length < limit) sample.push(group[i]);
  }
  const snapshot = await trainingSnapshot();
  const run = await db.backtestRun.create({
    data: {
      label: str(fd, "label") ?? `Backtest ${new Date().toLocaleDateString("en-CA")}`,
      config: snapshot,
      configKey: snapshot.configKey,
      promptVersion: snapshot.promptVersion,
      repeats,
      useBatch,
      gradeMemos,
      total: sample.length * repeats,
      createdById: user.id,
      results: {
        create: sample.flatMap((c) => Array.from({ length: repeats }, (_, attempt) => ({ historicalDealId: c.id, expected: expectedFor(c.decision), attempt }))),
      },
    },
  });
  await audit("training.backtest_started", { userId: user.id, entity: "BacktestRun", entityId: run.id });
  after(async () => {
    await withMeter({ purpose: "accuracy tests", userId: user.id }, () => runBacktest(run.id));
  });
  redirect(`/training/backtests/${run.id}`);
}

// ─── Firm parameters ────────────────────────────────────────────────────────

export async function saveFirmSettingsAction(_: TrainState, fd: FormData): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const current = await getFirmSettings();
  const changes: FieldChange[] = [];
  for (const s of FIRM_SETTINGS) {
    const value = str(fd, s.key);
    const was = current.find((c) => c.key === s.key)?.value ?? "";
    if (value && value.slice(0, 2000) !== was) changes.push({ field: s.label, from: was || "(empty)", to: value.slice(0, 2000) });
    if (value) {
      await db.firmSetting.upsert({
        where: { key: s.key },
        create: { key: s.key, value: value.slice(0, 2000), updatedById: user.id },
        update: { value: value.slice(0, 2000), updatedById: user.id },
      });
    } else if (was) {
      // Cleared: back to the unconfirmed default, and recorded.
      await db.firmSetting.delete({ where: { key: s.key } }).catch(() => {});
      changes.push({ field: s.label, from: was, to: "(cleared; default used)" });
    }
  }
  await audit("training.firm_settings_saved", { userId: user.id, meta: { changes } });
  revalidatePath("/training/prompt");
  return { ok: true, message: "Saved. These parameters apply to every analysis from now on." };
}

// ─── Linking past deals to the portfolio, and attaching decks ───────────────

/** Creates the portfolio record for a past deal Genesys invested in (unverified until a partner checks it). */
export async function addPastDealToPortfolioAction(id: string): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const h = await db.historicalDeal.findUnique({ where: { id } });
  if (!h) return { ok: false, error: "Past deal not found." };
  const { coreName } = await import("../deals/portfolio");
  const existing = (await db.portfolioCompany.findMany({ select: { name: true } })).find((c) => coreName(c.name) === coreName(h.companyName));
  if (existing) return { ok: false, error: `${existing.name} is already in the portfolio.` };
  const c = await db.portfolioCompany.create({
    data: {
      name: h.companyName,
      sector: h.sector ?? "Therapeutics",
      modality: h.modality,
      indication: h.indication,
      description: (h.digest ?? h.decisionRationale).slice(0, 600),
      yearInvested: h.decisionYear,
      stageAtEntry: h.stage,
      outcome: h.outcome,
      outcomeNotes: h.outcomeNotes,
      verified: false,
    },
  });
  await audit("portfolio.created", { userId: user.id, entity: "PortfolioCompany", entityId: c.id, meta: { name: c.name, changes: [{ field: "Company", from: "(none)", to: `${c.name} (from past deals)` }] } });
  revalidatePath("/training/archive");
  revalidatePath("/knowledge");
  return { ok: true, message: `${c.name} added to the portfolio. Add its financials in the Knowledge base.` };
}

/** Attaches the original deck to a past deal so it can be used in accuracy tests. */
export async function attachDeckAction(id: string, _: TrainState, fd: FormData): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const blocked = await creditBlock(user.id);
  if (blocked) return { ok: false, error: blocked };
  const file = fd.get("deck");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose the deck file." };
  if (!isDeckCandidate(file)) return { ok: false, error: "Use a PDF, PowerPoint, Word or image file under 500 MB." };
  const deck = await prepareDeck(file);
  const h = await db.historicalDeal.update({ where: { id }, data: deck });
  await audit("training.archive_deck_added", { userId: user.id, entity: "HistoricalDeal", entityId: id, meta: { name: h.companyName, changes: [{ field: "Original deck", from: "(none)", to: file.name }] } });
  scheduleIngest(user.id, [id]);
  revalidatePath("/training/archive");
  revalidatePath("/training/backtests");
  return { ok: true, message: "Deck attached. This deal can now be used in accuracy tests." };
}

// ─── Automated grader check ─────────────────────────────────────────────────

/** Grades the partner-reviewed memos the current grader has not graded yet, to measure agreement. */
export async function gradeForCheckAction(): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  const blocked = await creditBlock(user.id);
  if (blocked) return { ok: false, error: blocked };
  const n = await withMeter({ purpose: "grader check", userId: user.id }, () => gradeUngraded(25));
  await audit("training.grader_checked", { userId: user.id, entity: "MemoGrade", entityId: "-", meta: { graded: n } });
  revalidatePath("/training/backtests");
  return { ok: true, message: n ? `Graded ${n} memo${n === 1 ? "" : "s"}.` : "Every partner-graded memo is already graded." };
}

/** Stops a running accuracy test (a batch in flight is cancelled). Finished screenings are kept. */
export async function stopBacktestAction(runId: string): Promise<TrainState> {
  const user = await requireRole("PARTNER");
  await db.backtestRun.update({ where: { id: runId }, data: { status: "FAILED", error: "Stopped by a partner." } });
  await audit("training.backtest_stopped", { userId: user.id, entity: "BacktestRun", entityId: runId });
  revalidatePath(`/training/backtests/${runId}`);
  return { ok: true };
}

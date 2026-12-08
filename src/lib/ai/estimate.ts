import "server-only";
import { db } from "../db";
import { env } from "../env";
import { costOf } from "./usage";
import { familyOf } from "./extract";
import { CHARS_PER_TOKEN, DOC_TOKEN_BUDGET, MAX_VISUAL_PDF_PAGES, TOKENS_PER_PDF_PAGE } from "./files";

/**
 * Projected cost of an analysis, shown to the person before it runs.
 *
 * Built from what the run will actually do: the size of this deal's documents (read
 * the same way the analysis reads them), which steps can reuse earlier work (company
 * profile, web research, competitor sweep, or a paused run's finished stages), today's
 * model prices, and, once enough analyses have run, the firm's own history: average
 * output per step, the cost of research passes, how often the memo needs correcting,
 * and how far past estimates were from the actual cost.
 */

export type EstimateLine = { label: string; usd: number; note?: string };
export type CostEstimate = {
  usd: number;
  lowUsd: number;
  highUsd: number;
  lines: EstimateLine[];
  reused: string[];
  docTokens: number;
  /** "history" once enough analyses have run to calibrate on; "defaults" before that. */
  basis: "history" | "defaults";
  /** Multiplier from comparing earlier estimates with actual costs (1 when not enough data). */
  calibration: number;
};

const PASSES = ["science", "founders", "ip", "market", "company"] as const;
const PASS_LABEL: Record<(typeof PASSES)[number], string> = { science: "science", founders: "founders", ip: "patents", market: "market", company: "company" };
const DAY = 86_400_000;

// Starting points before the firm has its own history (US$ and tokens, including thinking).
// Starting figures until enough analyses have run; deep research reads more and runs a second round.
const DEEP = process.env.RESEARCH_DEPTH !== "standard";
const DEFAULTS = { researchPassUsd: DEEP ? 1.3 : 0.45, sweepUsd: DEEP ? 2.0 : 0.9, followUpUsd: DEEP ? 0.7 : 0.35, closeCallRate: 0.5, readingOut: 6_000, memoOut: 24_000, checkOut: 8_000, correctionRate: 0.35 };
// Prompt text sent alongside the documents: instructions, firm context, research, precedents.
// "prefix" is the part shared by the memo and the later calls: instructions and firm context.
const OVERHEAD = { reading: 4_000, memo: 55_000, check: 35_000, correction: 65_000, prefix: 25_000 };
const MIN_SAMPLES = 5;
const CORRECTION_SHARE = 0.35;
// The research plan: a short task after the shared prefix, and its questions (with thinking).
const PLAN = { input: 3_000, output: 5_000 };

type DocLike = { mimeType: string; sizeBytes: number; extractedText: string | null; plainText: string | null; pageCount: number | null };

/** Tokens the documents take in one request, following the same budget the analysis uses. */
export function documentTokens(docs: DocLike[]): number {
  let tokens = 0;
  for (const d of docs) {
    const remaining = DOC_TOKEN_BUDGET - tokens;
    if (remaining < 2000) break;
    const text = (s: string) => Math.min(remaining, Math.ceil((s || " ").length / CHARS_PER_TOKEN));
    const family = familyOf(d.mimeType);
    if (d.extractedText != null) {
      // PowerPoint and Word are also shown as pages when they fit (see officepdf.ts).
      if ((family === "pptx" || family === "docx") && (process.env.OFFICE_TO_PDF ?? "true") !== "false") {
        const pages = family === "pptx" ? Math.max(1, (d.extractedText.match(/^--- Slide \d+ ---$/gm) ?? []).length) : Math.max(1, Math.ceil(d.extractedText.length / 3000));
        const visual = pages * TOKENS_PER_PDF_PAGE;
        if (visual + 2000 <= remaining) tokens += visual;
      }
      tokens += text(d.extractedText);
      continue;
    }
    if (family === "pdf") {
      // Pages unknown (older uploads): about one page per 100 KB, at least one.
      const pages = d.pageCount ?? Math.max(1, Math.round(d.sizeBytes / 100_000));
      const visual = pages * TOKENS_PER_PDF_PAGE;
      tokens += pages <= MAX_VISUAL_PDF_PAGES && visual <= remaining ? visual : text(d.plainText ?? "");
    } else if (family === "image") tokens += Math.min(remaining, 2000);
    else tokens += text(d.plainText ?? "");
  }
  return tokens;
}

const price = (tier: "main" | "fast", input: number, output: number) =>
  costOf(tier === "main" ? env.anthropicModel : env.anthropicFastModel, { input_tokens: input, output_tokens: output } as never);
/** A main-model request whose first `cached` tokens are written to (write) or read from (read) the one-hour cache. */
const priceCached = (mode: "write" | "read", cached: number, input: number, output: number) =>
  costOf(env.anthropicModel, {
    input_tokens: input,
    output_tokens: output,
    ...(mode === "read" ? { cache_read_input_tokens: cached } : { cache_creation_input_tokens: cached, cache_creation: { ephemeral_1h_input_tokens: cached, ephemeral_5m_input_tokens: 0 } }),
  } as never);

/** What the firm's recent analyses actually used, where there are enough of them. */
async function history() {
  const since = new Date(Date.now() - 120 * DAY);
  const [out, research, sweep, correction, ratios, followUp] = await Promise.all([
    db.$queryRaw<{ step: string; n: number; avg: number }[]>`
      SELECT "step", COUNT(*)::int AS n, AVG("outputTokens")::float AS avg
      FROM "AiUsage" WHERE "createdAt" >= ${since} AND "step" IN ('reading the materials', 'memo', 'fact-check')
      GROUP BY "step"`,
    db.$queryRaw<{ n: number; avg: number }[]>`
      SELECT COUNT(*)::int AS n, AVG(t.usd)::float AS avg FROM (
        SELECT SUM("usd") AS usd FROM "AiUsage"
        WHERE "createdAt" >= ${since} AND "step" LIKE 'research: %' AND "step" NOT IN ('research: competitors', 'research: follow-up') AND "analysisId" IS NOT NULL
        GROUP BY "analysisId", "step") t`,
    db.$queryRaw<{ n: number; avg: number }[]>`
      SELECT COUNT(*)::int AS n, AVG(t.usd)::float AS avg FROM (
        SELECT SUM("usd") AS usd FROM "AiUsage"
        WHERE "createdAt" >= ${since} AND "step" IN ('research: competitors', 'competitor table') AND "analysisId" IS NOT NULL
        GROUP BY "analysisId") t`,
    db.$queryRaw<{ memos: number; corrected: number }[]>`
      SELECT COUNT(DISTINCT "analysisId") FILTER (WHERE "step" = 'memo')::int AS memos,
             COUNT(DISTINCT "analysisId") FILTER (WHERE "step" = 'memo correction')::int AS corrected
      FROM "AiUsage" WHERE "createdAt" >= ${since} AND "analysisId" IS NOT NULL`,
    db.analysis.findMany({
      where: { status: "COMPLETE", estimateUsd: { gt: 0 }, costUsd: { gt: 0 }, completedAt: { gte: since } },
      select: { estimateUsd: true, costUsd: true },
      orderBy: { completedAt: "desc" },
      take: 30,
    }),
    // Follow-up checks, averaged over the analyses that ran them.
    db.$queryRaw<{ n: number; avg: number }[]>`
      SELECT COUNT(*)::int AS n, AVG(t.usd)::float AS avg FROM (
        SELECT SUM("usd") AS usd FROM "AiUsage"
        WHERE "createdAt" >= ${since} AND "step" IN ('research: follow-up', 'follow-up extraction') AND "analysisId" IS NOT NULL
        GROUP BY "analysisId") t`,
  ]);
  const outFor = (step: string, fallback: number) => {
    const r = out.find((o) => o.step === step);
    return r && r.n >= MIN_SAMPLES ? r.avg : fallback;
  };
  const r = ratios.map((x) => (x.costUsd ?? 0) / (x.estimateUsd ?? 1)).sort((a, b) => a - b);
  const calibration = r.length >= MIN_SAMPLES ? Math.min(2, Math.max(0.5, r[Math.floor(r.length / 2)])) : 1;
  const used = out.some((o) => o.n >= MIN_SAMPLES) || (research[0]?.n ?? 0) >= MIN_SAMPLES || r.length >= MIN_SAMPLES;
  return {
    readingOut: outFor("reading the materials", DEFAULTS.readingOut),
    memoOut: outFor("memo", DEFAULTS.memoOut),
    checkOut: outFor("fact-check", DEFAULTS.checkOut),
    researchPassUsd: (research[0]?.n ?? 0) >= MIN_SAMPLES ? research[0].avg : DEFAULTS.researchPassUsd,
    sweepUsd: (sweep[0]?.n ?? 0) >= MIN_SAMPLES ? sweep[0].avg : DEFAULTS.sweepUsd,
    followUpUsd: (followUp[0]?.n ?? 0) >= MIN_SAMPLES ? followUp[0].avg : DEFAULTS.followUpUsd,
    correctionRate: (correction[0]?.memos ?? 0) >= MIN_SAMPLES ? correction[0].corrected / correction[0].memos : DEFAULTS.correctionRate,
    calibration,
    basis: used ? ("history" as const) : ("defaults" as const),
  };
}

type Checkpoint = { plan?: unknown; research?: Record<string, string>; sweep?: unknown; draft?: unknown; checked?: unknown; followUp?: unknown; secondOpinion?: unknown };

/** Projected cost of running (or, for a paused run, finishing) this analysis. */
export async function estimateAnalysisCost(analysisId: string): Promise<CostEstimate> {
  const a = await db.analysis.findUniqueOrThrow({
    where: { id: analysisId },
    select: {
      trigger: true, refreshResearch: true, checkpoint: true,
      deal: {
        select: {
          dossierDocsKey: true, researchStore: true, freshStartAt: true,
          documents: { select: { id: true, mimeType: true, sizeBytes: true, extractedText: true, plainText: true, pageCount: true, createdAt: true }, orderBy: [{ round: "asc" }, { createdAt: "asc" }] },
        },
      },
    },
  });
  const h = await history();
  const docs = documentTokens(a.deal.documents);
  const done = (a.checkpoint ?? {}) as Checkpoint;
  const lines: EstimateLine[] = [];
  const reused: string[] = [];

  // 1. Company profile and dossier: rebuilt only when the set of files changed.
  const profileKey = a.deal.documents.map((d) => d.id).sort().join(",");
  if (a.deal.dossierDocsKey === profileKey && !a.deal.freshStartAt) reused.push("company profile");
  else lines.push({ label: "Reading the materials", usd: price("fast", docs + OVERHEAD.reading, h.readingOut) });

  // 2. Web research and competitor sweep: reused while under 30 days old (a re-run with "refresh" redoes them).
  // The science and company areas check the materials' claims, so they are redone after new files arrive.
  const store = (a.deal.researchStore ?? {}) as { passes?: Record<string, { at: string }>; sweep?: { at: string } };
  const fresh = (at?: string) => !!at && !a.refreshResearch && Date.now() - new Date(at).getTime() < 30 * DAY && (!a.deal.freshStartAt || new Date(at) > a.deal.freshStartAt);
  let planRuns = false;
  if (env.webResearchEnabled) {
    const newestFile = Math.max(0, ...a.deal.documents.map((d) => d.createdAt.getTime()));
    const covers = (k: string, at?: string) => (k !== "science" && k !== "company") || (!!at && new Date(at).getTime() >= newestFile);
    const todo = PASSES.filter((k) => !done.research?.[k] && !(fresh(store.passes?.[k]?.at) && covers(k, store.passes?.[k]?.at)));
    const kept = PASSES.filter((k) => !todo.includes(k));
    if (kept.length) reused.push(`web research (${kept.map((k) => PASS_LABEL[k]).join(", ")})`);
    if (todo.length) lines.push({ label: `Web research (${todo.length} of 5 areas)`, usd: todo.length * h.researchPassUsd, note: "Includes about US$0.01 per web search" });
    if (done.sweep || fresh(store.sweep?.at)) reused.push("competitor sweep");
    else lines.push({ label: "Competitor sweep", usd: h.sweepUsd });
    planRuns = !done.plan && (todo.length > 0 || !(done.sweep || fresh(store.sweep?.at)));
  }

  // 3. Memo, fact-check, and (sometimes) a corrected memo with a second check. The plan (or the
  // memo) stores the instructions, firm context and documents in the one-hour cache; every later
  // call reads them from it, since all run at the memo's effort.
  const shared = true;
  const prefix = docs + OVERHEAD.prefix;
  const later = (input: number, output: number) => (shared ? priceCached("read", prefix, input, output) : price("main", prefix + input, output));
  // The research plan reads the full materials first; it writes the cache the memo then reads.
  if (planRuns) {
    lines.push({
      label: "Research plan",
      usd: shared ? priceCached("write", prefix, PLAN.input, PLAN.output) : price("main", prefix + PLAN.input, PLAN.output),
      note: "The decisive questions for the research, set from the full materials",
    });
  }
  if (done.draft) reused.push("draft memo");
  else if (planRuns && shared) lines.push({ label: "Writing the memo", usd: later(OVERHEAD.memo - OVERHEAD.prefix, h.memoOut) });
  else lines.push({ label: "Writing the memo", usd: shared ? priceCached("write", prefix, OVERHEAD.memo - OVERHEAD.prefix, h.memoOut) : price("main", docs + OVERHEAD.memo, h.memoOut) });
  // The correction is sent the checked draft (about the size of a memo) along with the documents,
  // and returns only the sections it changes (about a third of a memo).
  const correction = later(OVERHEAD.correction - OVERHEAD.prefix + h.memoOut, h.memoOut * CORRECTION_SHARE) + later(OVERHEAD.check, h.checkOut);
  if (!done.followUp && !done.checked && env.webResearchEnabled) {
    lines.push({ label: "Follow-up checks on the draft's open claims", usd: h.followUpUsd, note: "Up to 10 searches on the claims the draft relies on but could not confirm" });
  }
  if (done.checked) reused.push("fact-check");
  else {
    lines.push({ label: "Fact-check", usd: later(OVERHEAD.check, h.checkOut) });
    lines.push({
      label: "Correction and second check, if needed",
      usd: correction * h.correctionRate,
      note: `Needed for about ${Math.round(h.correctionRate * 100)}% of memos; up to US$${correction.toFixed(2)} when it is`,
    });
  }
  if (!done.secondOpinion) {
    // Its answer is short, but it reasons at the memo's effort first.
    const second = later(OVERHEAD.memo - OVERHEAD.prefix, 9_000);
    lines.push({
      label: "Second assessment, if needed",
      usd: second * DEFAULTS.closeCallRate,
      note: `An independent second view when the call is close or rests on thin or contested evidence (about ${Math.round(DEFAULTS.closeCallRate * 100)}% of deals); up to US$${second.toFixed(2)} when it runs`,
    });
  }
  lines.push({ label: "Website and logo lookup, small fixes", usd: 0.05 });

  const scale = h.calibration;
  for (const l of lines) l.usd = l.usd * scale;
  const usd = lines.reduce((s, l) => s + l.usd, 0);
  const correctionLine = done.checked ? 0 : correction * h.correctionRate * scale;
  const lowUsd = Math.max(0.01, (usd - correctionLine) * 0.8);
  const highUsd = (usd - correctionLine + (done.checked ? 0 : correction * scale)) * 1.25;
  return { usd, lowUsd, highUsd, lines, reused, docTokens: docs, basis: h.basis, calibration: scale };
}

/** "US$3.20 (likely US$2.40 to US$5.10)" */
export function describeEstimate(e: Pick<CostEstimate, "usd" | "lowUsd" | "highUsd">): string {
  return `about US$${e.usd.toFixed(2)} (likely US$${e.lowUsd.toFixed(2)} to US$${e.highUsd.toFixed(2)})`;
}

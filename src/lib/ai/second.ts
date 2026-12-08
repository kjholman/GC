import "server-only";
import { scoreBasis, type Memo, type SecondOpinion } from "./schema";
import type { Issue } from "./verify";

/**
 * A second, independent assessment for borderline deals.
 *
 * A single run's call on a close deal can differ from another run's. For deals near a
 * decision boundary, a second Opus assessment reads the same materials and research
 * without seeing the memo and gives its own call. When the two disagree, the partners
 * see both views and what each turns on, instead of one confident-looking answer.
 *
 * Close scores are not the only sign a call may be wrong. It is also run when a decisive
 * score (Science or Strategic Fit) rests on thin evidence or is stated with more confidence
 * than its evidence allows, when a claim behind a score was contradicted by follow-up
 * research or its quote was not on the cited page, and when serious points remain after
 * the correction or the fact-checker found the recommendation does not follow.
 */

const SCORE_EDGES = [40, 60, 75];
const DIMENSION_EDGES: Record<string, number[]> = { "Science & Technology": [4, 5, 6, 7], "Genesys Strategic Fit": [6, 7] };

/** Why the call is borderline, or null when it is clear-cut. */
export function borderline(memo: Memo): string | null {
  const reasons: string[] = [];
  const edge = SCORE_EDGES.find((e) => Math.abs(memo.overallScore - e) <= 5);
  if (edge != null) reasons.push(`the overall score (${memo.overallScore}) is within 5 points of the ${edge} boundary`);
  for (const s of memo.scorecard ?? []) {
    if (DIMENSION_EDGES[s.dimension]?.includes(s.score)) reasons.push(`${s.dimension} (${s.score}/10) sits at a decision-rule threshold`);
  }
  if (memo.conviction === "LOW") reasons.push("conviction is low");
  if (memo.recommendation === "PENDING_INFO") reasons.push("the call depends on information still to come");
  return reasons.length ? reasons.join("; ") : null;
}

const DECISIVE = new Set(["Science & Technology", "Genesys Strategic Fit"]);

/**
 * Why a second view is needed, or null. `firstIssues` are the points the first fact-check
 * found (including follow-up contradictions and quotes missing from their pages), before
 * any correction; `report` is the final check.
 */
export function secondViewReason(memo: Memo, ctx: { firstIssues?: Issue[]; report?: { status: string; decisionSupported: boolean; issues: Issue[] } } = {}): string | null {
  const reasons: string[] = [];
  const close = borderline(memo);
  if (close) reasons.push(close);
  for (const b of scoreBasis(memo)) {
    if (!DECISIVE.has(b.dimension)) continue;
    if (b.strength === "thin" && b.confidence !== "LOW") reasons.push(`${b.dimension} (${b.score}/10) rests on thin evidence`);
    else if (b.overconfident) reasons.push(`${b.dimension} (${b.score}/10) is stated with more confidence than its evidence supports`);
  }
  const behindScore = new Set((memo.scorecard ?? []).flatMap((s) => (s.evidenceIds ?? []).map((x) => x.replace(/[[\]\s]/g, "").toUpperCase())));
  const onScore = (i: Issue) => {
    const id = /evidence\s+(E\d+)/i.exec(i.location)?.[1]?.toUpperCase();
    return !!id && behindScore.has(id);
  };
  const first = ctx.firstIssues ?? [];
  const contradicted = first.filter((i) => i.problem === "CONTRADICTED" && i.severity === "HIGH").length;
  if (contradicted) reasons.push(`follow-up research contradicted ${contradicted === 1 ? "a claim" : `${contradicted} claims`} the draft relied on`);
  const missing = first.filter((i) => i.problem === "MISQUOTED" && i.severity === "HIGH" && onScore(i)).length;
  if (missing) reasons.push(`${missing === 1 ? "a quote" : `${missing} quotes`} behind a score ${missing === 1 ? "was" : "were"} not on the cited page`);
  if (ctx.report?.status === "FAILED") reasons.push("serious points remain after the correction");
  if (ctx.report && !ctx.report.decisionSupported) reasons.push("the fact-checker found the recommendation does not clearly follow from the verified evidence");
  return reasons.length ? reasons.join("; ") : null;
}

export type SecondOpinionRecord = SecondOpinion & {
  reason: string;
  agrees: boolean;
  scoreGap: number;
  at: string;
};

const RANK = { REJECT: 0, PENDING_INFO: 1, ADVANCE_TO_DILIGENCE: 2 } as const;

/** The second view compared with the memo: it agrees unless the call differs or the score is 12+ points apart. */
export function compareOpinion(memo: Memo, raw: SecondOpinion, reason: string): SecondOpinionRecord {
  // Kept within the scales, like the memo's own scores.
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));
  const second = { ...raw, overallScore: clamp(raw.overallScore, 0, 100), scienceScore: clamp(raw.scienceScore, 1, 10), fitScore: clamp(raw.fitScore, 1, 10) };
  const scoreGap = Math.abs(second.overallScore - memo.overallScore);
  return { ...second, reason, agrees: second.recommendation === memo.recommendation && scoreGap < 12, scoreGap, at: new Date().toISOString() };
}

/** How far apart the two calls are: 0 same, 1 adjacent (e.g. decline vs request information), 2 opposite. */
export const callDistance = (a: Memo["recommendation"], b: Memo["recommendation"]) => Math.abs(RANK[a] - RANK[b]);

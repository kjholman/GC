import "server-only";
import type { Memo, SecondOpinion } from "./schema";

/**
 * A second, independent assessment for borderline deals.
 *
 * A single run's call on a close deal can differ from another run's. For deals near a
 * decision boundary, a second Opus assessment reads the same materials and research
 * without seeing the memo and gives its own call. When the two disagree, the partners
 * see both views and what each turns on, instead of one confident-looking answer.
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

export type SecondOpinionRecord = SecondOpinion & {
  reason: string;
  agrees: boolean;
  scoreGap: number;
  at: string;
};

const RANK = { REJECT: 0, PENDING_INFO: 1, ADVANCE_TO_DILIGENCE: 2 } as const;

/** The second view compared with the memo: it agrees unless the call differs or the score is 12+ points apart. */
export function compareOpinion(memo: Memo, second: SecondOpinion, reason: string): SecondOpinionRecord {
  const scoreGap = Math.abs(second.overallScore - memo.overallScore);
  return { ...second, reason, agrees: second.recommendation === memo.recommendation && scoreGap < 12, scoreGap, at: new Date().toISOString() };
}

/** How far apart the two calls are: 0 same, 1 adjacent (e.g. decline vs request information), 2 opposite. */
export const callDistance = (a: Memo["recommendation"], b: Memo["recommendation"]) => Math.abs(RANK[a] - RANK[b]);

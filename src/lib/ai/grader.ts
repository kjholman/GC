import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { env } from "../env";
import { structuredCall, type StructuredArgs } from "./client";
import { GRADER_PROMPT, GradeSchema, RUBRIC, RUBRIC_IDS, gradeResult, rubricMean, type RubricId, type RubricScores } from "./rubric";
import type { Memo } from "./schema";
import type { VerificationReport } from "./verify";

/**
 * The automated grader: a separate model call that grades a memo on the partners'
 * rubric. It grades every memo in an accuracy test, so a change can be judged on
 * the quality of the reasoning and not only on whether the final call matched.
 *
 * Its grades are only trusted as far as they agree with the partners': partners
 * grade memos on the same rubric in their reviews, the grader grades those same
 * memos, and the Training Studio shows how closely the two agree. Up to three
 * partner-graded memos are given to the grader as worked examples, so it learns
 * the partners' standard.
 */

const EXAMPLES = 3;

/** Changes whenever the grader's instructions, rubric or model change. */
const GRADER_EFFORT = "medium" as const;

export function graderVersion() {
  return `g${createHash("sha256").update([GRADER_PROMPT, JSON.stringify(RUBRIC), env.anthropicModel, GRADER_EFFORT].join("\n")).digest("hex").slice(0, 8)}`;
}

const cut = (t: string | null | undefined, n: number) => {
  const v = (t ?? "").replace(/\s+/g, " ").trim();
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};

/** The memo as the grader sees it: everything except the meme and the full evidence ledger text. */
function memoForGrading(m: Memo) {
  return JSON.stringify({ ...m, meme: undefined, founderEmail: undefined });
}

/** A short digest of a memo, for the worked examples. */
function memoDigest(m: Memo) {
  return [
    `Recommendation: ${m.recommendation} (score ${m.overallScore}/100, conviction ${m.conviction})`,
    `Headline: ${cut(m.worthOurTime?.headline, 300)}`,
    `Key risks: ${(m.keyRisks ?? []).slice(0, 4).map((r) => `${r.severity}: ${cut(r.risk, 140)}`).join("; ")}`,
    `Scorecard: ${(m.scorecard ?? []).map((s) => `${s.dimension} ${s.score}`).join(", ")}`,
    `Information requests: ${(m.informationRequests ?? []).length}; gaps: ${(m.gaps ?? []).length}`,
  ].join("\n");
}

/** Partner-graded memos, as worked examples for the grader (never the memo being graded). */
async function workedExamples(excludeAnalysisId?: string): Promise<string | null> {
  const rows = await db.analysisFeedback.findMany({
    where: { rubric: { not: Prisma.DbNull }, ...(excludeAnalysisId ? { analysisId: { not: excludeAnalysisId } } : {}) },
    orderBy: { createdAt: "desc" },
    take: EXAMPLES,
    include: { analysis: { select: { memo: true, deal: { select: { companyName: true } } } } },
  });
  const usable = rows.filter((r) => r.analysis.memo && rubricMean(r.rubric as RubricScores) != null);
  if (!usable.length) return null;
  return [
    "## How the partners grade (worked examples)",
    "Partners graded these memos on the same rubric. Match their standard.",
    ...usable.map((r) => {
      const g = r.rubric as RubricScores;
      return `### ${r.analysis.deal.companyName}\n${memoDigest(r.analysis.memo as unknown as Memo)}\nPartner's grades: ${RUBRIC_IDS.filter((id) => g[id]).map((id) => `${id} ${g[id]}`).join(", ")}\nPartner's comment: ${cut(r.comment, 500)}`;
    }),
  ].join("\n\n");
}

export type GradeInput = {
  memo: Memo;
  /** What the partners actually decided and why (accuracy tests). */
  reference?: { decision: string; rationale: string; outcome?: string | null } | null;
  verification?: VerificationReport | null;
  excludeAnalysisId?: string;
};

/** The structured call that grades one memo (also used to build batch requests). */
export async function gradeArgs(input: GradeInput): Promise<StructuredArgs<typeof GradeSchema>> {
  const examples = await workedExamples(input.excludeAnalysisId);
  const issues = input.verification?.issues?.filter((i) => i.severity !== "LOW") ?? [];
  const text = [
    GRADER_PROMPT,
    examples ?? "",
    input.reference
      ? `## Reference: what the partners decided\n- Decision: ${input.reference.decision}\n- Their rationale: ${cut(input.reference.rationale, 1500)}${input.reference.outcome ? `\n- What happened next: ${input.reference.outcome}` : ""}`
      : "## Reference\n(None: grade the decision on the memo's own evidence and the firm's decision rules.)",
    input.verification
      ? `## Fact-check report\nStatus: ${input.verification.status}. ${issues.length ? `Unresolved points: ${issues.map((i) => `[${i.severity}] ${cut(i.excerpt, 120)}: ${cut(i.explanation, 160)}`).join("; ")}` : "No serious points."}`
      : "",
    "## Memo to grade\n```json",
    memoForGrading(input.memo),
    "```",
    `Grade all ${RUBRIC_IDS.length} criteria: ${RUBRIC_IDS.join(", ")}.`,
  ].filter(Boolean).join("\n\n");
  return { schema: GradeSchema, step: "memo grading", effort: GRADER_EFFORT, maxTokens: 12000, content: [{ type: "text", text }] };
}

/** Grades one memo; returns the grades by criterion, their mean and the summary. */
export async function gradeMemo(input: GradeInput) {
  const { data } = await structuredCall(await gradeArgs(input));
  return gradeResult(data);
}

/** Grades a live memo once per grader version (for the check against partner grades). */
export async function gradeAnalysis(analysisId: string) {
  const version = graderVersion();
  const existing = await db.memoGrade.findFirst({ where: { analysisId, graderVersion: version } });
  if (existing) return existing;
  const a = await db.analysis.findUnique({ where: { id: analysisId }, select: { memo: true, verification: true } });
  if (!a?.memo) return null;
  const g = await gradeMemo({ memo: a.memo as unknown as Memo, verification: a.verification as unknown as VerificationReport | null, excludeAnalysisId: analysisId });
  return db.memoGrade.create({
    data: { analysisId, graderVersion: version, scores: { ...g.scores, summary: g.summary, reasons: g.reasons } as Prisma.InputJsonValue, overall: g.overall },
  });
}

export type GraderAgreement = {
  /** Memos both a partner and the grader graded. */
  pairs: number;
  graderVersion: string;
  byCriterion: { id: RubricId; label: string; n: number; meanAbsDiff: number; withinOne: number; graderMean: number; partnerMean: number }[];
  overall: { meanAbsDiff: number; withinOne: number; correlation: number | null } | null;
  /** Trusted when at least 10 pairs agree within one point 80% of the time. */
  trusted: boolean;
  /** Partner-graded memos the grader has not graded yet (with the current version). */
  ungraded: string[];
};

function pearson(xs: number[], ys: number[]): number | null {
  if (xs.length < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

/** How closely the automated grader agrees with the partners on the memos both graded. */
export async function graderAgreement(): Promise<GraderAgreement> {
  const version = graderVersion();
  const reviews = await db.analysisFeedback.findMany({
    where: { rubric: { not: Prisma.DbNull } },
    select: { analysisId: true, rubric: true, analysis: { select: { grades: { where: { graderVersion: version }, take: 1, orderBy: { createdAt: "desc" } } } } },
  });
  const pairs = reviews.flatMap((r) => {
    const g = r.analysis.grades[0];
    return g ? [{ partner: r.rubric as RubricScores, grader: g.scores as RubricScores }] : [];
  });
  const ungraded = [...new Set(reviews.filter((r) => !r.analysis.grades.length).map((r) => r.analysisId))];
  const byCriterion = RUBRIC.map((c) => {
    const both = pairs.filter((p) => p.partner[c.id] && p.grader[c.id]).map((p) => [p.partner[c.id]!, p.grader[c.id]!] as const);
    const diffs = both.map(([a, b]) => Math.abs(a - b));
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    return {
      id: c.id, label: c.label, n: both.length,
      meanAbsDiff: mean(diffs), withinOne: both.length ? diffs.filter((d) => d <= 1).length / both.length : 0,
      partnerMean: mean(both.map(([a]) => a)), graderMean: mean(both.map(([, b]) => b)),
    };
  });
  const means = pairs.map((p) => [rubricMean(p.partner), rubricMean(p.grader)] as const).filter((x): x is readonly [number, number] => x[0] != null && x[1] != null);
  const d = means.map(([a, b]) => Math.abs(a - b));
  const overall = means.length
    ? { meanAbsDiff: d.reduce((a, b) => a + b, 0) / d.length, withinOne: d.filter((x) => x <= 1).length / d.length, correlation: pearson(means.map((m) => m[0]), means.map((m) => m[1])) }
    : null;
  const all = byCriterion.reduce((n, c) => n + c.n, 0);
  const within = all ? byCriterion.reduce((n, c) => n + c.withinOne * c.n, 0) / all : 0;
  return { pairs: pairs.length, graderVersion: version, byCriterion, overall, trusted: pairs.length >= 10 && within >= 0.8, ungraded };
}

/** Grades the partner-graded memos the current grader has not graded yet. Returns how many it graded. */
export async function gradeUngraded(limit = 25): Promise<number> {
  const { ungraded } = await graderAgreement();
  let n = 0;
  for (const id of ungraded.slice(0, limit)) {
    if (await gradeAnalysis(id)) n++;
  }
  return n;
}

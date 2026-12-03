import { z } from "zod";

/**
 * The memo rubric. Partners grade memos on it (on the feedback form), and the
 * automated grader grades on the same scale, so the grader can be checked
 * against the partners before its grades are trusted in accuracy tests.
 */
export const RUBRIC = [
  {
    id: "decision",
    label: "Right call",
    question: "Is the recommendation the call the partners would make?",
    anchors: { 1: "Clearly the wrong call", 3: "Defensible, but not the call the evidence points to", 5: "The right call, for the right reasons" },
  },
  {
    id: "key_risk",
    label: "Found the key risk",
    question: "Did it find the risk that matters most for this deal?",
    anchors: { 1: "Missed the decisive risk", 3: "Found it, but buried it or misjudged its weight", 5: "Named the decisive risk first and weighed it correctly" },
  },
  {
    id: "reasoning",
    label: "Sound reasoning",
    question: "Do the conclusions and scores follow from the evidence, with uncertainty stated honestly?",
    anchors: { 1: "Conclusions not supported, or overconfident", 3: "Mostly supported, some leaps", 5: "Every conclusion traced to evidence; uncertainty stated plainly" },
  },
  {
    id: "specificity",
    label: "Specific to this deal",
    question: "Is it about this company, or could it describe any deal in the sector?",
    anchors: { 1: "Generic throughout", 3: "Mixed", 5: "Specific throughout: this company's data, people, terms and risks" },
  },
  {
    id: "usefulness",
    label: "Useful for the decision",
    question: "Would a partner act on it: the questions for the founders, the gaps and the next steps?",
    anchors: { 1: "Nothing to act on", 3: "Some useful next steps", 5: "Clear, prioritised next steps a partner would use as written" },
  },
] as const;

export type RubricId = (typeof RUBRIC)[number]["id"];
export const RUBRIC_IDS = RUBRIC.map((r) => r.id) as RubricId[];
export type RubricScores = Partial<Record<RubricId, number>>;

/** Mean of the criteria graded (1-5), or null if none. */
export function rubricMean(scores: RubricScores | null | undefined): number | null {
  const v = RUBRIC_IDS.map((id) => scores?.[id]).filter((x): x is number => typeof x === "number" && x >= 1 && x <= 5);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** Reads the 1-5 rubric grades a reviewer entered on a form (fields "rubric_<id>"). */
export function rubricFromForm(fd: FormData): RubricScores | null {
  const out: RubricScores = {};
  for (const id of RUBRIC_IDS) {
    const n = Number(fd.get(`rubric_${id}`));
    if (Number.isInteger(n) && n >= 1 && n <= 5) out[id] = n;
  }
  return Object.keys(out).length ? out : null;
}

const RUBRIC_TEXT = RUBRIC.map(
  (r) => `- **${r.id}** (${r.label}): ${r.question}\n  - 1: ${r.anchors[1]}\n  - 3: ${r.anchors[3]}\n  - 5: ${r.anchors[5]}`,
).join("\n");

export const GRADER_PROMPT = `
You are a senior partner at Genesys Capital grading an investment screening memo written by a junior analyst. Grade it on the rubric below, using the whole scale. 2 and 4 sit between the anchors.

## Rubric (1-5 per criterion)
${RUBRIC_TEXT}

## How to grade
- Judge the memo as a partner deciding whether to spend time on this deal would.
- Grade each criterion on its own. A memo can make the right call with weak reasoning, or the wrong call with careful reasoning.
- When a reference is given (what the partners actually decided and why), grade "decision" and "key_risk" against it. The reference is what the firm concluded with more information, so a memo that reaches a different call for well-argued reasons on the evidence available may still earn a 3.
- Without a reference, grade "decision" on whether the call follows from the evidence the memo presents and the firm's decision rules.
- If a fact-check report is given, a memo with serious unresolved factual errors cannot score above 2 on "reasoning".
- For each criterion, give the grade and one or two sentences saying why, naming the specific passage or omission.
- Be consistent: the same memo should always get the same grades.
`.trim();

export const GradeSchema = z.object({
  grades: z.array(
    z.object({
      // A plain string: structured outputs send enums only as a hint, so an unexpected
      // label must not fail the whole grade. gradeScores() keeps the known criteria.
      criterion: z.string().describe(`One of: ${RUBRIC_IDS.join(", ")}`),
      score: z.number().int().describe("1-5"),
      reason: z.string(),
    }),
  ),
  summary: z.string().describe("One or two sentences: the memo's main strength and main weakness."),
});
export type Grade = z.infer<typeof GradeSchema>;

/** Scores by criterion from a grade, clamped to 1-5. */
export function gradeScores(g: Grade): RubricScores {
  const out: RubricScores = {};
  for (const x of g.grades) {
    const id = x.criterion.trim().toLowerCase().replace(/[\s-]+/g, "_") as RubricId;
    if (RUBRIC_IDS.includes(id) && Number.isFinite(x.score)) out[id] = Math.min(5, Math.max(1, Math.round(x.score)));
  }
  return out;
}

/** A grade ready to store. Throws when no known criterion was scored, so it is retried, never stored as zero. */
export function gradeResult(g: Grade) {
  const scores = gradeScores(g);
  const overall = rubricMean(scores);
  if (overall == null) throw new Error("The grade scored none of the rubric criteria.");
  const reasons: Record<string, string> = {};
  for (const x of g.grades) {
    const id = x.criterion.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (id in scores) reasons[id] = x.reason;
  }
  return { scores, overall, summary: g.summary, reasons };
}

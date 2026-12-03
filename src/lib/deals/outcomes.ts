import "server-only";
import { db } from "../db";
import { similarity } from "../training/retrieval";
import { wilson } from "../training/recognition";

/**
 * The firm's final decision on each deal and how the company turned out, compared
 * with GAIA's own call. This closes the loop: GAIA sees how its earlier calls
 * turned out (in the firm context of every analysis), decided deals join the
 * precedents automatically (src/lib/training/retrieval.ts), and the Training
 * Studio shows the track record.
 */

export { FINAL_DECISIONS, FINAL_DECISION_LABEL, OUTCOMES, OUTCOME_LABEL, type FinalDecision } from "./decisionOptions";
import { OUTCOME_LABEL } from "./decisionOptions";

const SUCCESS = new Set(["ACQUIRED", "IPO", "MERGED"]);
/** Score bands matching the memo's thresholds: decline below 40, request information to 59, advance from 60, strong from 75. */
const BANDS: [string, number, number][] = [["Below 40", 0, 39], ["40 to 59", 40, 59], ["60 to 74", 60, 74], ["75 and above", 75, 100]];
const GAIA_LABEL: Record<string, string> = { REJECT: "decline", PENDING_INFO: "request information", ADVANCE_TO_DILIGENCE: "advance" };

export type TrackCase = {
  dealId: string;
  companyName: string;
  sector: string | null;
  modality: string | null;
  indication: string | null;
  tags: string[];
  gaiaCall: string;
  gaiaScore: number | null;
  finalDecision: string;
  reachedDiligence: boolean;
  outcome: string | null;
  outcomeNotes: string | null;
  decisionNote: string | null;
  /** GAIA's call matched what the firm did. */
  agreed: boolean;
  /** How the call looks in hindsight, when the outcome is known. */
  hindsight: "missed_winner" | "backed_failure" | "avoided_failure" | "passed_on_winner" | null;
};

export type TrackRecord = {
  decided: number;
  agreement: number | null;
  /** GAIA advanced, the firm declined at screening. */
  tooOptimistic: number;
  /** GAIA declined, the firm invested or took it to diligence. */
  tooPessimistic: number;
  lean: "optimistic" | "pessimistic" | "balanced" | null;
  hindsight: { missedWinners: number; backedFailures: number; avoidedFailures: number; known: number };
  /** 95% range for agreement, given how few deals have been decided. */
  agreementRange: [number, number] | null;
  /**
   * Whether GAIA's scores mean what they say: for each score band, how often the firm
   * pursued the deal and how the companies turned out. Higher bands should show more
   * pursuits and more successes.
   */
  calibration: { band: string; n: number; pursued: number; invested: number; successes: number; failures: number }[];
  cases: TrackCase[];
};

/** Every decided deal (invested or passed) with GAIA's latest call before the decision. */
export async function trackRecord(): Promise<TrackRecord> {
  const deals = await db.deal.findMany({
    where: { finalDecision: { in: ["INVESTED", "PASSED"] } },
    orderBy: { decidedAt: "desc" },
    select: {
      id: true, companyName: true, sector: true, modality: true, indication: true, tags: true, finalDecision: true, decidedAt: true, decisionNote: true,
      outcome: true, outcomeNotes: true, status: true,
      analyses: { where: { status: "COMPLETE" }, select: { recommendation: true, overallScore: true, completedAt: true }, orderBy: { version: "desc" } },
      activities: { where: { type: "deal.status" }, select: { message: true } },
    },
  });
  const cases: TrackCase[] = deals.flatMap((d) => {
    // GAIA's last call made before the firm decided (or its last call, if the date is unknown).
    const call = d.analyses.find((a) => !d.decidedAt || !a.completedAt || a.completedAt <= d.decidedAt) ?? d.analyses[d.analyses.length - 1];
    if (!call?.recommendation) return [];
    const reachedDiligence = d.finalDecision === "INVESTED" || d.activities.some((a) => /to (diligence|ic review)/i.test(a.message));
    const firmPursued = d.finalDecision === "INVESTED" || reachedDiligence;
    const gaiaPursued = call.recommendation !== "REJECT";
    const outcome = d.outcome && d.outcome !== "UNKNOWN" ? d.outcome : null;
    const hindsight: TrackCase["hindsight"] = !outcome
      ? null
      : SUCCESS.has(outcome)
        ? gaiaPursued ? null : d.finalDecision === "INVESTED" ? "missed_winner" : "passed_on_winner"
        : outcome === "WOUND_DOWN"
          ? gaiaPursued ? (d.finalDecision === "INVESTED" ? "backed_failure" : null) : "avoided_failure"
          : null;
    return [{
      dealId: d.id, companyName: d.companyName, sector: d.sector, modality: d.modality, indication: d.indication, tags: d.tags,
      gaiaCall: call.recommendation, gaiaScore: call.overallScore, finalDecision: d.finalDecision!, reachedDiligence,
      outcome, outcomeNotes: d.outcomeNotes, decisionNote: d.decisionNote, agreed: firmPursued === gaiaPursued, hindsight,
    }];
  });
  const pursued = (c: TrackCase) => c.finalDecision === "INVESTED" || c.reachedDiligence;
  const calibration = BANDS.map(([band, lo, hi]) => {
    const xs = cases.filter((c) => c.gaiaScore != null && c.gaiaScore >= lo && c.gaiaScore <= hi);
    return {
      band,
      n: xs.length,
      pursued: xs.filter(pursued).length,
      invested: xs.filter((c) => c.finalDecision === "INVESTED").length,
      successes: xs.filter((c) => c.outcome && SUCCESS.has(c.outcome)).length,
      failures: xs.filter((c) => c.outcome === "WOUND_DOWN").length,
    };
  });
  const tooOptimistic = cases.filter((c) => !c.agreed && c.gaiaCall !== "REJECT").length;
  const tooPessimistic = cases.filter((c) => !c.agreed && c.gaiaCall === "REJECT").length;
  return {
    decided: cases.length,
    agreement: cases.length ? cases.filter((c) => c.agreed).length / cases.length : null,
    agreementRange: wilson(cases.filter((c) => c.agreed).length, cases.length),
    calibration,
    tooOptimistic,
    tooPessimistic,
    lean: cases.length < 4 ? null : tooOptimistic > tooPessimistic * 1.5 && tooOptimistic >= 2 ? "optimistic" : tooPessimistic > tooOptimistic * 1.5 && tooPessimistic >= 2 ? "pessimistic" : "balanced",
    hindsight: {
      missedWinners: cases.filter((c) => c.hindsight === "missed_winner" || c.hindsight === "passed_on_winner").length,
      backedFailures: cases.filter((c) => c.hindsight === "backed_failure").length,
      avoidedFailures: cases.filter((c) => c.hindsight === "avoided_failure").length,
      known: cases.filter((c) => c.outcome).length,
    },
    cases,
  };
}

/**
 * The firm-context section on GAIA's own record: overall agreement and lean, and the
 * decided deals most like this one where its call differed from the firm's or from
 * what happened. Null until at least one deal has been decided.
 */
export async function trackRecordBlock(focus?: { sector: string | null; modality: string | null; indication: string | null; tags: string[] } | null, excludeDealId?: string): Promise<string | null> {
  const tr = await trackRecord();
  const cases = tr.cases.filter((c) => c.dealId !== excludeDealId);
  if (!cases.length) return null;
  const relevant = cases
    .map((c) => ({ c, s: focus ? similarity(focus, c).score : 0, notable: !c.agreed || !!c.hindsight }))
    .filter((x) => x.notable)
    .sort((a, b) => b.s - a.s)
    .slice(0, 6)
    .map(({ c }) => {
      const firm = c.finalDecision === "INVESTED" ? "the firm invested" : c.reachedDiligence ? "the firm passed after diligence" : "the firm passed at screening";
      const after = c.outcome ? `; the company was later ${OUTCOME_LABEL[c.outcome]?.toLowerCase() ?? c.outcome}${c.outcomeNotes ? ` (${c.outcomeNotes})` : ""}` : "";
      const lesson =
        c.hindsight === "missed_winner" || c.hindsight === "passed_on_winner" ? " You were too harsh on a company that succeeded."
        : c.hindsight === "backed_failure" ? " You backed a company that failed."
        : !c.agreed ? (c.gaiaCall === "REJECT" ? " You were more negative than the partners." : " You were more positive than the partners.")
        : "";
      return `- ${c.companyName} (${[c.sector, c.modality, c.indication].filter(Boolean).join("; ")}): you said ${GAIA_LABEL[c.gaiaCall] ?? c.gaiaCall}${c.gaiaScore != null ? ` (score ${c.gaiaScore})` : ""}; ${firm}${c.decisionNote ? ` ("${c.decisionNote.slice(0, 200)}")` : ""}${after}.${lesson}`;
    });
  const pct = (x: number | null) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);
  return [
    "## Your track record on this platform",
    `Of ${cases.length} deal${cases.length === 1 ? "" : "s"} the firm has decided, your call matched the partners' decision ${pct(tr.agreement)} of the time (more positive than the partners ${tr.tooOptimistic} time${tr.tooOptimistic === 1 ? "" : "s"}, more negative ${tr.tooPessimistic} time${tr.tooPessimistic === 1 ? "" : "s"}).${
      tr.lean === "optimistic" ? " You lean optimistic: hold the science and fit scores to the rubric anchors, and do not advance on promise alone."
      : tr.lean === "pessimistic" ? " You lean pessimistic: check that you are not declining for gaps a simple request to the founders could close."
      : ""
    }${tr.hindsight.known ? ` Where the outcome is known: ${tr.hindsight.missedWinners} later success${tr.hindsight.missedWinners === 1 ? "" : "es"} you would have declined, ${tr.hindsight.backedFailures} failure${tr.hindsight.backedFailures === 1 ? "" : "s"} you backed, ${tr.hindsight.avoidedFailures} failure${tr.hindsight.avoidedFailures === 1 ? "" : "s"} you correctly declined.` : ""}`,
    ...(relevant.length ? ["", "The decided deals most like this one where your call differed from the firm's or from what happened. Learn from them; do not anchor on them.", ...relevant] : []),
  ].join("\n");
}

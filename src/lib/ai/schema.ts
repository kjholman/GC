import { z } from "zod";

/**
 * The investment memo the AI analyst produces. This schema is sent to the
 * model as a structured-output contract (output_config.format), so every
 * field is required; "unknown" is expressed as null or an explicit statement.
 */

export const RECOMMENDATIONS = ["REJECT", "PENDING_INFO", "ADVANCE_TO_DILIGENCE"] as const;
export const SCORE_DIMENSIONS = [
  "Science & Technology",
  "Clinical & Regulatory Path",
  "Intellectual Property",
  "Management Team",
  "Market & Commercial",
  "Financials & Valuation",
  "Capital Plan & Syndicate",
  "Genesys Strategic Fit",
] as const;

export const EVIDENCE_SOURCES = [
  "DECK_OR_MATERIALS",
  "RESEARCH_BRIEF",
  "COMPETITOR_SWEEP",
  "PRECEDENT",
  "FIRM_CONTEXT",
  "BENCHMARK",
  "GENERAL_KNOWLEDGE",
  "ANALYST_INFERENCE",
] as const;
export const EVIDENCE_STATUSES = ["VERIFIED_IN_SOURCE", "COMPANY_CLAIM", "INFERENCE", "NEEDS_VERIFICATION"] as const;

const Severity = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const Priority = z.enum(["CRITICAL", "IMPORTANT", "SUPPLEMENTARY"]);

export const MemoSchema = z.object({
  company: z.object({
    name: z.string(),
    oneLiner: z.string().describe("One sentence a partner could repeat in IC."),
    sector: z.string().describe("One of Therapeutics, Medical Devices, Diagnostics, Platform / Tools, Digital Health. Pick the closest; use Other only if none fits at all."),
    modality: z.string().describe("e.g. Small molecule, Antibody, Radiopharmaceutical, Gene therapy, Class II device"),
    leadIndication: z.string().describe("Empty string if not stated."),
    developmentStage: z.string().describe("e.g. Discovery, Preclinical (IND-enabling), Phase 1, 510(k) cleared"),
    headquarters: z.string().describe("Empty string if not stated."),
    roundSought: z.string().describe("Round type and amount, e.g. 'Series A, US$25M' Empty string if not stated."),
    website: z.string().describe("Empty string if not stated."),
    founderContactName: z.string().describe("Empty string if not stated."),
    founderContactEmail: z.string().describe("Empty string if not stated."),
  }),

  evidence: z
    .array(
      z.object({
        id: z.string().describe("E1, E2, … referenced in the prose as [E1]."),
        claim: z.string(),
        sourceType: z.enum(EVIDENCE_SOURCES),
        sourceRef: z.string().describe("Filename + page/slide, URL from the research brief, company name, or the evidence ids an inference rests on."),
        quote: z.string().describe("Verbatim excerpt (5-40 words) copied exactly from the source, or null. Empty string if not stated."),
        status: z.enum(EVIDENCE_STATUSES),
      }),
    )
    .describe("Ledger of every material claim in this memo, written first: gather the evidence from the sources, then write the analysis citing it as [E#]. Add entries if the analysis needs more."),

  science: z.object({
    mechanismOfAction: z.string(),
    biologicalRationale: z.string().describe("Strength of target validation / human genetics / clinical precedent."),
    dataQuality: z.string().describe("Critical appraisal of the data presented: n, controls, models, reproducibility, statistics."),
    keyExperimentsToDerisk: z.array(z.string()),
    translationalRisk: z.string(),
  }),

  clinicalRegulatory: z.object({
    pathway: z.string().describe("FDA / Health Canada / EMA route, designations available."),
    milestones: z.array(
      z.object({
        milestone: z.string(),
        expectedTiming: z.string(),
        capitalRequired: z.string().describe("Empty string if not stated."),
        valueInflection: z.boolean(),
      }),
    ),
    probabilityOfSuccess: z.string().describe("Benchmark against historical phase-transition rates for the modality and indication."),
  }),

  intellectualProperty: z.object({
    position: z.string().describe("Overall IP assessment for a partner: what is protected, how strongly, for how long."),
    strength: z.enum(["STRONG", "ADEQUATE", "WEAK", "UNCLEAR"]),
    assets: z
      .array(
        z.object({
          identifier: z.string().describe("Patent or application number exactly as it appears in a source, or a description such as 'Provisional application (number not disclosed)'."),
          title: z.string(),
          type: z.enum(["COMPOSITION_OF_MATTER", "METHOD_OF_USE", "DEVICE", "FORMULATION", "PROCESS", "PLATFORM", "OTHER"]),
          status: z.enum(["GRANTED", "PENDING", "PCT", "PROVISIONAL", "LAPSED", "UNKNOWN"]),
          jurisdictions: z.string().describe("Empty string if not stated."),
          ownerOrAssignee: z.string().describe("Empty string if not stated."),
          estimatedExpiry: z.string().describe("Typically 20 years from priority/filing; note PTE/SPC possibilities. Empty string if not stated."),
          source: z.string().describe("Deck page or URL from the research."),
        }),
      )
      .describe("Every patent family or application identified in the materials or research. Empty if none."),
    ownershipAndLicensing: z.string().describe("Chain of title: assignment from inventors/university, exclusive licence terms (field, territory, royalties, milestones, sublicensing), encumbrances."),
    freedomToOperate: z.string().describe("Named third-party patents or families that could block, and how serious they look. 'Not assessed' if no information."),
    exclusivityRunway: z.string().describe("Years of protection from patents plus regulatory exclusivity (e.g. U.S. NCE 5 yrs, orphan 7 yrs, biologics 12 yrs; Canadian data protection 8 yrs)."),
    tradeSecretsAndKnowHow: z.string(),
    concerns: z.array(z.string()),
    diligenceSteps: z.array(z.string()).describe("Specific IP work required: claim review, FTO search, licence review."),
  }),

  market: z.object({
    unmetNeed: z.string(),
    standardOfCare: z.string().describe("Current treatment paradigm or clinical workflow, and where this product would fit."),
    patientPopulation: z
      .array(
        z.object({
          segment: z.string().describe("e.g. 'Diagnosed HFpEF', 'with hsCRP ≥2 mg/L', 'eligible and treated'"),
          geography: z.string(),
          value: z.string().describe("Number with units, e.g. '6.2M patients'"),
          basis: z.string().describe("Source or derivation."),
        }),
      )
      .describe("Funnel from total prevalence/incidence down to the addressable, treated population."),
    pricingAnalogues: z.array(z.object({ product: z.string(), price: z.string(), relevance: z.string() })),
    marketSizing: z.object({
      method: z.string().describe("Bottom-up calculation spelled out: patients × penetration × price × compliance."),
      assumptions: z.array(z.string()),
      tamUsdM: z.number().nullable(),
      samUsdM: z.number().nullable(),
      peakSalesUsdM: z.object({ low: z.number().nullable(), base: z.number().nullable(), high: z.number().nullable() }),
      deckClaimCritique: z.string().describe("How the deck's market claims compare with the bottom-up view."),
    }),
    addressableMarket: z.string().describe("One-paragraph conclusion on market size and quality."),
    reimbursementAndAccess: z.string().describe("Payer path in the U.S. (CMS/commercial, coding for devices/diagnostics) and Canada (Canada's Drug Agency, pCPA, provincial)."),
    adoptionBarriers: z.array(z.string()),
    marketTiming: z.string().describe("Trends, guideline changes, patent cliffs or catalysts that help or hurt timing."),
    competitors: z.array(
      z.object({ name: z.string(), stage: z.string(), differentiation: z.string() }),
    ),
    likelyAcquirers: z.array(z.string()),
    comparableOutcomes: z
      .string()
      .describe("What the competitive sweep shows: how companies doing the same thing fared, what they raised and from whom, and what that implies for this deal's odds, valuation, syndicate and exit."),
  }),

  team: z.object({
    assessment: z.string().describe("Overall view of the founders and management for a partner."),
    members: z.array(
      z.object({
        name: z.string().describe("Exactly as named in the materials or research."),
        role: z.string(),
        background: z.string().describe("Education, training and career path."),
        relevantExperience: z.string().describe("Experience directly relevant to this company's next 3 years (drug/device development, regulatory, fundraising, commercial)."),
        priorVentures: z.string().describe("Prior companies founded or led, and their outcomes. 'None identified' if none."),
        commitment: z.string().describe("Full-time, part-time, still in an academic post, or unknown."),
        verification: z.enum(["VERIFIED", "PARTIALLY_VERIFIED", "UNVERIFIED"]).describe("Whether the research independently confirms this person's background."),
        concerns: z.string().describe("Empty string if not stated."),
      }),
    ),
    founderMarketFit: z.string(),
    boardAndAdvisors: z.string().describe("Board composition, independent directors, scientific/clinical advisors and their value."),
    strengths: z.array(z.string()),
    gaps: z.array(z.string()).describe("Missing roles or capabilities for the next stage."),
    hiringPriorities: z.array(z.string()),
    referenceChecks: z.array(z.string()).describe("Specific references to call and what to ask."),
  }),

  financials: z.object({
    askAndUseOfFunds: z.string(),
    valuationView: z.string().describe("Pre-money reasonableness against comparable rounds and the Genesys range for this funding stage."),
    burnAndRunway: z.string(),
    capitalToNextInflection: z.string(),
    projectionsCritique: z.string(),
    returnScenarios: z.array(
      z.object({
        scenario: z.enum(["BEAR", "BASE", "BULL"]),
        exitRoute: z.string(),
        exitValueUsdM: z.number().nullable(),
        yearsToExit: z.number().nullable(),
        grossMoic: z.number().nullable().describe("Multiple on Genesys' invested capital after expected dilution."),
        probability: z.number().describe("0-1; the three scenarios may sum to less than 1 (the remainder is total loss)."),
        rationale: z.string(),
      }),
    ),
  }),

  portfolioFit: z.object({
    thesisAlignment: z.string(),
    comparableGenesysInvestments: z.array(
      z.object({
        company: z.string(),
        similarity: z.string(),
        lesson: z.string().describe("What that investment's trajectory implies for this one."),
      }),
    ),
    historicalPrecedents: z
      .array(
        z.object({
          company: z.string(),
          genesysDecision: z.string(),
          relevance: z.string().describe("How this past decision and its outcome inform the view on this deal."),
        }),
      )
      .describe("Past Genesys decisions from the precedents section that bear on this deal. Empty if none were provided."),
    portfolioConflicts: z.string().describe("Empty string if not stated."),
    canadianNexus: z.string().describe("Canadian HQ, IP, team or development footprint."),
    syndicateView: z.string().describe("Likely co-investors and Genesys' role (lead / co-lead / follow)."),
  }),

  scorecard: z.array(
    z.object({
      dimension: z.enum(SCORE_DIMENSIONS),
      score: z.number().int().describe("1-10"),
      assessment: z.string(),
      evidence: z.string().describe("What in the materials supports this score, with slide/page refs where possible."),
      confidence: z
        .enum(["HIGH", "MEDIUM", "LOW"])
        .describe("How sure you are of this score. HIGH: independent evidence, the score would not move with more diligence. MEDIUM: some independent evidence, could move one or two points. LOW: rests on the company's own claims or on missing information."),
      evidenceIds: z.array(z.string()).describe("The evidence ledger ids this score rests on, e.g. [\"E3\", \"E7\"]. Empty if none."),
    }),
  ),

  overallScore: z.number().int().describe("0-100 composite attractiveness score, set from the scorecard above (Science and Strategic Fit weigh most), within the decision bands."),

  recommendation: z.enum(RECOMMENDATIONS).describe("Decided only now, from the analysis, scorecard and overall score above, by the decision rules."),

  conviction: z.enum(["LOW", "MEDIUM", "HIGH"]),

  worthOurTime: z.object({
    verdict: z.boolean(),
    headline: z.string().describe("A single decisive sentence."),
    rationale: z.string().describe("2-4 paragraphs: why or why not, written for a Managing Partner."),
  }),

  passReasons: z
    .array(
      z.object({
        reason: z.string().describe("The reason in a few words, e.g. 'No composition-of-matter IP'."),
        explanation: z.string().describe("2-3 sentences with the specific evidence, citing [E#] tags."),
        wouldChangeIf: z.string().describe("What new evidence or terms would change this, or 'Nothing realistic' if it is structural."),
      }),
    )
    .describe("Why Genesys should not pursue this deal, most decisive first. Required for REJECT. For PENDING_INFO, what currently stops an advance. Empty for ADVANCE_TO_DILIGENCE."),

  redFlags: z.array(z.string()).describe("Deal-breakers or integrity concerns. Empty if none."),

  keyRisks: z.array(
    z.object({ risk: z.string(), severity: Severity, mitigation: z.string() }),
  ),

  investmentHighlights: z.array(z.string()),

  executiveSummary: z.string().describe("A tight IC-style summary, 250-400 words."),

  informationRequests: z.array(
    z.object({
      category: z.string(),
      request: z.string(),
      rationale: z.string(),
      priority: Priority,
    }),
  ),

  dueDiligencePlan: z
    .object({
      workstreams: z.array(
        z.object({
          name: z.string(),
          objective: z.string(),
          tasks: z.array(z.string()),
          externalExperts: z.array(z.string()),
          durationWeeks: z.number(),
        }),
      ),
      criticalQuestionsForIC: z.array(z.string()),
      documentRequestList: z.array(z.string()),
      estimatedTotalWeeks: z.number(),
    })
    .nullable()
    .describe("Only populated when recommendation is ADVANCE_TO_DILIGENCE; otherwise null."),

  gaps: z
    .array(
      z.object({
        area: z.string().describe("e.g. Science, Clinical, Regulatory, IP, Team, Market, Competition, Financials, Fit."),
        gap: z.string().describe("What could not be established, stated plainly."),
        whyItIsAGap: z.string().describe("Why it could not be covered: not in the materials, not public, needs expert judgement, needs a document under NDA, sources conflict, and so on."),
        howToClose: z.string().describe("The specific manual step that would close it, e.g. 'Ask the founders for the 14-day tox report' or 'Commission a freedom-to-operate opinion'."),
        whoCanClose: z.enum(["FOUNDERS", "GENESYS_TEAM", "EXTERNAL_EXPERT"]),
        priority: Priority,
      }),
    )
    .describe("Everything material this analysis could not cover and that needs a person to follow up. Empty only if there is truly nothing."),

  founderEmail: z.object({
    subject: z.string(),
    body: z.string().describe("Plain text, ready to paste. Signed with [Your name] placeholder. Empty string (and empty subject) when the recommendation is REJECT."),
  }),

  versionDelta: z.string().describe("For follow-up analyses: what the new information changed and why. Empty string on the first screen."),

  analystCaveats: z.string().describe("What the analysis could not assess and any assumptions made."),

  meme: z
    .object({
      scene: z
        .enum(["mice", "blot", "pvalue", "slide31", "runway", "petri", "retracted", "deck"])
        .describe(
          "Picture: mice (mouse in a cage; for animal-only efficacy), blot (western blot; for cherry-picked or thin data), pvalue (confetti; for borderline statistics or hype), slide31 (a key fact buried in an appendix), runway (cash chart falling to zero; for low runway or a big raise), petri (empty dish; for early or pre-data science), retracted (a stamped page; for weak or unreplicated literature), deck (a pitch-deck slide with a quoted claim; top is the slide text).",
        ),
      top: z.string().describe("Top caption, at most 6 words. For the deck scene, a short quote or paraphrase of an actual claim from this company's materials."),
      bottom: z.string().describe("Bottom caption, at most 7 words: the punchline."),
    })
    .optional()
    .describe(
      "An internal-only meme for the partners' amusement, specific to THIS deal: a dry life-sciences in-joke about something real in this memo (its indication, data package, valuation, runway, a bold slide claim or the biggest risk). Genuinely funny, deadpan, never cheesy, never mean about the founders as people, no names of people. Never mentioned in the founder email.",
    ),
});

export type Memo = z.infer<typeof MemoSchema>;

/** A correction: only the top-level sections that change, each complete. Merged into the draft in code. */
export const MemoPatchSchema = MemoSchema.partial();
export type MemoPatch = z.infer<typeof MemoPatchSchema>;

/** The draft with the corrected sections put in place of the originals. */
export function applyMemoPatch(draft: Memo, patch: MemoPatch): { memo: Memo; changed: string[] } {
  const changed = (Object.keys(patch) as (keyof Memo)[]).filter((k) => patch[k] !== undefined && patch[k] !== null && k in MemoSchema.shape && JSON.stringify(patch[k]) !== JSON.stringify(draft[k]));
  const merged = { ...draft };
  for (const k of changed) (merged as Record<string, unknown>)[k] = patch[k];
  // The patch was validated when it arrived; the draft keeps any fields added by later checks.
  return { memo: normaliseMemo(merged), changed };
}
export type Recommendation = (typeof RECOMMENDATIONS)[number];

/** Clamp and normalise model output that structured outputs can't constrain. */
/**
 * Fields that are optional in meaning. Structured output allows few nullable
 * fields, so the model returns "" for "not stated" and we store null.
 */
const BLANK_TO_NULL = new Set([
  "leadIndication", "headquarters", "roundSought", "website", "founderContactName", "founderContactEmail",
  "capitalRequired", "jurisdictions", "ownerOrAssignee", "estimatedExpiry", "concerns", "portfolioConflicts", "versionDelta", "quote",
]);
function blanksToNull<T>(v: T): T {
  if (Array.isArray(v)) return v.map(blanksToNull) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, BLANK_TO_NULL.has(k) && typeof x === "string" && !x.trim() ? null : blanksToNull(x)]),
    ) as T;
  }
  return v;
}

export function normaliseMemo(raw: Memo): Memo {
  const memo = blanksToNull(raw);
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));
  return {
    ...memo,
    overallScore: clamp(memo.overallScore, 0, 100),
    scorecard: memo.scorecard.map((s) => ({ ...s, score: clamp(s.score, 1, 10) })),
    // Diligence requirements are only issued for deals that pass screening.
    dueDiligencePlan: memo.recommendation === "ADVANCE_TO_DILIGENCE" ? memo.dueDiligencePlan : null,
    passReasons: memo.recommendation === "ADVANCE_TO_DILIGENCE" ? [] : (memo.passReasons ?? []),
  };
}

export type EvidenceStrength = "strong" | "moderate" | "thin";
export type ScoreBasis = {
  dimension: string;
  score: number;
  confidence: "HIGH" | "MEDIUM" | "LOW" | null;
  strength: EvidenceStrength;
  cited: number;
  independent: number;
  /** The stated confidence is higher than the evidence behind it supports. */
  overconfident: boolean;
};

/**
 * How well each score is supported, judged by code from the evidence ledger: how many
 * entries the score cites, and how many are independently verified rather than the
 * company's own claims or inferences. Flags scores stated with more confidence than
 * their evidence supports.
 */
export function scoreBasis(memo: Pick<Memo, "scorecard" | "evidence">): ScoreBasis[] {
  const ledger = new Map((memo.evidence ?? []).map((e) => [e.id.trim().toUpperCase(), e]));
  return (memo.scorecard ?? []).map((s) => {
    const ids = [...new Set(((s as { evidenceIds?: string[] }).evidenceIds ?? []).map((x) => x.replace(/[[\]\s]/g, "").toUpperCase()))];
    // Older memos have no evidenceIds: fall back to [E#] tags in the score's own text.
    const tagged = ids.length ? ids : [...new Set([...`${s.assessment} ${s.evidence}`.matchAll(/\[?(E\d+)\]?/g)].map((m) => m[1].toUpperCase()))];
    const entries = tagged.map((id) => ledger.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
    // Independent: verified in a source other than the company's own materials or the analyst's inference.
    const independent = entries.filter((e) => e.status === "VERIFIED_IN_SOURCE" && e.sourceType !== "ANALYST_INFERENCE" && e.sourceType !== "DECK_OR_MATERIALS").length;
    const strength: EvidenceStrength = independent >= 2 ? "strong" : independent === 1 || entries.length >= 3 ? "moderate" : "thin";
    const confidence = (s as { confidence?: "HIGH" | "MEDIUM" | "LOW" }).confidence ?? null;
    return {
      dimension: s.dimension, score: s.score, confidence, strength, cited: entries.length, independent,
      overconfident: (confidence === "HIGH" && strength !== "strong") || (confidence === "MEDIUM" && strength === "thin" && entries.length === 0),
    };
  });
}

export const FingerprintSchema = z.object({
  companyName: z.string().nullable(),
  website: z.string().nullable().describe("The company's own website as given in the materials, e.g. 'northbridgetx.com'. Null if not stated."),
  sector: z.string(),
  modality: z.string(),
  indication: z.string().nullable(),
  stage: z.string().nullable(),
  tags: z.array(z.string()),
  digest: z.string(),
  researchDossier: z.string().describe("Factual extraction for the research team; see the prompt."),
});
export type Fingerprint = z.infer<typeof FingerprintSchema>;

export const FeedbackLessonSchema = z.object({
  lesson: z.string().describe("One or two plain sentences: what to do differently on future deals. Written as an instruction to yourself, specific enough to act on."),
  appliesTo: z.string().describe("Which future deals this applies to, e.g. 'early-stage medical device deals' or 'all deals'."),
});

export const SuggestionsSchema = z.object({
  suggestions: z.array(z.object({ title: z.string(), body: z.string(), evidence: z.string() })),
});

export const VERIFICATION_PROBLEMS = [
  "UNSUPPORTED",
  "CONTRADICTED",
  "MISQUOTED",
  "NUMBER_MISMATCH",
  "FABRICATED_ENTITY",
  "OVERSTATED_CERTAINTY",
  "ALREADY_PROVIDED",
  "RULE_VIOLATION",
  "INTERNAL_INCONSISTENCY",
] as const;

export const VerificationSchema = z.object({
  claimsChecked: z.number().int(),
  issues: z.array(
    z.object({
      location: z.string().describe("Memo field path, e.g. science.dataQuality or evidence E7."),
      excerpt: z.string().describe("The exact text in the memo that is wrong."),
      problem: z.enum(VERIFICATION_PROBLEMS),
      severity: z.enum(["HIGH", "MEDIUM", "LOW"]),
      explanation: z.string().describe("What the sources actually say, with page or URL."),
      correction: z.string().describe("How the memo should read instead (or 'remove')."),
    }),
  ),
  decisionSupported: z.boolean().describe("Whether the recommendation follows from the verified evidence and the decision rules."),
  assessment: z.string().describe("Two or three sentences on the memo's overall factual reliability."),
});
export type Verification = z.infer<typeof VerificationSchema>;

const FundingRound = z.object({
  round: z.string().describe("e.g. Seed, Series A, Series B, IPO, grant"),
  date: z.string().nullable().describe("YYYY or YYYY-MM"),
  amountUsdM: z.number().nullable(),
  amountText: z.string().nullable().describe("As reported, with currency, e.g. 'C$12M'"),
  leadInvestors: z.array(z.string()),
  otherInvestors: z.array(z.string()),
  sourceUrl: z.string().nullable(),
});

export const CompetitorSweepSchema = z.object({
  competitors: z.array(
    z.object({
      name: z.string(),
      headquarters: z.string().nullable(),
      relationship: z.enum(["DIRECT", "ADJACENT", "PRECEDENT"]).describe("DIRECT: same target/mechanism or same product for the same use. ADJACENT: same indication or problem by a different approach. PRECEDENT: an earlier company that attempted the same thing."),
      approach: z.string().describe("What they do, and how it compares with the company under review."),
      stage: z.string().nullable().describe("Current or final development stage."),
      status: z.enum(["ACTIVE", "ACQUIRED", "IPO", "PARTNERED", "FAILED", "SHUT_DOWN", "PIVOTED", "UNKNOWN"]),
      outcome: z.string().describe("What happened: exits with value and acquirer, trial results, failures and why. 'Unknown' if not found."),
      totalFundingUsdM: z.number().nullable(),
      fundingRounds: z.array(FundingRound),
      investorProfile: z.string().describe("Who backed them: specialist life-science VCs, generalists, corporate/strategic, government, Canadian funds."),
      genesysLikeInvestors: z.boolean().describe("Backed by early-stage, life-science-specialist, company-building investors comparable to Genesys."),
      lessonForThisDeal: z.string(),
      sources: z.array(z.string()).describe("URLs from the research notes supporting this entry."),
    }),
  ),
  activeInvestors: z.array(
    z.object({
      name: z.string(),
      backedCompanies: z.array(z.string()),
      type: z.string().describe("e.g. Life-science VC, generalist VC, corporate venture, government, crossover"),
      canadian: z.boolean(),
      genesysLike: z.boolean(),
      relevance: z.string().describe("Potential co-investor, competitor for the deal, or signal of the field's investability."),
    }),
  ),
  fieldSummary: z.object({
    crowding: z.string().describe("How crowded the space is and where the company sits."),
    capitalRaisedInField: z.string(),
    whatSeparatedWinners: z.string().describe("Patterns that distinguished successful companies from failures."),
    exitPattern: z.string().describe("How value has been realised: acquirers, licensing deals, IPOs, typical stage and values."),
    implicationsForGenesys: z.string(),
  }),
  gaps: z.string().describe("What could not be found or verified."),
});
export type CompetitorSweep = z.infer<typeof CompetitorSweepSchema>;

export const RESEARCH_AREAS = ["science", "founders", "ip", "market", "company", "competitors"] as const;

/** The questions research must settle, set by the main model after reading the full materials. */
export const ResearchPlanSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().describe("One specific, checkable question about the company, its science, people, patents, market or competitors."),
        why: z.string().describe("One sentence: how the answer would change the investment call."),
        area: z.enum(RESEARCH_AREAS).describe("science (science, data, clinical and regulatory), founders (team), ip (patents), market (market and epidemiology), company (the company's track record and the materials' claims), competitors."),
        whatWouldSettleIt: z.string().describe("The source or finding that would settle it, e.g. a trial registry record, a granted claim, a published paper."),
      }),
    )
    .describe("6 to 12 questions, most decisive first."),
});
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

/** An independent second assessment of a borderline deal, made without seeing the memo. */
// Reasons first, then scores, then the call: the call follows from them.
export const SecondOpinionSchema = z.object({
  decisiveFactors: z.array(z.string()).describe("The 3 to 5 facts or judgements your call turns on, most important first, each one sentence with its source."),
  scienceScore: z.number().int().describe("Science & Technology, 1-10"),
  fitScore: z.number().int().describe("Genesys Strategic Fit, 1-10"),
  overallScore: z.number().int().describe("0-100, consistent with the decision bands"),
  recommendation: z.enum(["REJECT", "PENDING_INFO", "ADVANCE_TO_DILIGENCE"]),
  conviction: z.enum(["LOW", "MEDIUM", "HIGH"]),
  whatWouldChangeIt: z.string().describe("One or two sentences: what evidence would change your call."),
});
export type SecondOpinion = z.infer<typeof SecondOpinionSchema>;

import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import { extractText as pdfText, getDocumentProxy } from "unpdf";
import type { Document } from "@prisma/client";
import { db } from "../db";
import { env } from "../env";
import { SCORE_DIMENSIONS, VerificationSchema, type Memo, type Verification } from "./schema";
import { structuredCall, type ContentBlock } from "./client";
import { findBannedPhrases } from "./style";

/**
 * Anti-hallucination layer
 * ────────────────────────
 * 1. Deterministic checks in code: every verbatim quote in the evidence ledger
 *    must actually occur in the source text; every URL must come from the
 *    research brief; every Genesys company cited must exist in the firm's
 *    records; the decision, scores and plan must be internally consistent.
 * 2. An independent, adversarial fact-check by a second model pass that sees
 *    the sources and the memo, but not the author's reasoning.
 * The pipeline revises the memo when HIGH-severity issues are found, re-checks
 * it, and records the full report. A human must sign off before founder
 * correspondence can be used.
 */

export const VERIFIER_PROMPT = `
You are the independent fact-checker for Genesys Capital's investment committee. You are not writing a memo: the instructions above describe the analyst who writes them and Genesys's rules, and they are the standard you check against (decision rules, scoring rubric, the firm's mandate, screening bar and investment principles). You did not write the memo below; another analyst did. Your job is to catch any statement that is not supported by the sources before it reaches the partners. A missed error could cost the firm money or mislead a founder, so be thorough and sceptical. Be fair as well: do not flag reasonable, clearly labelled analytical judgement.

**Sources available to you:**
- the attached documents
- the web research (the research brief and the competitive sweep notes)
- the precedent list

The memo's evidence ledger and its prose must agree with these sources.

**Check each of the following:**
1. **Evidence entries.** Check every entry in the evidence ledger:
   - The claim must match its source, and the quote must appear in that source.
   - VERIFIED_IN_SOURCE must really be shown by the source, not merely asserted by the company.
2. **Numbers and named entities in the prose.** Check every number and named entity: data values, n, dollar amounts, dates, market sizes, competitors, funding rounds, investors, trials, deals, people and publications. Flag any not traceable to a source, or labelled with the wrong source type.
3. **Market, IP and team sections.** Check that population figures, prices and market sizes match the sources and that the arithmetic is right. Check that every patent number and status is supported. Check that every person's background, prior ventures and verification status match the founder research.
4. **Information requests.** Flag any request for information the materials already contain (ALREADY_PROVIDED).
5. **The recommendation.** Check that it follows the decision rules given the verified evidence, and that the score is consistent with the scorecard.
6. **Genesys's own rules.** Where firm settings, investment principles or the firm's documents are given above, check the memo applies them: a deal outside the mandate, below the screening bar or against a principle must say so, and the call must reflect it. Flag any breach as RULE_VIOLATION, naming the rule.
6. **Overstated certainty.** Flag company claims or inferences presented as established fact.
7. **The founder email.** It must not contain internal scores, mention AI, or contain claims absent from the memo.

**Severity:**
- **HIGH:** fabricated or contradicted facts, misquotes, wrong numbers, or a decision the evidence does not support.
- **MEDIUM:** unsupported but plausible claims, or overstated certainty.
- **LOW:** minor labelling problems.

Report only real problems. For each, quote the exact memo text, explain what the sources actually say (with page or URL), and give the correction. If the memo is clean, return an empty issues list.
`.trim();

export type Issue = Verification["issues"][number] & { origin: "automated" | "fact-checker" };
export type VerificationReport = {
  status: "PASSED" | "WARNINGS" | "FAILED";
  claimsChecked: number;
  evidenceCount: number;
  quotesVerified: number;
  /** Web quotes checked on the pages themselves (absent on older reports). */
  pages?: { checked: number; found: number; notFound: number; unreachable: number };
  decisionSupported: boolean;
  assessment: string;
  issues: Issue[];
  revisions: number;
  checkedAt: string;
};

// ─── Source text ────────────────────────────────────────────────────────────

/** Returns the plain text of each document, extracting (and caching) PDF text. */
export async function sourceTexts(docs: Document[]): Promise<{ name: string; text: string }[]> {
  const out: { name: string; text: string }[] = [];
  for (const d of docs) {
    if (d.extractedText != null) {
      out.push({ name: d.filename, text: d.extractedText });
      continue;
    }
    if (d.plainText != null) {
      out.push({ name: d.filename, text: d.plainText });
      continue;
    }
    if (d.mimeType === "application/pdf") {
      try {
        const pdf = await getDocumentProxy(new Uint8Array(d.data));
        const { text } = await pdfText(pdf, { mergePages: false });
        const joined = (text as string[]).map((t, i) => `[page ${i + 1}]\n${t}`).join("\n");
        await db.document.update({ where: { id: d.id }, data: { plainText: joined } });
        out.push({ name: d.filename, text: joined });
      } catch {
        out.push({ name: d.filename, text: "" });
      }
    }
  }
  return out;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‐-―−]/g, "-")
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    // Hyphens and dashes separate words, so "Phase 1 - completed", "Phase 1, completed" and "IL-6" / "IL 6" match.
    .replace(/[^a-z0-9%.$µμ+'"]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** True when the quote occurs in the haystack (exactly, or ≥85% of its 6-word shingles). */
export function quoteFound(quote: string, haystack: string): boolean {
  const q = norm(quote);
  const h = norm(haystack);
  if (!q || !h) return false;
  if (h.includes(q)) return true;
  const words = q.split(" ");
  if (words.length < 6) return false;
  const shingles: string[] = [];
  for (let i = 0; i + 6 <= words.length; i++) shingles.push(words.slice(i, i + 6).join(" "));
  const hits = shingles.filter((s) => h.includes(s)).length;
  return hits / shingles.length >= 0.85;
}

// ─── Deterministic checks ───────────────────────────────────────────────────

export function automatedChecks(
  memo: Memo,
  ctx: {
    sources: { name: string; text: string }[];
    research: string | null;
    portfolioNames: string[];
    precedentNames: string[];
    /** The other sources the memo may quote: the firm context and analyst instructions, the precedents, the competitor table, the team's note. */
    firm?: string | null;
    precedents?: string | null;
    competitors?: string | null;
    teamNote?: string | null;
  },
): { issues: Issue[]; quotesVerified: number; sanitized: Memo } {
  const issues: Issue[] = [];
  const add = (i: Omit<Issue, "origin">) => issues.push({ ...i, origin: "automated" });
  const allSource = ctx.sources.map((s) => s.text).join("\n");
  let quotesVerified = 0;
  const ids = new Set(memo.evidence.map((e) => e.id.trim().toUpperCase()));
  // Each kind of evidence is checked against the source it claims to quote.
  const haystack: Partial<Record<(typeof memo.evidence)[number]["sourceType"], string>> = {
    RESEARCH_BRIEF: ctx.research ?? "",
    COMPETITOR_SWEEP: `${ctx.research ?? ""}\n${ctx.competitors ?? ""}`,
    DECK_OR_MATERIALS: `${allSource}\n${ctx.teamNote ?? ""}`,
    PRECEDENT: `${ctx.precedents ?? ""}\n${ctx.firm ?? ""}`,
    FIRM_CONTEXT: ctx.firm ?? "",
  };
  const everything = [allSource, ctx.research, ctx.firm, ctx.precedents, ctx.competitors, ctx.teamNote].filter(Boolean).join("\n");

  for (const e of memo.evidence) {
    if (e.quote) {
      const web = e.sourceType === "RESEARCH_BRIEF" || e.sourceType === "COMPETITOR_SWEEP";
      const hay = haystack[e.sourceType] ?? everything;
      // Scanned PDFs have no text layer: a quote from one can only be checked by eye.
      const named = ctx.sources.find((s) => s.name && (e.sourceRef ?? "").toLowerCase().includes(s.name.toLowerCase()));
      const verifiable = web
        ? !!ctx.research
        : e.sourceType === "DECK_OR_MATERIALS"
          ? (named ? named.text : allSource).trim().length > 200
          : hay.trim().length > 200;
      if (verifiable) {
        if (quoteFound(e.quote, hay)) quotesVerified++;
        else
          add({
            location: `evidence ${e.id}`,
            excerpt: e.quote,
            problem: "MISQUOTED",
            severity: "HIGH",
            explanation: `This quote does not appear in ${web ? "the web research notes" : e.sourceType === "DECK_OR_MATERIALS" ? "the submitted materials" : "the source it cites"} (${e.sourceRef}).`,
            correction: "Quote the source exactly, or mark the claim NEEDS_VERIFICATION with no quote.",
          });
      }
    } else if (e.status === "VERIFIED_IN_SOURCE" && (e.sourceType === "DECK_OR_MATERIALS" || e.sourceType === "RESEARCH_BRIEF" || e.sourceType === "COMPETITOR_SWEEP")) {
      add({
        location: `evidence ${e.id}`, excerpt: e.claim, problem: "OVERSTATED_CERTAINTY", severity: "MEDIUM",
        explanation: "Marked verified in source but no supporting quote was given.", correction: "Provide an exact quote or downgrade the status.",
      });
    }
    if (e.sourceType === "GENERAL_KNOWLEDGE" && e.status !== "NEEDS_VERIFICATION") {
      add({
        location: `evidence ${e.id}`, excerpt: e.claim, problem: "OVERSTATED_CERTAINTY", severity: "LOW",
        explanation: "Background-knowledge claims must be flagged for verification.", correction: "Set status to NEEDS_VERIFICATION.",
      });
    }
  }

  // URLs must come from the research brief or the materials.
  const memoText = JSON.stringify({ ...memo, evidence: undefined });
  const ledgerText = JSON.stringify(memo.evidence);
  const urls = new Set([...`${memoText} ${ledgerText}`.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)].map((m) => m[0].replace(/[.,;]+$/, "")));
  const allowed = everything;
  for (const u of urls) {
    if (!allowed.includes(u) && !allowed.includes(u.replace(/^https?:\/\//, ""))) {
      add({ location: "memo", excerpt: u, problem: "FABRICATED_ENTITY", severity: "HIGH", explanation: "This URL does not appear in the web research or the materials.", correction: "remove" });
    }
  }

  // Dangling evidence tags.
  const tags = new Set([...memoText.matchAll(/\[(E\d+)\]/g)].map((m) => m[1].toUpperCase()));
  const dangling = [...tags].filter((t) => !ids.has(t));
  if (dangling.length) {
    add({ location: "memo", excerpt: dangling.map((d) => `[${d}]`).join(" "), problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "Evidence tags reference entries that are not in the ledger.", correction: "Add the ledger entries or remove the tags." });
  }
  // A score resting on evidence that is not in the ledger rests on nothing that can be checked.
  for (const s of memo.scorecard ?? []) {
    const missingIds = (s.evidenceIds ?? []).map((x) => x.replace(/[[\]\s]/g, "").toUpperCase()).filter((x) => x && !ids.has(x));
    if (missingIds.length) {
      add({ location: `scorecard ${s.dimension}`, excerpt: missingIds.join(", "), problem: "INTERNAL_INCONSISTENCY", severity: "HIGH", explanation: `The ${s.dimension} score cites evidence entries that are not in the ledger.`, correction: "Cite the entries the score actually rests on, add the missing entries, or revise the score." });
    }
  }

  // Only real Genesys companies and retrieved precedents may be cited.
  const known = (list: string[], name: string) => list.some((n) => norm(n) === norm(name) || norm(name).includes(norm(n)) || norm(n).includes(norm(name)));
  const sanitized: Memo = structuredClone(memo);
  sanitized.portfolioFit.comparableGenesysInvestments = memo.portfolioFit.comparableGenesysInvestments.filter((c) => {
    if (known(ctx.portfolioNames, c.company)) return true;
    add({ location: "portfolioFit.comparableGenesysInvestments", excerpt: c.company, problem: "FABRICATED_ENTITY", severity: "HIGH", explanation: "Not a Genesys investment in the firm's records. Removed automatically.", correction: "remove" });
    return false;
  });
  sanitized.portfolioFit.historicalPrecedents = memo.portfolioFit.historicalPrecedents.filter((c) => {
    if (known([...ctx.precedentNames, ...ctx.portfolioNames], c.company)) return true;
    add({ location: "portfolioFit.historicalPrecedents", excerpt: c.company, problem: "FABRICATED_ENTITY", severity: "HIGH", explanation: "Not among the precedents provided. Removed automatically.", correction: "remove" });
    return false;
  });

  // People: every founder or executive profiled must be named in the materials or research.
  const corpus = `${allSource}\n${ctx.research ?? ""}\n${ctx.teamNote ?? ""}`;
  const corpusNorm = norm(corpus);
  const canCheckText = corpus.trim().length > 200;
  if (canCheckText) {
    for (const m of memo.team.members ?? []) {
      const parts = norm(m.name).split(" ").filter((w) => w.length > 2 && !["dr", "prof", "phd", "md", "mba"].includes(w));
      const surname = parts[parts.length - 1];
      if (surname && !corpusNorm.includes(surname)) {
        add({
          location: "team.members", excerpt: m.name, problem: "FABRICATED_ENTITY", severity: "HIGH",
          explanation: "This person does not appear in the submitted materials or the web research. Removed automatically.", correction: "remove",
        });
        sanitized.team.members = sanitized.team.members.filter((x) => x.name !== m.name);
      } else if (m.verification === "VERIFIED" && surname && !norm(ctx.research ?? "").includes(surname)) {
        add({
          location: "team.members", excerpt: `${m.name}: VERIFIED`, problem: "OVERSTATED_CERTAINTY", severity: "MEDIUM",
          explanation: "Marked verified, but the founder research does not mention this person.", correction: "Set verification to UNVERIFIED or PARTIALLY_VERIFIED.",
        });
      }
    }
  }

  // Patents: any identifier that looks like a number must appear verbatim (ignoring punctuation) in a source.
  const alnum = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const corpusAlnum = alnum(corpus);
  sanitized.intellectualProperty.assets = (memo.intellectualProperty.assets ?? []).filter((a) => {
    const digits = a.identifier.replace(/\D/g, "");
    if (digits.length < 5 || !canCheckText) return true; // descriptive entry, or no text to check against
    if (corpusAlnum.includes(alnum(a.identifier)) || corpusAlnum.includes(digits)) return true;
    add({
      location: "intellectualProperty.assets", excerpt: a.identifier, problem: "FABRICATED_ENTITY", severity: "HIGH",
      explanation: "This patent number does not appear in the materials or the IP research. Removed automatically.", correction: "remove",
    });
    return false;
  });

  // Market sizing arithmetic.
  const ms = memo.market.marketSizing;
  if (ms) {
    if (ms.tamUsdM != null && ms.samUsdM != null && ms.samUsdM > ms.tamUsdM) {
      add({ location: "market.marketSizing", excerpt: `SAM ${ms.samUsdM} > TAM ${ms.tamUsdM}`, problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "Serviceable market cannot exceed total market.", correction: "Correct the sizing." });
    }
    const { low, base, high } = ms.peakSalesUsdM;
    if ((low != null && base != null && low > base) || (base != null && high != null && base > high)) {
      add({ location: "market.marketSizing.peakSalesUsdM", excerpt: `${low} / ${base} / ${high}`, problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "Peak sales must satisfy low ≤ base ≤ high.", correction: "Correct the range." });
    }
    if (high != null && ms.samUsdM != null && high > ms.samUsdM) {
      add({ location: "market.marketSizing.peakSalesUsdM", excerpt: `high ${high} > SAM ${ms.samUsdM}`, problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "Peak sales cannot exceed the serviceable market.", correction: "Correct the range or the SAM." });
    }
  }

  // Internal consistency with the decision rules.
  const dims = memo.scorecard.map((s) => s.dimension);
  const missing = SCORE_DIMENSIONS.filter((d) => !dims.includes(d));
  if (missing.length || new Set(dims).size !== dims.length) {
    add({ location: "scorecard", excerpt: dims.join(", "), problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: `Scorecard must score each dimension exactly once${missing.length ? `; missing: ${missing.join(", ")}` : ""}.`, correction: "Score all eight dimensions once." });
  }
  const score = (d: string) => memo.scorecard.find((s) => s.dimension === d)?.score ?? 0;
  if (memo.recommendation === "ADVANCE_TO_DILIGENCE" && (score("Science & Technology") < 7 || score("Genesys Strategic Fit") < 7)) {
    add({ location: "recommendation", excerpt: memo.recommendation, problem: "RULE_VIOLATION", severity: "HIGH", explanation: "Advancing requires Science & Technology ≥ 7 and Genesys Strategic Fit ≥ 7.", correction: "Change the recommendation or justify the scores." });
  }
  if (memo.recommendation !== "REJECT" && score("Science & Technology") > 0 && score("Science & Technology") <= 4) {
    add({ location: "recommendation", excerpt: `${memo.recommendation} with Science & Technology ${score("Science & Technology")}`, problem: "RULE_VIOLATION", severity: "HIGH", explanation: "The decision rules require REJECT when Science & Technology scores 4 or less.", correction: "Change the recommendation to REJECT, or revise the Science & Technology score if the evidence supports a higher one." });
  }
  const sci = score("Science & Technology");
  const fit = score("Genesys Strategic Fit");
  if (sci && fit && ((memo.overallScore >= 60 && Math.min(sci, fit) <= 4) || (memo.overallScore < 40 && Math.min(sci, fit) >= 7))) {
    add({ location: "overallScore", excerpt: `${memo.overallScore} with Science ${sci}, Fit ${fit}`, problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "The overall score is far from the Science and Strategic Fit scores, which carry the most weight.", correction: "Revise the overall score, or explain the departure in worthOurTime.rationale." });
  }
  const lowConfidence = memo.scorecard.filter((s) => (s.dimension === "Science & Technology" || s.dimension === "Genesys Strategic Fit") && (s as { confidence?: string }).confidence === "LOW");
  if (memo.conviction === "HIGH" && lowConfidence.length) {
    add({ location: "conviction", excerpt: `HIGH conviction; low confidence in ${lowConfidence.map((s) => s.dimension).join(" and ")}`, problem: "OVERSTATED_CERTAINTY", severity: "MEDIUM", explanation: "Conviction cannot be higher than the confidence in the scores the call rests on.", correction: "Lower the conviction, or raise the score confidence only if the evidence supports it." });
  }
  const band = memo.overallScore < 40 ? ["REJECT"] : memo.overallScore < 60 ? ["REJECT", "PENDING_INFO"] : memo.overallScore < 75 ? ["PENDING_INFO", "ADVANCE_TO_DILIGENCE"] : ["ADVANCE_TO_DILIGENCE"];
  if (!band.includes(memo.recommendation)) {
    add({ location: "overallScore", excerpt: `${memo.overallScore} → ${memo.recommendation}`, problem: "INTERNAL_INCONSISTENCY", severity: "LOW", explanation: "Score and recommendation fall outside the usual bands; the rationale must explain why.", correction: "Confirm the departure is explained." });
  }
  const sc = Object.fromEntries(memo.financials.returnScenarios.map((r) => [r.scenario, r]));
  const prob = memo.financials.returnScenarios.reduce((a, r) => a + (r.probability ?? 0), 0);
  if (prob > 1.05) add({ location: "financials.returnScenarios", excerpt: `probabilities sum to ${prob.toFixed(2)}`, problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "Scenario probabilities exceed 100%.", correction: "Rescale the probabilities." });
  if ((sc.BEAR?.grossMoic ?? 0) > (sc.BASE?.grossMoic ?? Infinity) || (sc.BASE?.grossMoic ?? 0) > (sc.BULL?.grossMoic ?? Infinity)) {
    add({ location: "financials.returnScenarios", excerpt: "MOIC ordering", problem: "INTERNAL_INCONSISTENCY", severity: "MEDIUM", explanation: "Bear ≤ Base ≤ Bull MOIC ordering is violated.", correction: "Correct the scenario returns." });
  }
  const email = `${memo.founderEmail.subject}\n${memo.founderEmail.body}`;
  if (/\b(score|scored|\/100|out of 100)\b/i.test(email) || /\b(AI|artificial intelligence|language model|chatgpt|claude)\b/.test(email)) {
    add({ location: "founderEmail", excerpt: email.match(/.{0,40}\b(score|scored|\/100|out of 100|AI|artificial intelligence|language model|chatgpt|claude)\b.{0,40}/i)?.[0] ?? "", problem: "RULE_VIOLATION", severity: "HIGH", explanation: "Founder correspondence must not reveal internal scores or mention AI.", correction: "Remove." });
  }

  // House style: phrasing that reads as machine-written.
  const emailHits = findBannedPhrases(email);
  if (emailHits.length) {
    add({ location: "founderEmail", excerpt: emailHits.join(", "), problem: "RULE_VIOLATION", severity: "MEDIUM", explanation: "Founder email uses phrasing outside the house writing standard.", correction: "Rewrite in plain business language." });
  }
  const memoHits = findBannedPhrases(JSON.stringify({ ...memo, founderEmail: undefined, evidence: undefined }));
  if (memoHits.length) {
    add({ location: "memo", excerpt: memoHits.join(", "), problem: "RULE_VIOLATION", severity: "LOW", explanation: "Memo uses phrasing outside the house writing standard.", correction: "Rewrite in plain business language." });
  }

  return { issues, quotesVerified, sanitized };
}

// ─── Independent model fact-check ───────────────────────────────────────────


export async function modelFactCheck(args: {
  memo: Memo;
  docs: ContentBlock[];
  research: string | null;
  precedentsText: string | null;
  /** The memo's own instructions (analyst profile and firm context): the standard to check against, and a shared cache prefix. */
  system?: Anthropic.Beta.BetaTextBlockParam[];
  /** What the memo was told about this deal beyond the files: the team's note and instructions, portfolio and earlier-version context, the research plan and file coverage. */
  context?: string | null;
}): Promise<Verification> {
  const { data } = await structuredCall({
    schema: VerificationSchema,
    step: "fact-check",
    // The same effort as the memo: the checker reasons as carefully as the author, and the
    // request reads the memo's cached instructions and documents.
    effort: env.analysisEffort,
    maxTokens: 64000,
    // JSON mode like the memo: a strict output format would start the cache over.
    mode: "json",
    ...(args.system ? { system: args.system } : {}),
    content: [
      ...args.docs,
      {
        type: "text",
        text: [
          VERIFIER_PROMPT,
          args.context ? `\n## What the memo's author was told about this deal (beyond the files)\nThe team's note and instructions are a valid source and override defaults where they say so; check the memo against them too.\n${args.context}` : "",
          args.research ? `\n## Web research (research brief and competitive sweep notes)\n${args.research}` : "\n## Web research\n(none)",
          args.precedentsText ? `\n${args.precedentsText}` : "",
          "\n## Memo to verify\n```json",
          JSON.stringify({ ...args.memo, meme: undefined }),
          "```",
        ].join("\n"),
      },
    ],
  });
  return data;
}

export function summarise(
  automated: { issues: Issue[]; quotesVerified: number },
  model: Verification | null,
  memo: Memo,
  revisions: number,
): VerificationReport {
  const issues: Issue[] = [...automated.issues, ...(model?.issues ?? []).map((i) => ({ ...i, origin: "fact-checker" as const }))];
  const decisionSupported = model?.decisionSupported ?? true;
  // "The call does not follow from the evidence" is the most serious finding: it is listed as an
  // issue, so the correction is told about it and acts on it.
  if (model && !decisionSupported && !issues.some((i) => i.location === "recommendation" && i.problem === "RULE_VIOLATION")) {
    issues.push({
      location: "recommendation", excerpt: `${memo.recommendation} (overall score ${memo.overallScore})`, problem: "RULE_VIOLATION", severity: "HIGH",
      explanation: `The fact-checker found that the recommendation does not follow from the verified evidence and the decision rules: ${model.assessment}`,
      correction: "Re-apply the decision rules to the verified evidence. Change the recommendation, scores and reasons if they do not follow; if they do, make the reasoning that connects them explicit.",
      origin: "fact-checker",
    });
  }
  const high = issues.filter((i) => i.severity === "HIGH").length;
  const medium = issues.filter((i) => i.severity === "MEDIUM").length;
  return {
    status: high > 0 || !decisionSupported || !model ? "FAILED" : medium > 0 ? "WARNINGS" : "PASSED",
    claimsChecked: model?.claimsChecked ?? 0,
    evidenceCount: memo.evidence.length,
    quotesVerified: automated.quotesVerified,
    decisionSupported,
    assessment: model?.assessment ?? "The independent fact-check could not be completed. Treat this memo as unverified.",
    issues,
    revisions,
    checkedAt: new Date().toISOString(),
  };
}

export function correctionsBlock(issues: Issue[], draft?: Memo, opts: { patch?: boolean } = {}): string {
  const how = !draft
    ? "Rewrite the complete memo and fix every issue below."
    : opts.patch
      ? `It is reproduced below. Ignore the instruction above to write a complete memo: return a JSON object with only the top-level sections you change, each one complete (for example the whole \`scorecard\` array or the whole \`evidence\` array). Every section you leave out is kept exactly as it is, so leave out everything that needs no change.
- Fix every issue listed, and also return every section that follows from a fix: if a score changes, return the scorecard, overallScore, and recommendation, conviction, passReasons, worthOurTime and the founder email if they change too.
- If you remove or renumber an evidence entry, return the evidence array and every section that cites the ids involved. Keep the ids of entries you keep.`
      : "It is reproduced below. Return the complete corrected memo: fix every issue listed, change whatever follows from those fixes (scores, confidence, red flags, reasons, the recommendation and the founder email), and keep everything else exactly as it is, including evidence ids. Text that passed the check should not be rewritten.";
  return `## Corrections required by the independent fact-checker
Your previous draft of this memo failed verification. ${how}
- For an unsupported or fabricated claim, remove it, or restate it accurately with a correct source and an exact quote. You may also mark it NEEDS_VERIFICATION and turn it into an information request.
- Do not introduce any new unsourced claims.
- Re-check that the recommendation still follows from the verified evidence and the decision rules.

${issues.map((i, n) => `${n + 1}. [${i.severity} · ${i.problem}] ${i.location}: "${i.excerpt}". ${i.explanation} Correction: ${i.correction}`).join("\n")}${
    draft ? `\n\n## Your previous draft\n\`\`\`json\n${JSON.stringify({ ...draft, meme: undefined })}\n\`\`\`` : ""
  }`;
}

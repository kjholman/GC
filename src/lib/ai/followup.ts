import "server-only";
import { z } from "zod";
import type { Memo } from "./schema";
import type { Issue } from "./verify";
import { SOURCE_GUIDANCE, hostOf } from "./sources";

/**
 * Follow-up research on the draft memo's open claims.
 *
 * The first research round runs before the memo, so it cannot know which facts the
 * decision will hinge on. Once the draft exists, the claims that matter most and are
 * still unconfirmed (company claims and items needing verification that a score or a
 * red flag rests on) get one focused search round. Code then applies the results:
 * a claim confirmed by an independent source is marked verified in the evidence
 * ledger with its URL and quote; a contradicted claim becomes a serious issue, so
 * the memo is corrected before it reaches anyone.
 */

export const FOLLOW_UP_MAX_CLAIMS = 8;

export type OpenClaim = { id: string; claim: string; status: string; why: string };

const DECISIVE = new Set(["Science & Technology", "Genesys Strategic Fit"]);

/** The decision-relevant claims the draft could not confirm, most important first. */
export function claimsToCheck(memo: Memo, max = FOLLOW_UP_MAX_CLAIMS): OpenClaim[] {
  const { evidence = [], scorecard = [] } = memo;
  // Where each evidence id is used: decisive scores weigh most, then any score, then red flags and reasons.
  const prose = JSON.stringify({ ...memo, evidence: undefined });
  return evidence
    .filter((e) => e.status === "COMPANY_CLAIM" || e.status === "NEEDS_VERIFICATION")
    .map((e) => {
      const scores = scorecard.filter((s) => s.evidenceIds?.includes(e.id));
      const mentions = prose.split(`[${e.id}]`).length - 1;
      const weight = scores.reduce((w, s) => w + (DECISIVE.has(s.dimension) ? 4 : 2), 0) + Math.min(mentions, 4);
      const why = scores.length ? `behind the ${scores.map((s) => s.dimension).join(" and ")} score` : mentions ? `cited ${mentions} time${mentions === 1 ? "" : "s"} in the memo` : "";
      return { id: e.id, claim: e.claim, status: e.status, why, weight };
    })
    .filter((c) => c.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, max)
    .map((c) => ({ id: c.id, claim: c.claim, status: c.status, why: c.why }));
}

/** Search budget: about one search per claim plus two, capped. */
export const followUpBudget = (n: number) =>
  process.env.RESEARCH_DEPTH === "standard" ? { search: Math.min(10, n + 2), fetch: Math.min(6, Math.ceil(n * 0.75)) } : { search: Math.min(18, 2 * n + 2), fetch: Math.min(10, n + 2) };

export function followUpPrompt(companyName: string, claims: OpenClaim[]): string {
  return `Company under review: ${companyName}.

A draft investment memo on this company rests on the claims below, which it could not confirm from independent sources. Check each one on the web.

${claims.map((c) => `- ${c.id} (${c.status === "COMPANY_CLAIM" ? "the company's own claim" : "needs verification"}${c.why ? `, ${c.why}` : ""}): ${c.claim}`).join("\n")}

For each claim, write one short paragraph headed with its id, and end it with exactly one of these verdicts:
- CONFIRMED: an independent source shows it. Give the URL and copy a verbatim quote of 5 to 40 words from that page.
- CONTRADICTED: a reliable source shows something different. Give the URL, the quote, and what the source actually says.
- NOT_FOUND: nothing reliable either way after a reasonable search.
- NOT_PUBLIC: the claim is about private information (internal financials, unpublished data) that cannot be checked on the web. Do not search for these.

The company's own website, press releases and articles that only repeat them are not independent: they cannot confirm a claim. Spend your searches on the claims most likely to be checkable. Read the source itself with web_fetch before giving a verdict: a search snippet is not enough to confirm or contradict a claim.

${SOURCE_GUIDANCE}`;
}

export const FOLLOW_UP_EXTRACT_PROMPT = `Turn the follow-up research notes below into one entry per claim id. Copy the verdict, URL and quote exactly as they appear in the notes. Use an empty string for a URL or quote the notes do not give. Do not add anything that is not in the notes.`;

export const FollowUpSchema = z.object({
  checks: z.array(
    z.object({
      evidenceId: z.string().describe("The claim id, e.g. E7"),
      verdict: z.enum(["CONFIRMED", "CONTRADICTED", "NOT_FOUND", "NOT_PUBLIC"]),
      finding: z.string().describe("One sentence: what the source shows."),
      url: z.string().describe("The source URL, or an empty string."),
      quote: z.string().describe("Verbatim quote from the source, or an empty string."),
    }),
  ),
});
export type FollowUpCheck = { evidenceId: string; verdict: "CONFIRMED" | "CONTRADICTED" | "NOT_FOUND" | "NOT_PUBLIC"; finding: string; url: string; quote: string };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Press-release wires: they carry the company's own words, so they cannot confirm its claims. */
const WIRES = ["businesswire.com", "prnewswire.com", "globenewswire.com", "newswire.ca", "accesswire.com", "einpresswire.com", "cision.com", "newsfilecorp.com", "prweb.com"];

/** How far apart (in characters of the notes) a URL and its quote may be and still be read as one source's. */
const PAIRING_WINDOW = 2500;

/** Whether the quote appears in the notes near the URL, so the two belong to the same source. */
function pairedInNotes(notes: string, url: string, quote: string): boolean {
  const q = norm(quote);
  let at = notes.indexOf(url);
  while (at >= 0) {
    const near = norm(notes.slice(Math.max(0, at - PAIRING_WINDOW), at + url.length + PAIRING_WINDOW));
    if (near.includes(q)) return true;
    at = notes.indexOf(url, at + url.length);
  }
  return false;
}

/**
 * Keeps only results the notes actually support: a known claim id, a URL that appears in
 * the notes, a quote that appears in the notes, and, to confirm a claim, a source that is
 * not the company itself. Anything else is downgraded to NOT_FOUND.
 */
export function validateChecks(raw: z.infer<typeof FollowUpSchema>, claims: OpenClaim[], notes: string, companyDomain: string | null): FollowUpCheck[] {
  const ids = new Set(claims.map((c) => c.id));
  const text = norm(notes);
  const seen = new Set<string>();
  const checked = raw.checks.flatMap((c) => {
    const id = c.evidenceId.trim().toUpperCase();
    if (!ids.has(id) || seen.has(id)) return [];
    seen.add(id);
    let verdict: FollowUpCheck["verdict"] = c.verdict;
    const url = c.url.trim().replace(/[.,;)]+$/, "");
    const quote = c.quote.trim();
    if (verdict === "CONFIRMED" || verdict === "CONTRADICTED") {
      // The URL and the quote must appear together in the notes, so a quote from one page is
      // never credited to another.
      const sourced = !!url && quote.split(/\s+/).length >= 4 && text.includes(norm(quote)) && pairedInNotes(notes, url, quote);
      // The company's own site, and wires carrying its press releases, can state its claims but never confirm them.
      const host = hostOf(url) ?? "";
      const within = (d: string) => host === d || host.endsWith(`.${d}`);
      const independent = !!host && !(companyDomain && within(companyDomain.replace(/^www\./, ""))) && !WIRES.some(within);
      if (!sourced || (verdict === "CONFIRMED" && !independent)) verdict = "NOT_FOUND";
    }
    return [{ evidenceId: id, verdict, finding: c.finding.trim(), url, quote }];
  });
  // A claim the notes do not report on counts as not found, so nothing is silently skipped.
  const missing = claims.filter((c) => !seen.has(c.id)).map((c) => ({ evidenceId: c.id, verdict: "NOT_FOUND" as const, finding: "Not reported in the follow-up research.", url: "", quote: "" }));
  return [...checked, ...missing];
}

/**
 * Applies the follow-up to the draft: confirmed claims become verified evidence with
 * their source; contradicted claims are returned as serious issues for the correction.
 */
export function applyFollowUp(memo: Memo, checks: FollowUpCheck[]): { memo: Memo; issues: Issue[]; confirmed: number; contradicted: number } {
  const byId = new Map(checks.map((c) => [c.evidenceId, c]));
  const issues: Issue[] = [];
  const evidence = memo.evidence.map((e) => {
    const c = byId.get(e.id);
    if (c?.verdict === "CONFIRMED") {
      return { ...e, sourceType: "RESEARCH_BRIEF" as const, sourceRef: c.url, quote: c.quote, status: "VERIFIED_IN_SOURCE" as const };
    }
    if (c?.verdict === "CONTRADICTED") {
      issues.push({
        location: `evidence ${e.id}`,
        excerpt: e.claim.slice(0, 300),
        problem: "CONTRADICTED",
        severity: "HIGH",
        explanation: `Follow-up research found a source that says otherwise: ${c.finding} (${c.url}: "${c.quote}")`,
        correction: "Restate the claim as the source shows it, cite that URL, and revise any score, red flag or reason that relied on the original claim.",
        origin: "automated",
      });
    }
    return e;
  });
  return {
    memo: { ...memo, evidence },
    issues,
    confirmed: checks.filter((c) => c.verdict === "CONFIRMED").length,
    contradicted: issues.length,
  };
}

/** The follow-up notes as a research section, so the fact-check and correction can cite them. */
export function followUpSection(notes: string) {
  return `## Follow-up checks on the draft's open claims\n\n${notes}`;
}

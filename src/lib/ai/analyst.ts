import "server-only";
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { Analysis, DealStatus, Document, PortfolioCompany, Prisma } from "@prisma/client";
import { db } from "../db";
import { env } from "../env";
import { FIRM_SETTINGS, getFirmSettings } from "../training/settings";
import { firmPassages, type Passage } from "../knowledge/passages";
import { findPrecedents, refreshEmbeddings, similarity } from "../training/retrieval";
import { StopRequested, noteResume, partialRecorder, resumeBlock, saveNotes, savedNotes, savedPartial, watchStop } from "./partial";
import { coverageNote, prepareFiles, type InputFile, type PreparedFiles } from "./files";
import { FALLBACK_BETA, anthropic, isTransient, structuredCall, type ContentBlock, type StructuredArgs } from "./client";
import { plainPunctuation } from "./style";
import { isCreditError, recordCreditOk, recordCreditProblem } from "./credit";
import { assertCredit, isCreditLimitError } from "../credits/limits";
import { INFERENCE_GEO, RegionError, checkRegion } from "./region";
import { DEFAULT_BLOCKED_DOMAINS, SOURCE_GUIDANCE, hostOf, sourceQuality, type SourceQuality } from "./sources";
import { registryEnabled, registryLookup } from "./registry";
import { configKey, currentConfig, promptVersion } from "./version";
import { meteredUsd, recordUsage, withMeter } from "./usage";
import { findPortfolioMatch } from "../deals/portfolio";
import { trackRecordBlock } from "../deals/outcomes";
import { cleanDomain, inspectLogo, logoFromWebsite, websiteFromText } from "../deals/logo";
import { refreshSlug } from "../deals/slug";
import { sendAnalysisProblem, sendAnalysisReady } from "../mailer";
import { FEEDBACK_AREA_LABEL } from "../feedback/options";
import { automatedChecks, correctionsBlock, modelFactCheck, sourceTexts, summarise, type Issue, type VerificationReport } from "./verify";
import { checkQuotesOnPages, pageChecksEnabled, quoteOnPage } from "./pagecheck";
import { compareOpinion, secondViewReason, type SecondOpinionRecord } from "./second";
import { FOLLOW_UP_EXTRACT_PROMPT, FollowUpSchema, applyFollowUp, claimsToCheck, followUpBudget, followUpPrompt, followUpSection, validateChecks, type FollowUpCheck } from "./followup";
import { CompetitorSweepSchema, ResearchPlanSchema, type ResearchPlan, SecondOpinionSchema, FingerprintSchema, MemoSchema, normaliseMemo, scoreBasis, type CompetitorSweep, type Fingerprint, type Memo, MemoPatchSchema, applyMemoPatch } from "./schema";

import {
  ANALYST_PROFILE,
  COMPETITOR_EXTRACT_PROMPT,
  COMPETITOR_SWEEP_PROMPT,
  FOUNDER_RESEARCH_PROMPT,
  IP_RESEARCH_PROMPT,
  MARKET_RESEARCH_PROMPT,
  COMPANY_RESEARCH_PROMPT,
  competitorBlock,
  FINGERPRINT_PROMPT,
  METHODOLOGY,
  RESEARCH_PROMPT,
  asOfInstruction,
  firmContextBlock,
  precedentsBlock,
  SECOND_OPINION_PROMPT,
  RESEARCH_PLAN_PROMPT,
  RESEARCH_METHOD,
  RESEARCH_GAP_PROMPT,
  type CalibrationExample,
  type Precedents,
} from "./prompts";

export { anthropic, structuredCall, type ContentBlock };

const REC_LABEL: Record<Memo["recommendation"], string> = { REJECT: "Decline", PENDING_INFO: "Request information", ADVANCE_TO_DILIGENCE: "Advance to diligence" };
const stripTags = (s: string) => s.replace(/\s?\[E\d+\]/g, "");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, s.lastIndexOf(" ", n))}…` : s);

/** Emails the person who started an analysis. Never fails the analysis. */
async function notifyStarter(userId: string | null, send: (to: string, firstName: string) => Promise<void>) {
  if (!userId) return;
  try {
    const u = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true, active: true } });
    if (!u?.active) return;
    const raw = u.name?.trim().split(/\s+/)[0] || u.email.split("@")[0].split(/[._-]/)[0];
    await send(u.email, raw.charAt(0).toUpperCase() + raw.slice(1));
  } catch (err) {
    console.error("[analyst] could not send notification email", err);
  }
}

const PASS_LABEL: Record<Pass, string> = { science: "science and regulatory", founders: "founder and management", ip: "patent and IP", market: "market", company: "company track record" };
/** The web research passes every analysis runs (plus the competitor sweep). */
const PASSES = ["science", "founders", "ip", "market", "company"] as const;

/** What each research pass covers, so the parallel passes divide the work instead of repeating it. */
const PASS_SCOPE: Record<Pass | "competitors", string> = {
  science: "science and regulatory: target, mechanism, literature, preclinical and clinical evidence in the field, regulatory pathway and precedents",
  founders: "founders and management: the people, their track records and prior companies",
  ip: "patents and IP: the company's patents, freedom to operate, licences",
  market: "market: epidemiology, standard of care, pricing and reimbursement, market size",
  company: "company track record: the company's identity, history, funding, partnerships, news and how its own story checks out",
  competitors: "competitors: companies with the same target, mechanism or product, their funding, investors and outcomes",
};
function scopeNote(k: Pass | "competitors"): string {
  const others = (Object.keys(PASS_SCOPE) as (Pass | "competitors")[]).filter((x) => x !== k).map((x) => `- ${PASS_SCOPE[x]}`);
  return `## Your scope
You cover ${PASS_SCOPE[k]}. These run in parallel and are covered by other researchers, so do not spend searches on them:
${others.join("\n")}
The registry data, if given, already lists the company's registered trials, FDA records for the field and papers naming the company: build on it rather than searching for the same records again.`;
}

/**
 * The firm's mandate, screening bar and principles, for the research passes. Only what
 * should steer the research goes in: no cheque size, ownership, reserves or return
 * hurdle, and the passes are told never to put the firm or its criteria into a search.
 */
export async function researchConcerns(): Promise<string | null> {
  const [settings, principles] = await Promise.all([
    getFirmSettings(),
    db.investmentPrinciple.findMany({ where: { active: true }, orderBy: { createdAt: "asc" }, select: { title: true, body: true } }),
  ]);
  const wanted = settings.filter((s) => (s.key === "mandate" || s.key === "screeningBar") && s.value?.trim());
  if (!wanted.length && !principles.length) return null;
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n).trimEnd()}...` : t);
  return [
    "## What the investing firm cares about",
    "Use this to decide what to look into and how deep to go: find the facts that would satisfy or fail these criteria. It is confidential: never put the firm's name or these criteria into a search query.",
    ...wanted.map((s) => `- ${s.label}: ${clip(s.value, 600)}`),
    ...(principles.length ? ["Investment principles:", ...principles.slice(0, 15).map((p) => `- ${p.title}: ${clip(p.body, 300)}`)] : []),
  ].join("\n");
}

/**
 * Search budget per pass. The company-history pass gets less for a company with almost no
 * public record (no registered trials, no papers naming it, preclinical), where extra
 * searches find nothing; field-level passes keep their full budget whatever the company.
 */
export function passBudget(k: Pass | "competitors", footprint: { ownTrials: number; papers: number; early: boolean } | null) {
  const thin = !!footprint && footprint.ownTrials === 0 && footprint.papers === 0 && footprint.early;
  const deep = researchDepth() === "deep";
  if (k === "competitors") return deep ? { search: 20, fetch: 12 } : { search: 15, fetch: 8 };
  if (k === "company" && thin) return deep ? { search: 6, fetch: 3 } : { search: 4, fetch: 2 };
  return deep ? { search: 14, fetch: 10 } : { search: 8, fetch: 5 };
}

/**
 * How deep the web research goes. "deep" (the default): larger search and reading
 * budgets, whole pages read rather than the first part, more thinking, and a second
 * round in each area that goes after the questions the first round left open.
 * "standard": the earlier, cheaper settings. RESEARCH_DEPTH chooses.
 */
export function researchDepth(): "deep" | "standard" {
  return process.env.RESEARCH_DEPTH === "standard" ? "standard" : "deep";
}

/** How much of each fetched page the researcher reads: whole papers and filings when deep. */
const pageTokens = () => (researchDepth() === "deep" ? 30_000 : 8_000);

/** How much public record the company has, read from the registry block. */
export function footprintOf(registry: string | null, stage: string | null | undefined) {
  if (!registry) return null;
  const section = (title: RegExp) => registry.split(/\n### /).find((x) => title.test(x.split("\n")[0])) ?? "";
  const items = (t: string) => t.split("\n").filter((l) => l.startsWith("- ")).length;
  const own = section(/^ClinicalTrials\.gov: trials sponsored by/);
  const papers = section(/^PubMed: papers naming/);
  // A lookup that failed says nothing about the company's record: keep the full budget.
  if (/Could not be checked/.test(own) || /Could not be checked/.test(papers)) return null;
  return {
    ownTrials: items(own),
    papers: items(papers),
    early: /pre-?clinical|discovery|seed|pre-?seed|research|concept/i.test(stage ?? ""),
  };
}

const RECOMMENDATION_TEXT: Record<Memo["recommendation"], string> = {
  REJECT: "recommends declining",
  PENDING_INFO: "needs more information from the founders",
  ADVANCE_TO_DILIGENCE: "recommends advancing to due diligence",
};

export const STATUS_FOR_RECOMMENDATION: Record<Memo["recommendation"], DealStatus> = {
  REJECT: "REJECTED",
  PENDING_INFO: "PENDING_INFO",
  ADVANCE_TO_DILIGENCE: "DILIGENCE",
};

/** Thrown at the next checkpoint once someone presses Stop. */
class AnalysisStopped extends Error {}

/**
 * Errors no step may swallow: out of credit (the firm's account or the person's allowance),
 * a request served outside the US, or a Stop that cut a request off. Anything else in an
 * optional step is logged and the analysis carries on without it.
 */
function mustStop(err: unknown) {
  return isCreditError(err) || isCreditLimitError(err) || err instanceof RegionError || err instanceof StopRequested || err instanceof AnalysisStopped;
}

async function ensureNotStopped(id: string) {
  const a = await db.analysis.findUnique({ where: { id }, select: { status: true } });
  if (!a || a.status === "STOPPED") throw new AnalysisStopped();
}

/** The four stages shown on the progress card, set explicitly so a reworded status line can't mislabel them. */
type Stage = "reading" | "researching" | "writing" | "checking";

async function setProgress(id: string, progress: string, stage: Stage) {
  await ensureNotStopped(id);
  await db.analysis.update({ where: { id }, data: { progress, stage } });
}

export type StepKind = "start" | "info" | "done" | "warn";
export type Step = { at: string; text: string; kind: StepKind };

/**
 * Appends one line to the analysis's live log. Atomic in SQL so the parallel
 * research passes can report as they finish without overwriting each other.
 */
async function logStep(id: string, text: string, kind: StepKind = "info") {
  const entry = JSON.stringify([{ at: new Date().toISOString(), text: plainPunctuation(text), kind }]);
  await db
    .$executeRaw`UPDATE "Analysis" SET "steps" = COALESCE("steps", '[]'::jsonb) || ${entry}::jsonb WHERE "id" = ${id} AND "status" <> 'STOPPED'`
    .catch((err) => console.error("[analyst] could not record step", err));
}

/** "42s", "3m 05s", "1h 02m". */
export function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Records how long one stage took, for the per-version time breakdown. */
async function saveTiming(id: string, stage: string, ms: number) {
  const entry = JSON.stringify([{ stage, ms: Math.round(ms) }]);
  await db.$executeRaw`UPDATE "Analysis" SET "timings" = COALESCE("timings", '[]'::jsonb) || ${entry}::jsonb WHERE "id" = ${id}`.catch(
    (err) => console.error("[analyst] could not record timing", err),
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listNames = (names: string[], max = 4) =>
  names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;

/** A deal still carries a placeholder name when nobody typed one at upload. */
export function hasPlaceholderName(deal: { autoNamed: boolean; companyName: string }) {
  return deal.autoNamed || deal.companyName.startsWith("Untitled");
}

/** Deal documents in priority order: newest round first, pitch deck first within a round. */
function dealFiles(docs: Document[]): InputFile[] {
  return [...docs]
    .sort((a, b) => b.round - a.round || Number(b.kind === "PITCH_DECK") - Number(a.kind === "PITCH_DECK") || b.createdAt.getTime() - a.createdAt.getTime())
    .map((doc) => ({
      ...doc,
      context: `Submitted in round ${doc.round}${doc.round === 1 ? " (original pitch)" : " (follow-up information)"}; category: ${doc.kind.replaceAll("_", " ").toLowerCase()}.`,
    }));
}

/** Classify an opportunity so similar historical deals can be retrieved. */
export async function fingerprint(docs: ContentBlock[]): Promise<Fingerprint> {
  const { data } = await structuredCall({
    schema: FingerprintSchema,
    tier: "fast",
    step: "reading the materials",
    // The dossier is all the research passes see of the materials, so it is read with care.
    effort: "medium",
    maxTokens: 24000,
    content: [...docs, { type: "text", text: FINGERPRINT_PROMPT }],
  });
  return { ...data, tags: data.tags.map((t) => t.toLowerCase().trim()).filter(Boolean).slice(0, 15) };
}

/** The addresses of the pages a research turn opened with web_fetch. */
function pagesRead(blocks: unknown[]): string[] {
  const urls = new Set<string>();
  for (const b of blocks as { type?: string; name?: string; input?: { url?: unknown } }[]) {
    if (b?.type === "server_tool_use" && b.name === "web_fetch" && typeof b.input?.url === "string") urls.add(b.input.url);
  }
  return [...urls];
}

/** Agentic web research with server-side search/fetch; returns sourced notes. */
export async function webResearch(step: string, prompt: string, input: ContentBlock[], limits: { search: number; fetch: number }, opts: { gapRound?: boolean } = {}): Promise<string | null> {
  // Finished before an interruption (but not yet used)? The notes are reused as they are.
  const key = createHash("sha256").update(prompt).update(JSON.stringify(input.map((b) => (b.type === "text" ? b.text : b.type)))).digest("hex").slice(0, 16);
  const finished = await savedNotes(step, key);
  if (finished) {
    await noteResume(step, finished.length);
    return finished;
  }
  // Cut off by a restart last time? Hand back the notes written so far and continue them.
  const prior = await savedPartial(step);
  if (prior) await noteResume(step, prior.length);
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: "user",
      content: [
        ...input,
        { type: "text", text: prompt },
        ...(prior ? [{ type: "text" as const, text: `${resumeBlock(prior, true)}\nSearch only for what the notes above still lack.` }] : []),
      ],
    },
  ];
  const progress = partialRecorder(step, prior ?? "");
  try {
    const first = await researchTurns(step, messages, limits, progress);
    let notes = first?.text ?? null;
    // Second round on what the first left open. It gets the same request and tools (a cache hit), the
    // first round's notes and the list of pages already read, not the pages themselves: those
    // can run to hundreds of thousands of tokens, and any page can be opened again if a detail
    // is missing from the notes. Skipped for small lookups and when resuming (the resume
    // prompt already targets the gaps).
    if (first && notes && !prior && opts.gapRound !== false && researchDepth() === "deep" && limits.search >= 6) {
      const read = pagesRead([...messages.filter((m) => m.role === "assistant").flatMap((m) => (Array.isArray(m.content) ? m.content : [])), ...first.content]);
      const gap: Anthropic.Beta.BetaMessageParam[] = [
        messages[0],
        { role: "assistant", content: notes },
        { role: "user", content: `${RESEARCH_GAP_PROMPT}${read.length ? `\n\nPages you have already read in full (open one again only if your notes lack a detail you need):\n${read.map((u) => `- ${u}`).join("\n")}` : ""}` },
      ];
      progress.add("\n\n");
      const budget = { search: Math.ceil(limits.search / 2), fetch: Math.ceil(limits.fetch / 2) };
      gap[2] = { role: "user", content: `${gap[2].content as string}\n\nFor this round, use at most ${budget.search} searches and ${budget.fetch} page reads.` };
      // The tool definitions stay exactly as in the first round, so the request prefix is read
      // from the cache; the smaller budget is stated above and enforced by counting.
      const more = await researchTurns(step, gap, limits, progress, budget).catch((err) => {
        if (mustStop(err)) throw err;
        console.warn(`[analyst] ${step}: further research failed, keeping the first round: ${describeError(err).slice(0, 160)}`);
        return null;
      });
      if (more?.text) notes = `${notes}\n\n${more.text}`;
    }
    // House style on the text written before the interruption; cited text is left as quoted.
    const result = prior ? `${plainPunctuation(prior)}${notes ?? ""}`.trim() || null : notes;
    // Saved at once, so a stop before the notes are used never pays for the searches again.
    if (result) await saveNotes(step, key, result);
    return result;
  } catch (err) {
    // A dropped connection or server error keeps what was written, for the next run to continue.
    if (isTransient(err)) await progress.keep();
    throw err;
  } finally {
    await progress.clear();
  }
}

/**
 * A research turn's text with the passages the search tool cited, word for word, after the
 * sentence that relies on them: `[url: "cited text"]`. The memo and the fact-check can then
 * quote the source exactly. House style is applied to the model's own words only, never to
 * the cited text, which must still match the page.
 */
export function researchText(content: Anthropic.Beta.BetaContentBlock[]): string {
  const seen = new Set<string>();
  return content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => {
      const cites = (b.citations ?? [])
        .filter((c): c is Anthropic.Beta.BetaCitationsWebSearchResultLocation => c.type === "web_search_result_location" && !!c.url && !!c.cited_text)
        .map((c) => ({ url: c.url, text: c.cited_text.replace(/\s+/g, " ").trim().slice(0, 400) }))
        .filter((c) => {
          const k = `${c.url} ${c.text}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      return plainPunctuation(b.text) + cites.map((c) => ` [${c.url}: "${c.text}"]`).join("");
    })
    .join("");
}

async function researchTurns(
  step: string,
  messages: Anthropic.Beta.BetaMessageParam[],
  limits: { search: number; fetch: number },
  progress: ReturnType<typeof partialRecorder>,
  /** Searches and page reads this round may use, if fewer than the tools allow (counted across turns). */
  budget: { search: number; fetch: number } = limits,
): Promise<{ text: string; content: Anthropic.Beta.BetaContentBlock[] } | null> {
  // Text from every turn is kept: a turn that pauses (the server's tool loop hit its limit)
  // or reaches the output limit has already written findings that the next turn continues.
  const parts: string[] = [];
  const used = { search: 0, fetch: 0 };
  let lastStop: string | null = null;
  let last: Anthropic.Beta.BetaContentBlock[] = [];
  const gathered = () => {
    const text = parts.join("\n\n").trim();
    return text ? { text, content: last } : null;
  };
  for (let turn = 0; turn < 12; turn++) {
    await assertCredit();
    const stream = anthropic().beta.messages.stream({
      // Research is gathering and summarising, so it runs on the cheaper model.
      model: env.anthropicFastModel,
      max_tokens: 32000,
      thinking: { type: "adaptive" },
      output_config: { effort: researchDepth() === "deep" ? "high" : "medium" },
      // US-only processing (see region.ts).
      inference_geo: INFERENCE_GEO,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      // Automatic prompt caching: each search inside the turn re-reads everything before it,
      // so caching the growing conversation bills those re-reads at the cache rate.
      cache_control: { type: "ephemeral" },
      tools: [
        // Low-quality and user-generated sites are never searched (see sources.ts).
        { type: "web_search_20260209", name: "web_search", max_uses: limits.search, blocked_domains: blockedDomains() },
        // Pages are read whole when research is deep (papers, filings, patents); capped otherwise.
        ...(limits.fetch > 0
          ? [{ type: "web_fetch_20260209" as const, name: "web_fetch" as const, max_uses: limits.fetch, max_content_tokens: pageTokens(), blocked_domains: blockedDomains() }]
          : []),
      ],
      messages,
    });
    stream.on("text", (delta) => progress.add(delta));
    // Stop cuts the search off at once; the notes written so far are kept for the next run.
    const watch = watchStop(() => stream.abort());
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await stream.finalMessage();
    } catch (err) {
      // A cut-off request is still billed for its input and what it wrote.
      const cut = stream.currentMessage;
      if (cut?.usage) {
        try {
          recordUsage(cut.model, cut.usage, `${step} (cut off)`);
        } catch {}
      }
      if (watch.stopped()) {
        await progress.keep();
        throw new StopRequested();
      }
      // A continuation that fails keeps what the earlier turns found, rather than losing the area.
      if ((lastStop === "pause_turn" || lastStop === "max_tokens") && parts.length && !mustStop(err)) {
        console.warn(`[analyst] ${step}: continuing the research failed; keeping what was found (${describeError(err).slice(0, 160)})`);
        return gathered();
      }
      throw err;
    } finally {
      watch.end();
    }
    lastStop = response.stop_reason ?? null;
    recordUsage(response.model, response.usage, step);
    checkRegion(response.usage, step);
    void recordCreditOk().catch(() => {});
    last = response.content;
    const text = researchText(response.content).trim();
    if (text) parts.push(text);
    used.search += response.usage.server_tool_use?.web_search_requests ?? 0;
    used.fetch += response.usage.server_tool_use?.web_fetch_requests ?? 0;
    if (response.stop_reason === "refusal") return gathered();
    if (response.stop_reason === "pause_turn" || response.stop_reason === "max_tokens") {
      // Paused by the server's tool loop, or cut off by the output limit: continue the same
      // turn. Each request may use the tools' full allowance, so the budget is counted across
      // turns: once it is spent, a paused turn is not continued and what was found is kept.
      if (response.stop_reason === "pause_turn" && used.search >= budget.search && used.fetch >= budget.fetch && parts.join("").length > 1000) {
        console.warn(`[analyst] ${step}: search and reading budget spent; keeping the notes written so far`);
        return gathered();
      }
      messages.push({ role: "assistant", content: response.content });
      if (response.stop_reason === "max_tokens") {
        console.warn(`[analyst] ${step}: notes reached the output limit; continuing`);
        messages.push({ role: "user", content: "Your notes were cut off at the output limit. Continue from exactly where you stopped, without repeating anything already written." });
      }
      continue;
    }
    return gathered();
  }
  // Out of turns: keep what was found rather than lose the whole area.
  return gathered();
}

/** Sites the web research never uses: WEB_RESEARCH_BLOCKED_DOMAINS (comma-separated) or the default list. */
export function blockedDomains(): string[] {
  const raw = process.env.WEB_RESEARCH_BLOCKED_DOMAINS;
  return raw != null ? raw.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean) : DEFAULT_BLOCKED_DOMAINS;
}

/**
 * Finds the company's official website with a short web search (a few cents),
 * for decks that don't give one. Returns a bare domain or null.
 */
export async function findCompanyWebsite(companyName: string, about: string | null): Promise<string | null> {
  const text = await webResearch(
    "finding the website",
    `What is the official website of the company "${companyName}"${about ? ` (${about.slice(0, 300)})` : ""}? Search once or twice, then reply with only its domain, such as example.com, and nothing else. If you can't find it with confidence, reply with NONE.`,
    [],
    { search: 3, fetch: 0 },
  ).catch(() => null);
  if (!text || /\bNONE\b/.test(text)) return null;
  for (const w of text.split(/\s+/)) {
    const d = cleanDomain(w);
    if (d) return d;
  }
  return null;
}

/**
 * Finds the company's logo, trying in order: the website already known, the website
 * named in the materials (email addresses and links), the official site found by a
 * web search. The logo itself always comes from online (the company's site or a
 * logo service), never from the deck. Records what it tried on the deal so the page
 * can say why nothing was found. Never throws.
 */
export async function findDealLogo(dealId: string, opts: { force?: boolean; analysisId?: string } = {}): Promise<boolean> {
  try {
    const d = await db.deal.findUnique({
      where: { id: dealId },
      select: { website: true, logoMime: true, logoCheckedAt: true, companyName: true, oneLiner: true, autoNamed: true, researchDossier: true },
    });
    if (!d || d.logoMime) return !!d?.logoMime;
    // Automatic retries at most hourly; the "Find logo" button and analyses always try.
    if (!opts.force && d.logoCheckedAt && Date.now() - d.logoCheckedAt.getTime() < 3600 * 1000) return false;
    await db.deal.update({ where: { id: dealId }, data: { logoCheckedAt: new Date() } });
    const notes: string[] = [];
    const log = (t: string) => (opts.analysisId ? logStep(opts.analysisId, t, "info") : Promise.resolve());
    const tried = new Set<string>();
    const tryWebsite = async (site: string, how: string) => {
      const domain = cleanDomain(site);
      if (!domain || tried.has(domain)) return false;
      tried.add(domain);
      // The website is only saved when it actually yields the logo.
      const r = await logoFromWebsite(dealId, domain);
      if (r === true) {
        await log(`Found the company logo on ${domain} (${how})`);
        return true;
      }
      notes.push(`${how}: ${r}`);
      return false;
    };
    const placeholder = d.autoNamed || d.companyName.startsWith("Untitled");
    const name = placeholder ? "" : d.companyName;

    if (d.website && (await tryWebsite(d.website, "website on file"))) return true;

    const docs = await db.document.findMany({ where: { dealId }, select: { extractedText: true, plainText: true }, orderBy: [{ round: "asc" }, { createdAt: "asc" }] });
    const deckText = docs.map((x) => x.plainText ?? x.extractedText ?? "").join("\n");
    const fromDeck = websiteFromText(deckText, name || d.companyName.replace(/^Untitled:\s*/, "").split(/[_\s-]/)[0]);
    if (fromDeck) {
      if (await tryWebsite(fromDeck, "website named in the materials")) return true;
    } else notes.push("no website address found in the materials");

    if (name) {
      const site = await withMeter({ purpose: opts.analysisId ? "analysis" : "logo lookup", analysisId: opts.analysisId }, () =>
        findCompanyWebsite(name, d.researchDossier?.slice(0, 400) ?? d.oneLiner),
      );
      if (site) {
        if (await tryWebsite(site, "website found online")) return true;
      } else notes.push("a web search found no confident match for the official site");
    }

    // Keep a website found in the materials even without a logo: it is useful in its own right.
    if (!d.website && fromDeck) await db.deal.update({ where: { id: dealId }, data: { website: `https://${cleanDomain(fromDeck)}` } });
    await db.deal.update({ where: { id: dealId }, data: { logoNote: notes.join("; ").slice(0, 800) || "nothing to try yet" } });
    return false;
  } catch (err) {
    console.error("[analyst] logo lookup failed", dealId, err);
    return false;
  }
}

/**
 * On opening a deal: logos saved before they were checked are checked once (a blank
 * one is replaced, a white one goes on a dark tile); deals without a logo get an
 * automatic, at-most-hourly lookup.
 */
export async function ensureDealLogo(dealId: string): Promise<void> {
  const d = await db.deal.findUnique({ where: { id: dealId }, select: { logo: true, logoMime: true, logoOnDark: true, logoNote: true } });
  // Logos once lifted from a deck are replaced with the company's logo from online.
  if (d?.logoMime && d.logoNote?.startsWith("Taken from the title slide")) {
    await db.deal.update({ where: { id: dealId }, data: { logo: null, logoMime: null, logoOnDark: null, logoNote: null } });
    await findDealLogo(dealId, { force: true });
    return;
  }
  if (d?.logo && d.logoMime && d.logoOnDark === null) {
    const img = await inspectLogo(Buffer.from(d.logo), d.logoMime);
    if (img.blank) {
      await db.deal.update({ where: { id: dealId }, data: { logo: null, logoMime: null, logoOnDark: null } });
      await findDealLogo(dealId, { force: true });
    } else {
      await db.deal.update({ where: { id: dealId }, data: { logo: new Uint8Array(img.buf), logoMime: img.mime, logoOnDark: img.light, logoCheckedAt: new Date() } });
    }
    return;
  }
  await findDealLogo(dealId);
}

/** Science, regulatory precedent, licensing comps and contradictions. */
function researchBrief(companyName: string, input: ContentBlock[], limits = passBudget("science", null)) {
  return webResearch("research: science", `Company under review: ${companyName}.\n\n${RESEARCH_PROMPT}\n\n${scopeNote("science")}\n\n${RESEARCH_METHOD}\n\n${SOURCE_GUIDANCE}`, input, limits);
}

/** Dedicated diligence passes: founders and management, IP, market. */
function diligenceResearch(step: string, prompt: string, companyName: string, input: ContentBlock[], pass: Pass, limits = passBudget(pass, null)) {
  return webResearch(step, `Company under review: ${companyName}.\n\n${prompt}\n\n${scopeNote(pass)}\n\n${RESEARCH_METHOD}\n\n${SOURCE_GUIDANCE}`, input, limits);
}

/**
 * What the research passes see instead of the full deck: the dossier extracted
 * once from the materials. Sending the deck to five parallel passes was the
 * single largest cost of an analysis.
 */
function researchInput(dossier: string | null | undefined, docs: ContentBlock[]): ContentBlock[] {
  return dossier
    ? [{ type: "text", text: `## Company dossier (extracted from the submitted materials)\n${dossier}` }]
    : docs;
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;
const cleanUrl = (u: string) => u.replace(/[.,;]+$/, "");

/**
 * Stage 2: competitive sweep. A search pass dedicated to companies doing the same
 * thing (funding rounds, investors, outcomes), then a strict extraction into a
 * table. Entries whose sources do not appear in the research notes are dropped.
 */
export async function competitorSweep(companyName: string, docs: ContentBlock[]): Promise<{ notes: string; sweep: CompetitorSweep } | null> {
  const notes = await webResearch("research: competitors", `Company under review: ${companyName}.\n\n${COMPETITOR_SWEEP_PROMPT}\n\n${scopeNote("competitors")}\n\n${RESEARCH_METHOD}\n\n${SOURCE_GUIDANCE}`, docs, passBudget("competitors", null));
  if (!notes) return null;
  const { data } = await structuredCall({
    schema: CompetitorSweepSchema,
    tier: "fast",
    step: "competitor table",
    effort: "low",
    maxTokens: 32000,
    content: [{ type: "text", text: `${COMPETITOR_EXTRACT_PROMPT}\n\n## Research notes\n${notes}` }],
  });
  const noteUrls = new Set([...notes.matchAll(URL_RE)].map((m) => cleanUrl(m[0])));
  const inNotes = (u: string) => noteUrls.has(cleanUrl(u)) || [...noteUrls].some((n) => n.startsWith(cleanUrl(u)) || cleanUrl(u).startsWith(n));
  let dropped = 0;
  const competitors = data.competitors
    .map((c) => ({
      ...c,
      sources: c.sources.filter(inNotes),
      fundingRounds: c.fundingRounds.map((r) => ({ ...r, sourceUrl: r.sourceUrl && inNotes(r.sourceUrl) ? r.sourceUrl : null })),
    }))
    .filter((c) => {
      if (c.sources.length) return true;
      dropped++;
      return false;
    });
  const kept = new Set(competitors.map((c) => c.name));
  return {
    notes,
    sweep: {
      ...data,
      competitors,
      activeInvestors: data.activeInvestors
        .map((i) => ({ ...i, backedCompanies: i.backedCompanies.filter((b) => kept.has(b)) }))
        .filter((i) => i.backedCompanies.length),
      gaps: dropped ? `${data.gaps} ${dropped} compan${dropped === 1 ? "y was" : "ies were"} removed because no supporting source could be confirmed.`.trim() : data.gaps,
    },
  };
}

/** What a deal is about, used to pick the firm knowledge most relevant to it. */
export type FirmFocus = { sector: string | null; modality: string | null; indication: string | null; tags: string[] };

/** How much of each kind of firm knowledge a deal gets in full when a focus is given. */
const FOCUS_LIMITS = { portfolioDetail: 10, feedback: 20, feedbackRelevant: 12, pipeline: 20, pipelineRelevant: 12 };

/**
 * Keeps the `limit` items most relevant to the deal (by `score`), topping up with the
 * most recent ones so firm-wide patterns still show, and returns them in their
 * original order (most recent first).
 */
function pickRelevant<T>(items: T[], score: (x: T) => number, limit: number, relevantMax: number): T[] {
  if (items.length <= limit) return items;
  const ranked = items.map((x, i) => ({ x, i, s: score(x) })).filter((r) => r.s > 0).sort((a, b) => b.s - a.s || a.i - b.i);
  const keep = new Set(ranked.slice(0, relevantMax).map((r) => r.i));
  for (let i = 0; i < items.length && keep.size < limit; i++) keep.add(i);
  return items.filter((_, i) => keep.has(i));
}

/**
 * system[1]: firm parameters, principles, calibration, portfolio and recent decisions.
 * With a `focus` (the deal's sector, modality, indication and themes), the portfolio,
 * partner feedback and recent decisions are narrowed to what is most relevant to that
 * deal: the closest portfolio companies in full and the rest by name, the most relevant
 * lessons plus the latest ones. Principles, settings and funding stages always go in full.
 */
export async function buildFirmContext(opts: { excludeDealId?: string; focus?: FirmFocus; trackRecord?: boolean; query?: string | null } = {}) {
  const [settings, principles, allFeedback, allPortfolio, recentPipeline, files, stages] = await Promise.all([
    getFirmSettings(),
    db.investmentPrinciple.findMany({ where: { active: true }, orderBy: { createdAt: "asc" } }),
    db.analysisFeedback.findMany({
      orderBy: { createdAt: "desc" },
      take: 40,
      include: {
        user: { select: { role: true } },
        analysis: { select: { recommendation: true, overallScore: true, deal: { select: { companyName: true, sector: true, modality: true, indication: true, tags: true } } } },
      },
    }),
    db.portfolioCompany.findMany({ orderBy: [{ outcome: "asc" }, { name: "asc" }] }),
    db.deal.findMany({
      where: { ...(opts.excludeDealId ? { id: { not: opts.excludeDealId } } : {}), latestScore: { not: null } },
      orderBy: { updatedAt: "desc" },
      take: 40,
      select: { companyName: true, sector: true, modality: true, indication: true, tags: true, status: true, latestScore: true },
    }),
    db.knowledgeFile.findMany({
      where: { scope: { in: ["FIRM", "PORTFOLIO"] }, status: "READY", summary: { not: null } },
      orderBy: { createdAt: "desc" },
      take: 80,
      select: { scope: true, portfolioCompanyId: true, filename: true, summary: true },
    }),
    db.fundingStage.findMany({ orderBy: [{ position: "asc" }, { createdAt: "asc" }] }),
  ]);
  // Passages of the firm's documents in full, chosen for this deal (largest budget first).
  const passageQuery = [opts.focus?.sector, opts.focus?.modality, opts.focus?.indication, ...(opts.focus?.tags ?? []), opts.query].filter(Boolean).join(" ") || null;
  const passages = await firmPassages(passageQuery, PASSAGE_BUDGET).catch((err): Passage[] => {
    console.error("[analyst] could not choose firm document passages", err);
    return [];
  });
  const passagesWithin = (chars: number) => {
    const out: typeof passages = [];
    let used = 0;
    for (const p of passages) if ((used += p.text.length) <= chars) out.push(p);
    return out;
  };
  const focus = opts.focus;
  const relevance = (c: { sector?: string | null; modality?: string | null; indication?: string | null; tags?: string[] }) => (focus ? similarity(focus, c).score : 0);
  // The portfolio companies most like this deal in full; the rest by name only, so
  // portfolio fit and conflicts still see the whole portfolio.
  const detailIds = new Set(
    focus && allPortfolio.length > FOCUS_LIMITS.portfolioDetail
      ? allPortfolio
          .map((p) => ({ id: p.id, s: relevance({ sector: p.sector, modality: p.modality, indication: p.indication }), year: p.yearInvested ?? 0 }))
          .sort((a, b) => b.s - a.s || b.year - a.year)
          .slice(0, FOCUS_LIMITS.portfolioDetail)
          .map((r) => r.id)
      : allPortfolio.map((p) => p.id),
  );
  const portfolio = allPortfolio.filter((p) => detailIds.has(p.id));
  const portfolioOthers = allPortfolio.filter((p) => !detailIds.has(p.id)).map((p) => ({ name: p.name, sector: p.sector, outcome: p.outcome }));
  // Lessons that apply to every deal count as relevant to this one.
  const general = (appliesTo: string | null) => !!appliesTo && /\b(all|any|every)\b.*\bdeals?\b/i.test(appliesTo);
  const feedback = focus
    ? pickRelevant(allFeedback, (f) => relevance(f.analysis.deal) + (general(f.appliesTo) ? 5 : 0), FOCUS_LIMITS.feedback, FOCUS_LIMITS.feedbackRelevant)
    : allFeedback;
  const pipeline = focus ? pickRelevant(recentPipeline, relevance, FOCUS_LIMITS.pipeline, FOCUS_LIMITS.pipelineRelevant) : recentPipeline;
  const firmDocs = files.filter((f) => f.scope === "FIRM").slice(0, 30).map((f) => ({ filename: f.filename, summary: f.summary! }));
  const portfolioFiles: Record<string, { filename: string; summary: string }[]> = {};
  for (const f of files.filter((x) => x.scope === "PORTFOLIO" && x.portfolioCompanyId)) {
    const list = (portfolioFiles[f.portfolioCompanyId!] ??= []);
    if (list.length < 3) list.push({ filename: f.filename, summary: f.summary! });
  }
  const calibration: CalibrationExample[] = feedback.map((f) => ({
    companyName: f.analysis.deal.companyName,
    aiRecommendation: f.analysis.recommendation,
    aiScore: f.analysis.overallScore,
    verdict: f.verdict,
    correctedRecommendation: f.correctedRecommendation,
    comment: f.comment,
    reviewerRole: f.user.role,
    areas: f.areas.map((a) => FEEDBACK_AREA_LABEL[a] ?? a),
    lesson: f.lesson,
    appliesTo: f.appliesTo,
  }));
  // Keep the firm context to a fixed budget (about 30,000 tokens) so a growing portfolio,
  // archive of reviews or document library never crowds out the deal itself. When over,
  // trim the least decision-relevant detail first, step by step.
  const clip = (t: string | null | undefined, n: number) => (t && t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const steps = [
    () => ({ firmDocs, portfolioFiles, calibration, portfolio, pipeline, passages }),
    () => ({ firmDocs, portfolioFiles, calibration, portfolio, pipeline, passages: passagesWithin(PASSAGE_BUDGET / 2) }),
    () => ({ firmDocs: firmDocs.slice(0, 15).map((d) => ({ ...d, summary: clip(d.summary, 1200)! })), portfolioFiles: Object.fromEntries(Object.entries(portfolioFiles).map(([k, v]) => [k, v.slice(0, 1).map((x) => ({ ...x, summary: clip(x.summary, 600)! }))])), calibration, portfolio, pipeline: pipeline.slice(0, 25), passages: passagesWithin(PASSAGE_BUDGET / 4) }),
    () => ({ firmDocs: firmDocs.slice(0, 10).map((d) => ({ ...d, summary: clip(d.summary, 800)! })), portfolioFiles: {}, calibration: calibration.slice(0, 25), portfolio: portfolio.map((p) => ({ ...p, description: clip(p.description, 300)!, outcomeNotes: clip(p.outcomeNotes, 200) ?? null, lessons: clip(p.lessons, 400) ?? null })), pipeline: pipeline.slice(0, 15) }),
    () => ({ firmDocs: firmDocs.slice(0, 6).map((d) => ({ ...d, summary: clip(d.summary, 500)! })), portfolioFiles: {}, calibration: calibration.slice(0, 15), portfolio: portfolio.map((p) => ({ ...p, description: clip(p.description, 160)!, outcomeNotes: clip(p.outcomeNotes, 120) ?? null, lessons: clip(p.lessons, 240) ?? null })), pipeline: pipeline.slice(0, 10) }),
  ];
  let block = "";
  for (const step of steps) {
    block = firmContextBlock({ settings, principles, stages, portfolioOthers, ...step() });
    if (block.length <= FIRM_CONTEXT_BUDGET) break;
  }
  // How GAIA's own earlier calls turned out (skipped in accuracy tests, which replay the past).
  const track = opts.trackRecord === false ? null : await trackRecordBlock(focus, opts.excludeDealId).catch((err) => {
    console.error("[analyst] could not build the track record", err);
    return null;
  });
  return track ? `${block}\n\n${track}` : block;
}

/** Characters of firm context per analysis (roughly 40,000 tokens, including up to about 10,000 of document passages). */
const FIRM_CONTEXT_BUDGET = 160_000;
const PASSAGE_BUDGET = 40_000;

export function systemBlocks(firmContext: string, opts: { cacheFirm?: boolean } = {}): Anthropic.Beta.BetaTextBlockParam[] {
  return [
    { type: "text", text: `${ANALYST_PROFILE}\n\n${METHODOLOGY}`, cache_control: { type: "ephemeral", ttl: "1h" } },
    // In a live analysis the firm context is tailored to the deal and rarely sent twice within
    // the hour, so caching it would rarely be repaid. Accuracy tests send the same firm context
    // with every past deal, so there it is cached.
    opts.cacheFirm ? { type: "text", text: firmContext, cache_control: { type: "ephemeral", ttl: "1h" } } : { type: "text", text: firmContext },
  ];
}

type PriorWithFeedback = Analysis & { feedback?: { verdict: string; comment: string; areas: string[]; lesson: string | null; correctedRecommendation: string | null }[] };

function priorAnalysesBlock(prior: PriorWithFeedback[]): string | null {
  const complete = prior.filter((a) => a.status === "COMPLETE" && a.memo);
  if (!complete.length) return null;
  const latest = complete[complete.length - 1];
  const history = complete
    .map((a) => `- v${a.version} (${a.completedAt?.toISOString().slice(0, 10)}): ${a.recommendation}, score ${a.overallScore}${a.analystContext ? `; team note: "${a.analystContext}"` : ""}`)
    .join("\n");
  const reviews = complete.flatMap((a) =>
    (a.feedback ?? []).map(
      (f) =>
        `- On v${a.version}: ${f.verdict.replaceAll("_", " ").toLowerCase()}${f.correctedRecommendation ? ` (right call: ${f.correctedRecommendation})` : ""}${f.areas.length ? `; issues: ${f.areas.map((x) => FEEDBACK_AREA_LABEL[x] ?? x).join("; ")}` : ""}. "${f.comment}"${f.lesson ? ` Lesson: ${f.lesson}` : ""}`,
    ),
  );
  return [
    "## Prior analyses of this deal",
    history,
    ...(reviews.length
      ? ["", "### The team's feedback on earlier versions of this memo", "Address every point below in this version, and say in versionDelta how each was handled.", ...reviews]
      : []),
    "",
    `### Most recent memo (v${latest.version}), summarised`,
    "Its conclusions, scores and open questions. Re-assess from the documents, which include every round; do not copy text from this summary.",
    memoDigest(latest.memo as unknown as Memo),
  ].join("\n");
}

/**
 * What a re-run needs from the previous memo: its verdict, scores, reasons, risks and
 * open questions. Sending the whole memo again cost tens of thousands of tokens per
 * re-run, and the new memo is rewritten from the documents anyway.
 */
function memoDigest(m: Memo): string {
  const cut = (t: string | null | undefined, n: number) => {
    const v = (t ?? "").replace(/\s+/g, " ").trim();
    return v.length > n ? `${v.slice(0, n - 1)}…` : v;
  };
  const lines: string[] = [
    `- **Recommendation:** ${m.recommendation}, conviction ${m.conviction}, overall score ${m.overallScore}/100`,
    `- **Headline:** ${cut(m.worthOurTime?.headline, 300)}`,
  ];
  if (m.scorecard?.length) {
    lines.push("- **Scorecard:**", ...m.scorecard.map((s) => `    - ${s.dimension}: ${s.score}/10. ${cut((s as { assessment?: string }).assessment, 220)}`));
  }
  if (m.passReasons?.length) lines.push("- **What held it back:**", ...m.passReasons.map((r) => `    - ${cut(r.reason, 160)}${r.wouldChangeIf ? ` (would change if: ${cut(r.wouldChangeIf, 160)})` : ""}`));
  if (m.redFlags?.length) lines.push("- **Red flags:**", ...m.redFlags.map((r) => `    - ${cut(r, 200)}`));
  if (m.keyRisks?.length) lines.push("- **Key risks:**", ...m.keyRisks.map((r) => `    - ${r.severity}: ${cut(r.risk, 200)}`));
  if (m.informationRequests?.length) lines.push("- **Information requested from the founders:**", ...m.informationRequests.map((r) => `    - ${r.priority}: ${cut(r.request, 200)}`));
  if (m.gaps?.length) lines.push("- **Gaps still open:**", ...m.gaps.map((g) => `    - ${g.priority} (${g.area}): ${cut(g.gap, 200)}`));
  if (m.financials?.valuationView) lines.push(`- **Valuation view:** ${cut(m.financials.valuationView, 400)}`);
  return lines.join("\n");
}

/** The underwriting core, shared by live analyses and backtests. */
export async function underwrite(args: {
  companyName: string;
  docs: ContentBlock[];
  firmContext: string;
  precedents: Precedents;
  research: string | null;
  competitors?: CompetitorSweep | null;
  coverage?: string;
  prior?: PriorWithFeedback[];
  analystContext?: string | null;
  instructions?: string | null;
  /** Set when the company is already in the Genesys portfolio. */
  portfolioContext?: string | null;
  backtest?: { year: number | null };
  corrections?: string;
  mode?: "structured" | "json";
  onSection?: (key: string) => void;
  /** Accuracy tests: cache the firm context (same for every deal) and the documents (same for every repeat). */
  cache?: { firm?: boolean; docs?: boolean };
  /** The questions research was set to settle. */
  plan?: ResearchPlan | null;
  /** The competitor sweep's research notes, which the table above is drawn from. */
  competitorNotes?: string | null;
  /** Registry lookups, for the research plan. */
  registry?: string | null;
}) {
  const { data, usage, model } = await structuredCall(memoCallArgs(args));
  return { memo: normaliseMemo(data), usage, model };
}

/**
 * A targeted correction: the memo request (same instructions, files and cached prefix) with
 * the fact-check's issues and the draft, answered with only the sections that change. They
 * are merged into the draft in code, so what passed the check is kept exactly and a few
 * fixes cost a fraction of a full rewrite.
 */
export async function correctMemo(args: Parameters<typeof underwrite>[0], draft: Memo, issues: Issue[]) {
  const base = memoCallArgs({ ...args, corrections: correctionsBlock(issues, draft, { patch: true }) });
  const { data, usage, model } = await structuredCall({ ...base, schema: MemoPatchSchema, mode: "json", step: "memo correction" });
  let { memo, changed } = applyMemoPatch(draft, data);
  // Sections that must follow from a fix but were not returned: asked for once more, so the
  // merged memo never says one thing in its scores and another in its call, reasons or email.
  const loose = looseEnds(draft, memo, changed);
  if (loose.length) {
    console.warn(`[analyst] correction left ${loose.length} consequential section(s) unchanged; asking for them`);
    const followUp = `${correctionsBlock(issues, memo, { patch: true })}\n\n## Sections that must now be returned\nThe corrected memo above is inconsistent. Return these sections, each complete and consistent with the rest of the memo:\n${loose.map((l) => `- ${l}`).join("\n")}`;
    const more = await structuredCall({ ...memoCallArgs({ ...args, corrections: followUp }), schema: MemoPatchSchema, mode: "json", step: "memo correction (follow-through)" });
    const merged = applyMemoPatch(memo, more.data);
    memo = merged.memo;
    changed = [...new Set([...changed, ...merged.changed])];
    usage.input_tokens += more.usage.input_tokens;
    usage.output_tokens += more.usage.output_tokens;
  }
  return { memo, usage, model, changed };
}

/** What a correction changed without changing what follows from it. */
export function looseEnds(draft: Memo, memo: Memo, changed: string[]): string[] {
  const out: string[] = [];
  const has = (k: string) => changed.includes(k);
  if (memo.recommendation !== draft.recommendation && !has("founderEmail")) out.push("founderEmail: the recommendation changed, so the email to the founders must match the new call.");
  if (memo.recommendation !== draft.recommendation && !has("executiveSummary")) out.push("executiveSummary: the recommendation changed.");
  if (memo.recommendation !== "ADVANCE_TO_DILIGENCE" && !(memo.passReasons ?? []).length) out.push("passReasons: a memo that does not advance must give its reasons.");
  if (memo.recommendation === "ADVANCE_TO_DILIGENCE" && !memo.dueDiligencePlan) out.push("dueDiligencePlan: a memo that advances must give the diligence plan.");
  if (has("scorecard") && !has("overallScore") && JSON.stringify(draft.scorecard.map((x) => x.score)) !== JSON.stringify(memo.scorecard.map((x) => x.score))) {
    out.push("overallScore, recommendation and conviction: the scores changed, so confirm or revise them (return them even if unchanged).");
  }
  const ids = new Set(memo.evidence.map((e) => e.id.trim().toUpperCase()));
  const dangling = memo.scorecard.filter((x) => (x.evidenceIds ?? []).some((id) => !ids.has(id.replace(/[[\]\s]/g, "").toUpperCase())));
  if (dangling.length) out.push(`scorecard: ${dangling.map((x) => x.dimension).join(", ")} cite evidence entries no longer in the ledger.`);
  return out;
}

/** Words that must never reach an outside search: the firm, its terms and its internal criteria. */
const CONFIDENTIAL_RE = /\bgenesys\b|\bthe firm\b|\bour (fund|firm|cheque|check|thesis|mandate|ownership|portfolio)\b|\bcheque\b|\bcheck size\b|\bownership target\b|\breturn hurdle\b|\bfollow-on reserves?\b|\bscreening bar\b/i;

/** The plan's questions for one research area (or all of them, for the memo). */
export function planBlock(plan: ResearchPlan, area: Pass | "competitors" | "memo"): string | null {
  // Each question has one owner, so no two researchers spend searches on it.
  const qs = plan.questions.filter((q) => area === "memo" || q.area === area);
  if (!qs.length) return null;
  const lines = qs.map((q, i) => `${i + 1}. ${q.question}\n   Why it matters: ${q.why}\n   What would settle it: ${q.whatWouldSettleIt}${area === "memo" ? ` (area: ${q.area})` : ""}`);
  return area === "memo"
    ? `## Decisive questions set before research\nBefore the research ran, these were judged the questions that would most change the call. Say in the analysis what the research and materials found on each; where one is still open, it belongs in gaps or information requests.\n${lines.join("\n")}`
    : `## Decisive questions for your area\nAn analyst who read the company's full materials judged these the questions that would most change the investment call. Answer each one explicitly, with sources, before anything else in your scope.\n${lines.join("\n")}`;
}

/**
 * The research plan: the memo's own instructions, firm context and files (the same request
 * prefix, so this writes the cache the memo then reads), asked for the questions research
 * must settle. Questions that mention the firm or its terms are dropped before they reach
 * the research passes.
 */
export async function researchPlan(args: Parameters<typeof underwrite>[0]): Promise<{ plan: ResearchPlan; usage: Anthropic.Beta.BetaUsage; dropped: number }> {
  // Only the shared prefix (instructions, firm context, files) is used; the memo task is replaced.
  const base = memoCallArgs(args);
  const notes = [
    args.analystContext ? `## Note from the Genesys team\n${args.analystContext}` : "",
    args.instructions ? `## Instructions from the Genesys team for this version\n${args.instructions}` : "",
    args.registry ? `${args.registry}` : "",
  ].filter(Boolean).join("\n\n");
  const { data, usage } = await structuredCall({
    schema: ResearchPlanSchema,
    step: "research plan",
    effort: env.analysisEffort,
    mode: "json",
    maxTokens: 16000,
    system: base.system,
    content: [...base.content.slice(0, -1), { type: "text", text: `${notes ? `${notes}\n\n` : ""}${RESEARCH_PLAN_PROMPT}` }],
  });
  const kept = data.questions.filter((q) => !CONFIDENTIAL_RE.test(`${q.question} ${q.why} ${q.whatWouldSettleIt}`)).slice(0, 12);
  return { plan: { questions: kept }, usage, dropped: data.questions.length - kept.length };
}

/** The memo request itself, shared by live analyses, accuracy tests and batch requests. */
export function memoCallArgs(args: Parameters<typeof underwrite>[0]): StructuredArgs<typeof MemoSchema> {
  const priorBlock = args.prior ? priorAnalysesBlock(args.prior) : null;
  const precedents = precedentsBlock(args.precedents);
  const task = [
    priorBlock
      ? `New information has been received for ${args.companyName}. Re-assess the opportunity using everything attached (documents from every round) and the prior memo below. Write a complete, updated memo, not a diff, and explain what changed in versionDelta.`
      : `Screen this opportunity (${args.companyName}) and write the investment memo. This is the first analysis of this deal, so leave versionDelta as an empty string.`,
    args.backtest ? asOfInstruction(args.backtest.year) : "",
    args.analystContext ? `\n## Note from the Genesys team\n${args.analystContext}` : "",
    args.portfolioContext ? `\n${args.portfolioContext}` : "",
    args.instructions
      ? `\n## Instructions from the Genesys team for this version\nFollow these. They say what to focus on or do differently from earlier versions. Where they conflict with a default in your guidance, the team's instruction wins, except that every claim must still be sourced and the founder email must still never mention AI or internal scores.\n${args.instructions}`
      : "",
    args.coverage ?? "",
    priorBlock ? `\n${priorBlock}` : "",
    args.competitors ? `\n${competitorBlock(JSON.stringify(args.competitors))}${args.competitorNotes ? `\n\n### The competitor research notes the table was drawn from (quote these)\n${args.competitorNotes}` : ""}` : "\n(No competitive sweep was available. Base market.comparableOutcomes on the materials and research brief, and flag that a full competitor sweep is outstanding.)",
    precedents ? `\n${precedents}` : "\n(No sufficiently similar precedents in Genesys' deal archive; set portfolioFit.historicalPrecedents to an empty list.)",
    args.plan?.questions.length ? `\n${planBlock(args.plan, "memo")}` : "",
    args.research
      ? `\n## Independent web research (science, founders, IP and market; compiled before this memo)\n${args.research}`
      : "\n(No independent web research for this analysis. Rely on the materials and your own knowledge, and flag anything that needs verification.)",
    args.corrections ? `\n${args.corrections}` : "",
  ].join("\n");

  // The last document carries a cache breakpoint when the same documents are sent again (repeats).
  const docs = args.cache?.docs && args.docs.length
    ? [...args.docs.slice(0, -1), { ...args.docs[args.docs.length - 1], cache_control: { type: "ephemeral", ttl: "1h" } } as ContentBlock]
    : args.docs;
  return {
    schema: MemoSchema,
    step: args.corrections ? "memo correction" : args.backtest ? "memo (accuracy test)" : "memo",
    // The memo's format is too large for Anthropic's strict mode ("compiled grammar is too
    // large"), so it is always requested as JSON and validated and repaired on our side.
    mode: args.mode ?? "json",
    onSection: args.onSection,
    effort: env.analysisEffort,
    system: systemBlocks(args.firmContext, { cacheFirm: args.cache?.firm }),
    content: [...docs, { type: "text", text: task }],
  };
}

function precedentsSummary(p: Precedents) {
  return {
    historical: p.historical.map((h) => ({ id: h.id, companyName: h.companyName, decision: h.decision, outcome: h.outcome, why: h.why })),
    exemplars: p.exemplars.map((e) => ({ id: e.id, title: e.title, why: e.why })),
  };
}


// ─── Resilience: exact errors, automatic fallbacks, saved progress ──────────

/** Anthropic's exact words, kept for troubleshooting. */
export function errorDetail(err: unknown): string {
  if (err instanceof Anthropic.APIError) {
    const body = err.error as { error?: { type?: string; message?: string } } | undefined;
    const rid = (err as { requestID?: string | null }).requestID;
    return `${err.status ?? "network"} ${body?.error?.type ?? "error"}: ${body?.error?.message ?? err.message}${rid ? ` (request ${rid})` : ""}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** A request the API refused as malformed or too large, or an answer that didn't parse: worth retrying differently. */
function isRetryableRejection(err: unknown) {
  if (isCreditError(err)) return false;
  if (err instanceof Anthropic.APIError) return err.status === 400 || err.status === 413 || err.status === 422;
  // Not the output limit: a long answer is continued, and sending the documents differently would not shorten it.
  return err instanceof SyntaxError || (err instanceof Error && /parse|ZodError|invalid_type/i.test(`${err.name} ${err.message}`));
}

/**
 * Tries each way of making a request in turn, moving on only when the API rejects
 * the request itself. Every fallback is written to the live log with Anthropic's reason.
 */
async function withFallbacks<T>(analysisId: string, what: string, attempts: { label: string; run: () => Promise<T> }[]): Promise<T> {
  let last: unknown;
  for (const [i, a] of attempts.entries()) {
    try {
      return await a.run();
    } catch (err) {
      last = err;
      if (!isRetryableRejection(err) || i === attempts.length - 1) break;
      console.error(`[analyst] ${what} rejected; falling back`, err);
      await logStep(analysisId, `Anthropic didn't accept the ${what} request (${errorDetail(err).slice(0, 220)}). Trying again ${attempts[i + 1].label}`, "warn");
    }
  }
  throw last;
}

/** Plain names for the memo's parts, shown in the live log as each is written. */
const MEMO_SECTION_LABEL: Record<string, string> = {
  company: "company overview",
  overallScore: "overall score",
  recommendation: "recommendation",
  worthOurTime: "whether it is worth our time",
  executiveSummary: "executive summary",
  investmentHighlights: "investment highlights",
  keyRisks: "key risks",
  redFlags: "red flags",
  passReasons: "reasons not to pursue",
  scorecard: "scorecard",
  science: "science",
  clinicalRegulatory: "clinical and regulatory path",
  intellectualProperty: "patents and IP",
  market: "market and competitors",
  team: "founders and team",
  financials: "financials and round",
  portfolioFit: "fit with Genesys",
  informationRequests: "questions for the founders",
  dueDiligencePlan: "diligence plan",
  founderEmail: "email to the founders",
  versionDelta: "what changed since the last version",
  analystCaveats: "caveats",
  gaps: "gaps needing manual follow-up",
  evidence: "evidence and sources for each claim",
};

type Pass = (typeof PASSES)[number];
export type Checkpoint = {
  /** The questions research was set to settle, for the same documents and note. */
  plan?: { docsKey: string; plan: ResearchPlan };
  research?: Partial<Record<Pass, string>>;
  sweep?: { notes: string; sweep: CompetitorSweep };
  draft?: { memo: Memo; model: string; docsKey: string };
  /** The fact-checked memo; final = corrections (if any) done and re-checked. */
  checked?: { memo: Memo; report: VerificationReport; docsKey: string; final: boolean; firstIssues?: Issue[] };
  /** Follow-up research on the draft's open claims, for the same draft. */
  followUp?: { docsKey: string; notes: string | null; checks: FollowUpCheck[] };
  /** The independent second assessment of a borderline call, for the same documents. */
  secondOpinion?: { docsKey: string; record: SecondOpinionRecord | null };
  /** The corrected memo, saved before it is re-checked. */
  corrected?: { docsKey: string; memo: Memo; model: string };
  /** Finished research notes by step, saved before they are used (see partial.ts). */
  notes?: Record<string, { key: string; text: string }>;
  /** The documents and team note this run is for: work is carried over only between runs with the same inputs. */
  inputKey?: string;
  /** Text a step had streamed when the server stopped, keyed by step (see partial.ts). */
  partial?: Record<string, { text: string; at: string }>;
  /** How many server restarts this analysis has resumed from. */
  resumes?: number;
};

/** Merges one piece of finished work into the analysis's saved progress (atomic, safe in parallel). */
async function saveCheckpoint(id: string, patch: Omit<Checkpoint, "research">, research?: Partial<Record<Pass, string>>) {
  const p = JSON.stringify(patch);
  const r = JSON.stringify(research ?? {});
  await db.$executeRaw`UPDATE "Analysis" SET "checkpoint" = COALESCE("checkpoint", '{}'::jsonb) || ${p}::jsonb || jsonb_build_object('research', COALESCE("checkpoint"->'research', '{}'::jsonb) || ${r}::jsonb) WHERE "id" = ${id}`.catch(
    (err) => console.error("[analyst] could not save progress", err),
  );
}

/** Research kept on the deal itself, so any later analysis can reuse it. */
type ResearchStore = {
  passes?: Partial<Record<Pass, { text: string; at: string }>>;
  sweep?: { notes: string; sweep: CompetitorSweep; at: string };
  registry?: { text: string; at: string };
};

/** Merges new research into the deal's store (atomic, safe while passes finish in parallel). */
async function saveDealResearch(dealId: string, patch: ResearchStore) {
  const passes = JSON.stringify(patch.passes ?? {});
  const rest = JSON.stringify({ ...(patch.sweep ? { sweep: patch.sweep } : {}), ...(patch.registry ? { registry: patch.registry } : {}) });
  await db.$executeRaw`UPDATE "Deal" SET "researchStore" = COALESCE("researchStore", '{}'::jsonb) || ${rest}::jsonb || jsonb_build_object('passes', COALESCE("researchStore"->'passes', '{}'::jsonb) || ${passes}::jsonb) WHERE "id" = ${dealId}`.catch(
    (err) => console.error("[analyst] could not save research to the deal", err),
  );
}

/** Same documents and same team note: a saved draft memo still applies. */
function docsKeyFor(docIds: string[], note: string | null | undefined) {
  return `${[...docIds].sort().join(",")}|${note ?? ""}`;
}

/** The deal's documents as plain text, for when the API won't take the original files. */
function textOnlyDocs(docs: Document[]): ContentBlock[] {
  let budget = 1_600_000;
  return docs.map((d) => {
    const text = (d.extractedText ?? d.plainText ?? "(no text could be extracted from this file)").slice(0, Math.max(2000, budget));
    budget -= text.length;
    return { type: "document", source: { type: "text", media_type: "text/plain", data: text }, title: d.filename, context: `Round ${d.round}; text only.` } as ContentBlock;
  });
}

/** Runs one live analysis end-to-end, metering every AI call. Safe to call from a background task. */
export async function runAnalysis(analysisId: string): Promise<void> {
  // Spend counts against the person who started this version, even when it resumes later.
  const owner = await db.analysis.findUnique({ where: { id: analysisId }, select: { createdById: true } });
  return withMeter({ purpose: "analysis", analysisId, userId: owner?.createdById ?? null }, async () => {
    try {
      await runAnalysisSteps(analysisId);
    } finally {
      const usd = meteredUsd();
      if (usd > 0) {
        const a = await db.analysis.findUnique({ where: { id: analysisId }, select: { costUsd: true, status: true } });
        // A resumed analysis adds to what earlier attempts already spent.
        await db.analysis.update({ where: { id: analysisId }, data: { costUsd: (a?.costUsd ?? 0) + usd } }).catch(() => {});
        if (a?.status === "COMPLETE") await logStep(analysisId, `AI credits used for this run: about US$${usd.toFixed(2)}`, "info");
      }
    }
  });
}

/**
 * When a version was stopped (or failed) part-way and a new one is started for the same
 * documents and team note, the new one takes over what the stopped one was in the middle
 * of: the text each cut-off request had written (continued, not restarted) and research
 * notes finished but not yet used. Finished stages (research, draft, fact-check, correction)
 * are already reused from earlier versions further on. Research is not carried over when
 * the new version asked for fresh research.
 */
async function carryOverUnfinished(a: Analysis & { deal: { documents: { id: string }[]; freshStartAt: Date | null } }): Promise<Checkpoint> {
  const own = (a.checkpoint ?? {}) as Checkpoint;
  const inputKey = docsKeyFor(a.deal.documents.map((d) => d.id), [a.analystContext, a.instructions].filter(Boolean).join("\n") || null);
  if (own.inputKey === inputKey) return own;
  const patch: Checkpoint = { inputKey };
  if (!own.partial && !own.notes) {
    const src = await db.analysis.findFirst({
      where: {
        dealId: a.dealId,
        id: { not: a.id },
        status: { in: ["STOPPED", "FAILED", "PAUSED"] },
        createdAt: { lt: a.createdAt, ...(a.deal.freshStartAt ? { gt: a.deal.freshStartAt } : {}) },
      },
      orderBy: { createdAt: "desc" },
      select: { version: true, checkpoint: true },
    });
    const c = (src?.checkpoint ?? null) as Checkpoint | null;
    if (c?.inputKey === inputKey) {
      const keepResearch = (step: string) => !a.refreshResearch || !step.startsWith("research");
      const partial = Object.fromEntries(Object.entries(c.partial ?? {}).filter(([k]) => keepResearch(k)));
      const notes = Object.fromEntries(Object.entries(c.notes ?? {}).filter(([k]) => keepResearch(k)));
      if (Object.keys(partial).length) patch.partial = partial;
      if (Object.keys(notes).length) patch.notes = notes;
      if (patch.partial || patch.notes) {
        await logStep(a.id, `Taking over the unfinished work of version ${src!.version}: ${[...Object.keys(partial), ...Object.keys(notes)].filter((v, i, xs) => xs.indexOf(v) === i).join(", ")}`, "info");
      }
    }
  }
  await db.$executeRaw`UPDATE "Analysis" SET "checkpoint" = COALESCE("checkpoint", '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb WHERE "id" = ${a.id}`;
  return { ...own, ...patch };
}

async function runAnalysisSteps(analysisId: string): Promise<void> {
  const analysis = await db.analysis.findUnique({
    where: { id: analysisId },
    include: { deal: { include: { documents: true } } },
  });
  if (!analysis || analysis.status === "COMPLETE" || analysis.status === "STOPPED") return;
  const { deal } = analysis;
  // A run that already did some work (paused for credit, interrupted by a server update):
  // its log is kept and everything it finished is reused, so it carries on rather than restarts.
  // A new version after one that was stopped also takes over its unfinished work.
  const done = await carryOverUnfinished(analysis);
  const carriedOver = [
    ...[...PASSES].filter((k) => done.research?.[k]).map((k) => PASS_LABEL[k] + " research"),
    ...(done.sweep ? ["competitor sweep"] : []),
    ...(done.draft ? ["draft memo"] : []),
    ...(done.checked ? [done.checked.final ? "fact-checked memo" : "fact-check"] : []),
  ];
  // Steps cut off mid-answer: they continue from the text already written.
  const midway = Object.keys(done.partial ?? {});
  const continuing = Array.isArray(analysis.steps) && analysis.steps.length > 0;
  const why =
    analysis.pauseReason === "credit_limit"
      ? "Resumed after more AI credit was added"
      : analysis.status === "PAUSED" || analysis.progress === "Resuming"
      ? "Resumed after the Anthropic account was topped up"
      : analysis.progress?.startsWith("Restarting")
        ? "Picked up again after a server update"
        : "Started again";

  await db.analysis.update({
    where: { id: analysisId },
    // The prompts and configuration this version runs on, so its memo can always be traced and compared.
    data: {
      status: "RUNNING", startedAt: new Date(), progress: "Reading submitted materials", stage: "reading", error: null, pauseReason: null,
      promptVersion: promptVersion(), configKey: configKey(currentConfig()),
    },
  });
  await logStep(
    analysisId,
    continuing
      ? `${why}. Carrying on where it left off${carriedOver.length ? `; already done and reused: ${carriedOver.join(", ")}` : ""}${midway.length ? `; continuing mid-way: ${midway.join(", ")}` : ""}`
      : analysis.version === 1 ? "Started the first analysis of this deal" : `Started analysis version ${analysis.version}`,
    continuing ? "info" : "start",
  );
  let companyName = deal.companyName;

  let prepared: PreparedFiles | null = null;
  try {
    const prior = await db.analysis.findMany({
      where: { dealId: deal.id, version: { lt: analysis.version } },
      orderBy: { version: "asc" },
      include: { feedback: { select: { verdict: true, comment: true, areas: true, lesson: true, correctedRecommendation: true } } },
    });
    // The first analysis after a file was removed: details taken from the deal's earlier
    // materials (sector, stage, round size and so on) are replaced, not kept, so nothing
    // from the removed file lingers in what later analyses see.
    const afterRemoval = !!deal.freshStartAt && !prior.some((a) => a.status === "COMPLETE" && a.createdAt > deal.freshStartAt!);
    const keep = <T,>(current: T | null, found: T | null | undefined): T | null =>
      afterRemoval ? (found ?? current) : (current ?? found ?? null);
    await setProgress(analysisId, "Reading submitted materials", "reading");
    const pages = deal.documents.reduce((n, d) => n + (d.pageCount ?? 0), 0);
    const tRead = Date.now();
    await logStep(analysisId, `Reading ${plural(deal.documents.length, "document")}${pages ? ` (${plural(pages, "page")})` : ""}: ${listNames(deal.documents.map((d) => d.filename))}`, "start");
    prepared = await prepareFiles(dealFiles(deal.documents));
    const blocks = prepared.blocks;
    if (!blocks.length) throw new Error("None of the attached documents could be read. Upload them again as PDF, Word, PowerPoint or Excel files.");
    const coverage = coverageNote(prepared);
    const readIn = deal.documents.length - prepared.omitted.length;
    await logStep(analysisId, `Read ${plural(readIn, "document")} (${fmtElapsed(Date.now() - tRead)})`, "done");
    await saveTiming(analysisId, "Reading the materials", Date.now() - tRead);
    if (prepared.textOnly.length) await logStep(analysisId, `Read as text only, so charts were not seen: ${listNames(prepared.textOnly)}`, "warn");
    if (prepared.partial.length) await logStep(analysisId, `Only part of these fit in one analysis: ${listNames(prepared.partial)}`, "warn");
    if (prepared.omitted.length) await logStep(analysisId, `Too much material to read everything; skipped: ${listNames(prepared.omitted)}`, "warn");

    // Fingerprint the deal (once, or again when new materials arrive) to find precedents.
    let probe: { sector: string | null; modality: string | null; indication: string | null; tags: string[] } = deal;
    let stage: string | null = deal.stage;
    const placeholder = hasPlaceholderName(deal);
    let portfolioContext: string | null = null;
    const failedResearch: string[] = [];
    let dossier: string | null = deal.researchDossier;
    // The company profile is rebuilt only when the materials changed since it was made.
    const profileKey = [...deal.documents.map((d) => d.id)].sort().join(",");
    const newestDoc = Math.max(0, ...deal.documents.map((d) => d.createdAt.getTime()));
    const profileCurrent =
      deal.dossierDocsKey != null
        ? deal.dossierDocsKey === profileKey
        : // Profiles from before this was tracked: current if a run started after the newest file.
          [...prior, analysis].some((a) => a.createdAt.getTime() >= newestDoc && a.id !== analysisId) || analysis.trigger === "INITIAL_SCREEN";
    if (!deal.tags.length || placeholder || !dossier || !profileCurrent) {
      const tId = Date.now();
      await logStep(analysisId, "Identifying the company, its technology and lead indication", "start");
      const fp = await fingerprint(blocks).catch((err) => {
        if (mustStop(err)) throw err;
        console.error("[analyst] fingerprint failed; continuing", err);
        return null;
      });
      if (fp) {
        probe = { sector: fp.sector, modality: fp.modality, indication: fp.indication, tags: fp.tags };
        stage = fp.stage ?? stage;
        const foundName = fp.companyName?.trim();
        const rename = placeholder && !!foundName;
        if (rename) companyName = foundName;
        dossier = fp.researchDossier?.trim() || dossier;
        await db.deal.update({
          where: { id: deal.id },
          data: {
            researchDossier: dossier,
            dossierDocsKey: profileKey,
            website: deal.website ?? fp.website ?? undefined,
            tags: fp.tags,
            indication: keep(deal.indication, fp.indication),
            sector: afterRemoval ? pickSector(null, fp.sector) ?? deal.sector : pickSector(deal.sector, fp.sector),
            modality: keep(deal.modality, fp.modality),
            ...(rename ? { companyName, autoNamed: false } : {}),
          },
        });
        if (rename) await refreshSlug(deal.id);
        await logStep(
          analysisId,
          `Identified ${rename ? companyName : "the company"}: ${[fp.modality, fp.indication].filter(Boolean).join(" for ").toLowerCase() || fp.sector}${rename ? ". Renamed the deal to match" : ""} (${fmtElapsed(Date.now() - tId)})`,
          "done",
        );
        await saveTiming(analysisId, "Identifying the company", Date.now() - tId);
      } else {
        await logStep(analysisId, "Couldn't classify the company automatically; continuing with the documents alone", "warn");
      }
    } else {
      await logStep(analysisId, "Re-using the company profile built earlier (no new materials since)", "info");
      if (deal.dossierDocsKey == null) await db.deal.update({ where: { id: deal.id }, data: { dossierDocsKey: profileKey } });
    }
    // An existing Genesys investment? Then this is a follow-on decision, not a new screen.
    const latestDeal = await db.deal.findUnique({ where: { id: deal.id }, select: { companyName: true, website: true } });
    const portfolioMatch = await findPortfolioMatch({
      names: [companyName, latestDeal?.companyName],
      websites: [latestDeal?.website, websiteFromText(deal.documents.map((d) => d.plainText ?? d.extractedText ?? "").join("\n"), companyName)],
    });
    if (portfolioMatch) {
      const portfolioFiles = await db.knowledgeFile.findMany({ where: { portfolioCompanyId: portfolioMatch.id, status: "READY" }, select: { filename: true, summary: true } });
      portfolioContext = portfolioBlock(portfolioMatch, portfolioFiles);
      if (deal.portfolioCompanyId !== portfolioMatch.id) await db.deal.update({ where: { id: deal.id }, data: { portfolioCompanyId: portfolioMatch.id } });
      await logStep(
        analysisId,
        `Recognised as an existing Genesys portfolio company: ${portfolioMatch.name}${portfolioMatch.yearInvested ? ` (invested ${portfolioMatch.yearInvested})` : ""}. Assessing it as a follow-on investment, using the firm's record${portfolioFiles.length ? ` and ${plural(portfolioFiles.length, "file")} on file` : ""}`,
        "info",
      );
    } else if (deal.portfolioCompanyId) {
      await db.deal.update({ where: { id: deal.id }, data: { portfolioCompanyId: null } });
    }
    // Company logo from online: the website on file, the website named in the deck, or a web search.
    // At most hourly (opening the deal also triggers it), so resumes and re-runs don't repeat the search.
    void findDealLogo(deal.id, { analysisId });
    await setProgress(analysisId, "Looking up similar past Genesys deals", "reading");
    const tCtx = Date.now();
    await logStep(analysisId, "Looking for similar deals in Genesys's history", "start");
    // Matched on labels, on the company profile's text and (if configured) on meaning.
    const precedents = await findPrecedents({ ...probe, text: dossier }, { excludeDealId: deal.id });
    await logStep(
      analysisId,
      precedents.historical.length
        ? `Found ${plural(precedents.historical.length, "similar past deal")}: ${listNames(precedents.historical.map((h) => h.companyName))}`
        : "No closely similar past Genesys deals found",
      "done",
    );
    // Say exactly what was consulted, and keep a record of it on this version.
    const [kbCompanies, kbPrinciples, kbDocs, kbCompanyFiles, settingsConfirmed, lessons, reviewsTotal] = await Promise.all([
      db.portfolioCompany.count(),
      db.investmentPrinciple.findMany({ where: { active: true }, select: { title: true } }),
      db.knowledgeFile.findMany({ where: { scope: "FIRM", status: "READY" }, select: { filename: true }, take: 30, orderBy: { createdAt: "desc" } }),
      db.knowledgeFile.count({ where: { scope: "PORTFOLIO", status: "READY" } }),
      db.firmSetting.count({ where: { key: { in: FIRM_SETTINGS.map((s) => s.key) } } }),
      db.analysisFeedback.count({ where: { lesson: { not: null } } }),
      db.analysisFeedback.count(),
    ]);
    const dealReviews = prior.reduce((n, a) => n + a.feedback.length, 0);
    await logStep(
      analysisId,
      `Checked the knowledge base: ${plural(kbCompanies, "portfolio company", "portfolio companies")}${kbCompanyFiles ? ` (with ${plural(kbCompanyFiles, "attached file")})` : ""}, ${plural(kbPrinciples.length, "investment principle")}, ${plural(kbDocs.length, "firm document")}, and the firm settings (${settingsConfirmed} of ${FIRM_SETTINGS.length} confirmed by a partner)`,
      "done",
    );
    await logStep(
      analysisId,
      `Checked the Training Studio: ${plural(precedents.historical.length, "similar past deal")}, ${plural(precedents.exemplars.length, "example memo")}, ${plural(Math.min(lessons, 40), "lesson")} from ${plural(reviewsTotal, "partner review")}${dealReviews ? `, and ${plural(dealReviews, "review")} of earlier versions of this deal` : ""} (${fmtElapsed(Date.now() - tCtx)})`,
      "done",
    );
    await saveTiming(analysisId, "Knowledge base and Training Studio", Date.now() - tCtx);
    await db.analysis.update({
      where: { id: analysisId },
      data: {
        contextUsed: {
          portfolioCompanies: kbCompanies,
          portfolioFiles: kbCompanyFiles,
          principles: kbPrinciples.map((p) => p.title),
          firmDocuments: kbDocs.map((d) => d.filename),
          settingsConfirmed,
          settingsTotal: FIRM_SETTINGS.length,
          pastDeals: precedents.historical.map((h) => h.companyName),
          exampleMemos: precedents.exemplars.map((e) => e.title),
          lessons: Math.min(lessons, 40),
          dealReviews,
        },
      },
    });

    // The firm context is built before research: the research plan is written with the memo's
    // own instructions, firm context and files, so it writes the cache the memo reads.
    const firmContext = await buildFirmContext({
      excludeDealId: deal.id,
      focus: { sector: probe.sector, modality: probe.modality, indication: probe.indication, tags: probe.tags },
      query: dossier?.slice(0, 8000) ?? null,
    });
    const docsKey = docsKeyFor(deal.documents.map((d) => d.id), [analysis.analystContext, analysis.instructions].filter(Boolean).join("\n") || null);

    // Web research: five passes in parallel. Anything already done (by this run before an
    // interruption, or by an earlier version) is reused; only missing passes run.
    const own = (analysis.checkpoint ?? {}) as Checkpoint;
    const usable = [...prior].reverse().filter((a) => !deal.freshStartAt || a.createdAt > deal.freshStartAt);
    const researchFrom = usable.find((a) => (a.checkpoint as Checkpoint | null)?.research || a.research);
    const researchAge = researchFrom ? Date.now() - (researchFrom.completedAt ?? researchFrom.createdAt).getTime() : Infinity;
    // A re-run refreshes web research only if it is more than 30 days old; follow-ups always reuse it.
    // Research older than 30 days is redone, whatever started this version.
    const MONTH = 30 * 24 * 60 * 60 * 1000;
    const refresh = analysis.refreshResearch || researchAge > MONTH;
    // The deal keeps every piece of research ever done for it; earlier versions are the backup.
    const store = (deal.researchStore ?? {}) as ResearchStore;
    const fresh = (at?: string) => !!at && !analysis.refreshResearch && Date.now() - new Date(at).getTime() < MONTH;
    // The science and company passes check the materials' own claims, so they are redone when
    // documents arrived after them; the other areas are about the field and stay valid.
    const newestFile = Math.max(0, ...deal.documents.map((d) => d.createdAt.getTime()));
    const checksClaims = (k: Pass) => k === "science" || k === "company";
    const covers = (k: Pass, at?: string | Date | null) => !checksClaims(k) || (!!at && new Date(at).getTime() >= newestFile);
    const researchFromAt = researchFrom ? researchFrom.completedAt ?? researchFrom.createdAt : null;
    const priorPass = (k: Pass) =>
      (fresh(store.passes?.[k]?.at) && covers(k, store.passes?.[k]?.at) ? store.passes?.[k]?.text : undefined) ??
      (refresh || !covers(k, researchFromAt) ? undefined : usable.map((a) => (a.checkpoint as Checkpoint | null)?.research?.[k]).find(Boolean));
    const passes: Partial<Record<Pass, string>> = {};
    for (const k of PASSES) {
      const v = own.research?.[k] ?? priorPass(k);
      if (v) passes[k] = v;
    }
    // Versions from before progress was saved per pass kept the research as one block.
    const legacy = !refresh && !Object.keys(passes).length ? usable.find((a) => a.research)?.research ?? null : null;
    const legacySweep = refresh ? null : usable.find((a) => a.competitors);
    let sweepDone: { notes: string; sweep: CompetitorSweep } | null =
      own.sweep ??
      (store.sweep && fresh(store.sweep.at) ? { notes: store.sweep.notes, sweep: store.sweep.sweep } : null) ??
      (refresh ? null : usable.map((a) => (a.checkpoint as Checkpoint | null)?.sweep).find(Boolean)) ??
      null;
    if (!sweepDone && legacySweep?.competitors) sweepDone = { notes: legacySweep.competitorNotes ?? "", sweep: legacySweep.competitors as CompetitorSweep };
    // The research plan for these documents, if one was written before an interruption.
    let plan: ResearchPlan | null =
      [own, ...usable.map((a) => (a.checkpoint ?? {}) as Checkpoint)].find((c) => c.plan?.docsKey === docsKey)?.plan?.plan ?? null;

    // Research found on earlier versions but not yet on the deal is copied across, keeping its date.
    const foundAt = new Date(researchFrom?.completedAt ?? researchFrom?.createdAt ?? Date.now()).toISOString();
    const backfill = [...PASSES].filter((k) => passes[k] && !store.passes?.[k]);
    if (backfill.length || (sweepDone && !store.sweep)) {
      await saveDealResearch(deal.id, {
        passes: Object.fromEntries(backfill.map((k) => [k, { text: passes[k]!, at: foundAt }])),
        ...(sweepDone && !store.sweep ? { sweep: { ...sweepDone, at: foundAt } } : {}),
      });
    }
    // Registry data: the company's trials, the field's active trials, approved products and
    // publications, fetched directly from ClinicalTrials.gov, openFDA and PubMed. Reused for 30 days.
    let registry: string | null = (store.registry && fresh(store.registry.at) ? store.registry.text : null) ?? null;
    if (registry) await logStep(analysisId, "Re-using the registry lookups already done (ClinicalTrials.gov, FDA, PubMed)", "info");
    else if (env.webResearchEnabled && registryEnabled()) {
      const tReg = Date.now();
      await logStep(analysisId, "Looking the company up in ClinicalTrials.gov, FDA records and PubMed", "start");
      const found = await registryLookup({ companyName, sector: probe.sector, modality: probe.modality, indication: probe.indication }).catch((err) => {
        console.error("[analyst] registry lookup failed", err);
        return { text: null, failed: ["all registries"] };
      });
      registry = found.text;
      // Only a complete lookup is kept for reuse; one with a registry that did not answer is tried again next time.
      if (registry && !found.failed.length) await saveDealResearch(deal.id, { registry: { text: registry, at: new Date().toISOString() } });
      const cited = registry ? new Set(registry.match(URL_RE) ?? []).size : 0;
      await logStep(
        analysisId,
        registry
          ? `Registry lookups done: ${plural(cited, "record")}${found.failed.length ? `; not available: ${found.failed.join(", ")}` : ""} (${fmtElapsed(Date.now() - tReg)})`
          : `Couldn't reach the registries (${found.failed.join(", ") || "no response"}); continuing with web research`,
        registry ? "done" : "warn",
      );
      await saveTiming(analysisId, "Registry lookups", Date.now() - tReg);
    }
    const missing = legacy ? [] : [...PASSES].filter((k) => !passes[k]);
    if (legacy || missing.length < 4 || sweepDone) {
      const names = [...(legacy ? ["the earlier research"] : [...PASSES].filter((k) => passes[k]).map((k) => PASS_LABEL[k])), ...(sweepDone ? ["the competitor sweep"] : [])];
      if (names.length) await logStep(analysisId, `Re-using research already done: ${names.join(", ")}`, "info");
    }
    if (env.webResearchEnabled && (missing.length || !sweepDone)) {
      await setProgress(analysisId, "Researching science, founders, patents, market and competitors", "researching");
      const todo = [...missing.map((k) => PASS_LABEL[k]), ...(!sweepDone ? ["competitors and their funding"] : [])];
      const tRes = Date.now();
      await logStep(analysisId, `Searching the web in parallel: ${todo.join(", ")}`, "start");
      // Each pass is saved the moment it finishes, so nothing is lost if the run stops later.
      const soft = <T,>(label: string, p: Promise<T | null>, done: (v: T) => string, save: (v: T) => Promise<void>) =>
        p.then(
          async (v) => {
            const took = Date.now() - tRes;
            if (!v) failedResearch.push(label);
            else await save(v);
            const doneText = v ? done(v) : "";
            await logStep(analysisId, v ? (doneText.endsWith(")") ? `${doneText.slice(0, -1)}, ${fmtElapsed(took)})` : `${doneText} (${fmtElapsed(took)})`) : `Couldn't complete the ${label} research; continuing without it (${fmtElapsed(took)})`, v ? "done" : "warn");
            await saveTiming(analysisId, `Research: ${label === "competitor" ? "competitors" : label}`, took);
            return v;
          },
          async (err) => {
            // Out of credit: stop the whole analysis rather than carry on without research.
            if (mustStop(err)) throw err;
            console.error(`[analyst] ${label} research failed; continuing without it`, err);
            failedResearch.push(label);
            await logStep(analysisId, `Couldn't complete the ${label} research; continuing without it (${errorDetail(err).slice(0, 160)})`, "warn");
            return null;
          },
        );
      // What the firm cares about, so each pass looks into what will decide the case for Genesys.
      const concerns = await researchConcerns().catch(() => null);
      const sourcesIn = (t: string) => new Set(t.match(URL_RE) ?? []).size;
      const finished = (what: string) => (t: string) => `Finished ${what}${sourcesIn(t) ? ` (${plural(sourcesIn(t), "source")})` : ""}`;
      const input: ContentBlock[] = [
        ...researchInput(dossier, blocks),
        ...(registry ? [{ type: "text" as const, text: `${registry}\n\nBuild on this registry data: verify it, explain what it means for the company, and search for what it cannot show.` }] : []),
        ...(analysis.instructions ? [{ type: "text" as const, text: `## The Genesys team's instructions for this analysis (apply them to your research where relevant)\n${analysis.instructions}` }] : []),
        ...(concerns ? [{ type: "text" as const, text: concerns }] : []),
      ];
      // The research plan: the main model reads the full materials and sets the questions
      // that would most change the call, so research goes after what decides this deal.
      if (!plan) {
        const tPlan = Date.now();
        await logStep(analysisId, "Reading the full materials to set the questions research must settle", "start");
        try {
          const out = await researchPlan({
            companyName, docs: blocks, firmContext, precedents, research: null,
            analystContext: analysis.analystContext, instructions: analysis.instructions, registry,
            cache: { docs: true },
          });
          plan = out.plan;
          await saveCheckpoint(analysisId, { plan: { docsKey, plan } });
          await logStep(
            analysisId,
            `Set ${plural(plan.questions.length, "question")} for the research${out.dropped ? ` (${out.dropped} left out because they referred to the firm)` : ""}${plan.questions[0] ? `; the most decisive: ${plan.questions[0].question}` : ""} (${fmtElapsed(Date.now() - tPlan)})`,
            "done",
          );
          await saveTiming(analysisId, "Research plan", Date.now() - tPlan);
        } catch (err) {
          if (mustStop(err)) throw err;
          console.error("[analyst] research plan failed; researching without it", err);
          await logStep(analysisId, `Couldn't set the research questions; each area plans its own (${errorDetail(err).slice(0, 160)})`, "warn");
        }
      }
      const inputFor = (area: Pass | "competitors"): ContentBlock[] => {
        const block = plan ? planBlock(plan, area) : null;
        return block ? [...input, { type: "text" as const, text: block }] : input;
      };
      const footprint = footprintOf(registry, stage);
      if (concerns) await logStep(analysisId, "Research is aimed at the firm's mandate, screening bar and investment principles", "info");
      if (footprint && passBudget("company", footprint).search < passBudget("company", null).search) {
        await logStep(analysisId, "Little public record found for the company (no registered trials or papers); the company-history search is kept short", "info");
      }
      const run = (k: Pass): Promise<string | null> =>
        k === "science" ? researchBrief(companyName, inputFor("science"))
        : diligenceResearch(
            `research: ${k === "ip" ? "patents" : k}`,
            k === "founders" ? FOUNDER_RESEARCH_PROMPT : k === "ip" ? IP_RESEARCH_PROMPT : k === "company" ? COMPANY_RESEARCH_PROMPT : MARKET_RESEARCH_PROMPT,
            companyName,
            inputFor(k),
            k,
            passBudget(k, footprint),
          );
      const [, swept] = await Promise.all([
        Promise.all(
          missing.map((k) =>
            soft(k === "founders" ? "founder" : k === "ip" ? "patent" : k === "company" ? "company track record" : k, run(k), finished(`the ${PASS_LABEL[k]} research`), async (v: string) => {
              passes[k] = v;
              await saveCheckpoint(analysisId, {}, { [k]: v });
              await saveDealResearch(deal.id, { passes: { [k]: { text: v, at: new Date().toISOString() } } });
            }),
          ),
        ),
        !sweepDone
          ? soft(
              "competitor",
              competitorSweep(companyName, inputFor("competitors")),
              (r) => {
                const names = r.sweep.competitors.map((c) => c.name);
                return names.length ? `Found ${plural(names.length, "competitor")}: ${listNames(names, 5)}` : "Competitor search finished; no direct competitors could be confirmed";
              },
              async (r) => {
                await saveCheckpoint(analysisId, { sweep: r });
                await saveDealResearch(deal.id, { sweep: { ...r, at: new Date().toISOString() } });
              },
            )
          : Promise.resolve(null),
      ]);
      if (swept) sweepDone = swept;
    }
    const sections = (
      [
        ["Science and regulatory brief", passes.science],
        ["Founders and management research", passes.founders],
        ["Intellectual property research", passes.ip],
        ["Market and epidemiology research", passes.market],
        ["Company track record (independent sources, with the deck's claims checked)", passes.company],
      ] as [string, string | undefined][]
    ).filter(([, v]) => v) as [string, string][];
    const researchText: string | null = legacy ?? (sections.length ? sections.map(([h, v]) => `## ${h}\n\n${v}`).join("\n\n") : null);
    // Registry data goes first: it is primary-source and citable.
    let research: string | null = [registry, researchText].filter(Boolean).join("\n\n") || null;
    const competitors: CompetitorSweep | null = sweepDone?.sweep ?? null;
    const competitorNotes: string | null = sweepDone?.notes || null;
    // Keep the research on this version straight away, so a later re-run can find it.
    await db.analysis.update({
      where: { id: analysisId },
      data: { research, registryData: registry, competitorNotes, competitors: (competitors ?? undefined) as unknown as Prisma.InputJsonValue },
    });
    // Everything retrieved from the web is a citable source for the fact-check.
    let webSources = [research, competitorNotes].filter(Boolean).join("\n\n") || null;

    await setProgress(analysisId, prior.length ? "Writing the memo with the new information" : "Writing the memo", "writing");
    const underwriteArgs = {
      companyName,
      docs: blocks,
      coverage,
      // After a file was removed, earlier memos (which may draw on it) are not passed on.
      prior: prior.filter((a) => !deal.freshStartAt || a.createdAt > deal.freshStartAt),
      research,
      competitors,
      competitorNotes,
      precedents,
      firmContext,
      analystContext: analysis.analystContext,
      instructions: analysis.instructions,
      portfolioContext,
      // The documents are cached for an hour by the research plan (or the memo), so the memo,
      // fact-check, a correction and a second assessment read them at a fraction of the price.
      // All of them run at the memo's effort, so they share the one cached prefix.
      cache: { docs: true },
      plan,
    };
    if (analysis.instructions) await logStep(analysisId, `Following the team's instructions: "${analysis.instructions.slice(0, 280)}${analysis.instructions.length > 280 ? "…" : ""}"`, "info");
    await logStep(analysisId, prior.length ? "Writing the updated memo with the new information" : "Writing the memo: science, team, IP, market, financials and fit with Genesys", "start");
    // Work saved before an interruption (draft, follow-up, fact-check, correction, second
    // assessment) is reused only for the same documents, note and research: a version with new
    // or refreshed research writes its memo again.
    const workKey = createHash("sha256").update(docsKey).update("\u0000").update(research ?? "").update("\u0000").update(competitorNotes ?? "").digest("hex").slice(0, 24);
    // The saved work (draft, then its fact-check) comes from one interrupted run, so they belong together.
    const draftSource = [own, ...usable.filter((a) => a.status !== "COMPLETE").map((a) => (a.checkpoint ?? {}) as Checkpoint)].find((c) => c.draft?.docsKey === workKey);
    const savedDraft = draftSource?.draft;
    const textDocs = textOnlyDocs(deal.documents);
    // Live progress: each part of the memo is logged as it starts being written.
    const hasEarlierVersion = prior.some((a) => a.status === "COMPLETE" && (!deal.freshStartAt || a.createdAt > deal.freshStartAt));
    // Each part's time runs until the next part starts; the last part ends with the memo.
    const sectionLogger = (verb: string) => {
      let chain = Promise.resolve();
      const seen = new Set<string>();
      const start = Date.now();
      let prev: { label: string; at: number } | null = null;
      const close = (now: number) => {
        if (!prev) return;
        const p = prev;
        chain = chain.then(() => saveTiming(analysisId, `${verb === "Writing the memo" ? "Memo" : "Correction"}: ${p.label}`, now - p.at));
      };
      const on = (key: string) => {
        const label = MEMO_SECTION_LABEL[key];
        if (!label || seen.has(key) || (key === "versionDelta" && !hasEarlierVersion)) return;
        seen.add(key);
        const now = Date.now();
        close(now);
        prev = { label, at: now };
        chain = chain
          .then(() => setProgress(analysisId, `${verb}: ${label}`, verb === "Writing the memo" ? "writing" : "checking"))
          .then(() => logStep(analysisId, `${verb}: ${label} (${fmtElapsed(now - start)} in)`, "info"))
          .catch(() => {});
      };
      return Object.assign(on, { end: () => { close(Date.now()); prev = null; return chain; } });
    };
    const writeMemo = (extra: Partial<Parameters<typeof underwrite>[0]>, what: string) =>
      withFallbacks(analysisId, what, [
        { label: "as usual", run: () => underwrite({ ...underwriteArgs, ...extra }) },
        {
          label: "with the documents as plain text",
          run: async () => {
            const out = await underwrite({ ...underwriteArgs, ...extra, docs: textDocs });
            // Every later step (fact-check, correction, second assessment) sends the documents the
            // API accepted, and reads them from the cache this request wrote.
            underwriteArgs.docs = textDocs;
            return out;
          },
        },
      ]);
    const tMemo = Date.now();
    const draftSections = sectionLogger("Writing the memo");
    const draft = savedDraft
      ? { memo: savedDraft.memo, model: savedDraft.model, usage: { input_tokens: 0, output_tokens: 0 } as Anthropic.Beta.BetaUsage }
      : await writeMemo({ onSection: draftSections }, "memo-writing");
    await draftSections.end();
    if (!savedDraft) await saveTiming(analysisId, "Writing the memo", Date.now() - tMemo);
    if (savedDraft) await logStep(analysisId, "Re-using the draft memo written before the interruption", "info");
    else await saveCheckpoint(analysisId, { draft: { memo: draft.memo, model: draft.model, docsKey: workKey } });
    await logStep(analysisId, `Draft memo written: ${RECOMMENDATION_TEXT[draft.memo.recommendation]}, score ${draft.memo.overallScore}/100${savedDraft ? "" : ` (${fmtElapsed(Date.now() - tMemo)})`}`, "done");
    let memo = draft.memo;
    const usage = { ...draft.usage };
    const model = draft.model;

    // ── Follow-up research: one focused search round on the claims the draft rests on but
    // could not confirm. Confirmed claims are marked verified; contradicted ones must be corrected.
    const companyDomain = cleanDomain(deal.website ?? memo.company.website ?? "") || null;
    const savedFollow = draftSource?.followUp?.docsKey === workKey ? draftSource.followUp : undefined;
    let followNotes: string | null = savedFollow?.notes ?? null;
    let followChecks: FollowUpCheck[] = savedFollow?.checks ?? [];
    let followIssues: Issue[] = [];
    const open = claimsToCheck(memo);
    if (savedFollow) {
      if (savedFollow.notes) await logStep(analysisId, "Re-using the follow-up checks done before the interruption", "info");
    } else if (env.webResearchEnabled && open.length) {
      await setProgress(analysisId, "Checking the draft's open claims on the web", "researching");
      const tFu = Date.now();
      await logStep(analysisId, `Checking ${plural(open.length, "claim")} the draft relies on but could not confirm: ${open.map((c) => c.id).join(", ")}`, "start");
      try {
        // The research already done goes with it, so the searches go after what it left open.
        const already = [research, competitorNotes].filter(Boolean).join("\n\n");
        const followInput: ContentBlock[] = [
          ...researchInput(dossier, blocks),
          ...(already ? [{ type: "text" as const, text: `## Research already done for this deal\nDo not repeat these searches. Where this research already settles a claim with an independent source and a verbatim quote, you may report that; otherwise search for what it leaves open.\n\n${already}` }] : []),
        ];
        followNotes = await webResearch("research: follow-up", followUpPrompt(companyName, open), followInput, followUpBudget(open.length), { gapRound: false });
        if (followNotes) {
          const { data } = await structuredCall({
            schema: FollowUpSchema,
            tier: "fast",
            step: "follow-up extraction",
            effort: "low",
            maxTokens: 8000,
            content: [{ type: "text", text: `${FOLLOW_UP_EXTRACT_PROMPT}\n\nClaim ids: ${open.map((c) => c.id).join(", ")}\n\n## Follow-up research notes\n${followNotes}` }],
          });
          followChecks = validateChecks(data, open, followNotes, companyDomain);
          // A result only stands if its quote is on the page itself, not just in the notes.
          if (pageChecksEnabled()) {
            followChecks = await Promise.all(
              followChecks.map(async (c) => {
                if (c.verdict !== "CONFIRMED" && c.verdict !== "CONTRADICTED") return c;
                const r = await quoteOnPage(c.url, c.quote);
                return r === "not_found" ? { ...c, verdict: "NOT_FOUND" as const, finding: `${c.finding} (The quoted text was not found on ${c.url}.)` } : c;
              }),
            );
          }
        }
      } catch (err) {
        if (mustStop(err)) throw err;
        console.error("[analyst] follow-up research failed; continuing without it", err);
        await logStep(analysisId, `Couldn't complete the follow-up checks; the fact-check will flag the open claims instead (${errorDetail(err).slice(0, 160)})`, "warn");
      }
      await saveCheckpoint(analysisId, { followUp: { docsKey: workKey, notes: followNotes, checks: followChecks } });
      await saveTiming(analysisId, "Follow-up checks", Date.now() - tFu);
      const count = (v: FollowUpCheck["verdict"]) => followChecks.filter((c) => c.verdict === v).length;
      if (followNotes) {
        await logStep(
          analysisId,
          `Follow-up checks done: ${count("CONFIRMED")} confirmed by an independent source, ${count("CONTRADICTED")} contradicted, ${count("NOT_FOUND")} not found, ${count("NOT_PUBLIC")} not checkable publicly (${fmtElapsed(Date.now() - tFu)})`,
          count("CONTRADICTED") ? "warn" : "done",
        );
      }
    }
    if (followChecks.length) {
      const applied = applyFollowUp(memo, followChecks);
      memo = applied.memo;
      followIssues = applied.issues;
    }
    if (followNotes) {
      // The notes become a source like any other research, for the fact-check and any correction.
      research = [research, followUpSection(followNotes)].filter(Boolean).join("\n\n");
      webSources = [research, competitorNotes].filter(Boolean).join("\n\n");
      underwriteArgs.research = research;
      await db.analysis.update({ where: { id: analysisId }, data: { research } });
    }

    // ── Verification: deterministic checks + independent fact-check, one revision if needed.
    await setProgress(analysisId, "Fact-checking every claim against the sources", "checking");
    const tFc = Date.now();
    await logStep(analysisId, `Fact-checking ${plural(memo.evidence?.length ?? 0, "claim")} against the documents and research`, "start");
    const portfolioNames = (await db.portfolioCompany.findMany({ select: { name: true } })).map((p) => p.name);
    const verifyCtx = {
      sources: await sourceTexts(deal.documents),
      research: webSources,
      portfolioNames,
      precedentNames: precedents.historical.map((h) => h.companyName),
      // The other sources the memo may quote, so a correct quote from them is not flagged.
      firm: systemBlocks(firmContext).map((b) => b.text).join("\n"),
      precedents: precedentsBlock(precedents),
      competitors: competitors ? JSON.stringify(competitors) : null,
      teamNote: [analysis.analystContext, analysis.instructions].filter(Boolean).join("\n") || null,
    };
    const precedentsText = precedentsBlock(precedents);
    // What the memo was told beyond the files, so the fact-check judges it by the same brief.
    const priorBlock = underwriteArgs.prior.length ? priorAnalysesBlock(underwriteArgs.prior) : null;
    const factContext = [
      analysis.analystContext ? `### Note from the Genesys team\n${analysis.analystContext}` : "",
      analysis.instructions ? `### Instructions from the Genesys team for this version (these override defaults)\n${analysis.instructions}` : "",
      portfolioContext ? `### Portfolio context\n${portfolioContext}` : "",
      coverage ? `### Coverage of the materials\n${coverage}` : "",
      plan?.questions.length ? planBlock(plan, "memo") ?? "" : "",
      priorBlock ? `### Earlier versions of this memo\n${priorBlock}` : "",
    ].filter(Boolean).join("\n\n") || null;
    // A contradiction the follow-up research found stands until the claim is changed: it is
    // re-raised on the re-check if the corrected memo still makes the same claim.
    const stillContradicted = (m: Memo) =>
      followIssues.filter((i) => {
        const id = /evidence\s+(E\d+)/i.exec(i.location)?.[1]?.toUpperCase();
        const e = m.evidence.find((x) => x.id.trim().toUpperCase() === id);
        return !!e && e.claim.slice(0, 300) === i.excerpt;
      });
    const check = async (m0: Memo, revisions: number) => {
      // The fact-check starts with exactly the memo's instructions and documents (the ones the API
      // accepted), so it checks against the firm's rules and reads the documents from the cache.
      const shared = memoCallArgs(underwriteArgs);
      const factSystem = shared.system;
      const factDocs = shared.content.slice(0, -1);
      // Web quotes are checked on the pages themselves before anything else.
      const pages = pageChecksEnabled() ? await checkQuotesOnPages(m0).catch((err) => {
        console.error("[analyst] page checks failed", err);
        return null;
      }) : null;
      const m = pages?.memo ?? m0;
      if (pages?.summary.checked) {
        await logStep(
          analysisId,
          `Checked ${plural(pages.summary.checked, "web quote")} on the pages themselves: ${pages.summary.found} found, ${pages.summary.notFound} not on the page, ${pages.summary.unreachable} pages could not be read`,
          pages.summary.notFound ? "warn" : "done",
        );
      }
      const auto0 = automatedChecks(m, verifyCtx);
      const auto = pages?.issues.length ? { ...auto0, issues: [...auto0.issues, ...pages.issues] } : auto0;
      const runCheck = () => modelFactCheck({ memo: auto.sanitized, docs: factDocs, system: factSystem, research: webSources, precedentsText, context: factContext });
      // One retry: an unverified memo is a poor result, and the documents are read from the cache.
      const fact = await runCheck().catch(async (err) => {
        if (mustStop(err)) throw err;
        console.error("[analyst] fact-check failed; trying once more", err);
        await logStep(analysisId, `The fact-check did not complete; trying once more (${errorDetail(err).slice(0, 160)})`, "warn");
        return runCheck().catch((err2) => {
          if (mustStop(err2)) throw err2;
          console.error("[analyst] fact-check failed again", err2);
          return null;
        });
      });
      // Contradictions found by the follow-up checks count as serious issues, on the re-check too
      // while the memo still makes the contradicted claim.
      const contradicted = revisions === 0 ? followIssues : stillContradicted(auto.sanitized);
      const automated = contradicted.length ? { ...auto, issues: [...auto.issues, ...contradicted] } : auto;
      const report = summarise(automated, fact, auto.sanitized, revisions);
      return { memo: auto.sanitized, report: pages ? { ...report, pages: pages.summary } : report, factChecked: !!fact };
    };
    // A fact-check (and correction) finished before an interruption, for the same draft, is reused.
    const savedChecked = draftSource?.checked?.docsKey === workKey ? draftSource.checked : undefined;
    let checked: { memo: Memo; report: VerificationReport; factChecked?: boolean };
    // What the first check found (before any correction), for deciding on a second assessment.
    let firstIssues: Issue[] = savedChecked?.firstIssues ?? savedChecked?.report.issues ?? [];
    if (savedChecked?.final) {
      checked = { memo: savedChecked.memo, report: savedChecked.report };
      await logStep(analysisId, "Re-using the fact-checked memo finished before the interruption", "info");
    } else {
      if (savedChecked) {
        checked = { memo: savedChecked.memo, report: savedChecked.report };
        await logStep(analysisId, "Re-using the fact-check finished before the interruption", "info");
      } else {
        checked = await check(memo, 0);
      }
      if (!savedChecked) firstIssues = checked.report.issues;
      const serious = checked.report.issues.filter((i) => i.severity !== "LOW");
      const needsFix = checked.report.status === "FAILED" && serious.length > 0;
      // A memo whose fact-check could not run is not final: a resumed run checks it again.
      if (!savedChecked) await saveCheckpoint(analysisId, { checked: { memo: checked.memo, report: checked.report, docsKey: workKey, final: !needsFix && checked.factChecked !== false, firstIssues } });
      // Only what code actually removed (unsourced names, patents, URLs, precedents) is reported as removed.
      const removed = checked.report.issues.filter((i) => i.origin === "automated" && i.correction === "remove").length;
      await logStep(
        analysisId,
        `${checked.report.issues.length
          ? `Fact-check found ${plural(checked.report.issues.length, "point")} to fix${serious.length ? ` (${serious.length} serious)` : ""}${removed ? `; removed ${plural(removed, "unsourced item")}` : ""}`
          : "Fact-check passed: every claim traced to a source"} (${fmtElapsed(Date.now() - tFc)})`,
        checked.report.issues.length ? "warn" : "done",
      );
      await saveTiming(analysisId, "Fact-checking", Date.now() - tFc);
      if (needsFix) {
        await setProgress(analysisId, "Fixing the points the fact-check found", "checking");
        const tFix = Date.now();
        await logStep(analysisId, "Rewriting the memo to fix the serious points", "start");
        const fixSections = sectionLogger("Correcting the memo");
        // The correction edits the checked draft rather than starting again, so what passed stays as it was.
        const savedFix = draftSource?.corrected?.docsKey === workKey ? draftSource.corrected : undefined;
        if (savedFix) await logStep(analysisId, "Re-using the corrected memo written before the interruption", "info");
        const revised = savedFix
          ? { memo: savedFix.memo, model: savedFix.model, usage: { input_tokens: 0, output_tokens: 0 } as Anthropic.Beta.BetaUsage }
          : await withFallbacks(analysisId, "memo-correction", [
              { label: "as usual", run: () => correctMemo({ ...underwriteArgs, onSection: fixSections }, checked.memo, serious) },
              {
                label: "with the documents as plain text",
                run: async () => {
                  const out = await correctMemo({ ...underwriteArgs, onSection: fixSections, docs: textDocs }, checked.memo, serious);
                  underwriteArgs.docs = textDocs;
                  return out;
                },
              },
            ]);
        await fixSections.end();
        if (!savedFix && "changed" in revised) {
          await logStep(analysisId, `Corrected ${plural(revised.changed.length, "section")} (${revised.changed.map((k) => MEMO_SECTION_LABEL[k] ?? k).join(", ")}); the rest of the memo is kept as checked`, "info");
        }
        if (!savedFix) await saveCheckpoint(analysisId, { corrected: { docsKey: workKey, memo: revised.memo, model: revised.model } });
        usage.input_tokens += revised.usage.input_tokens;
        usage.output_tokens += revised.usage.output_tokens;
        await setProgress(analysisId, "Re-checking the corrected memo", "checking");
        checked = await check(revised.memo, 1);
        await logStep(
          analysisId,
          `${checked.report.status === "FAILED" ? "Some serious points remain after the correction; they are listed on the memo for review" : "Corrections made and re-checked"} (${fmtElapsed(Date.now() - tFix)})`,
          checked.report.status === "FAILED" ? "warn" : "done",
        );
        await saveTiming(analysisId, "Correcting and re-checking", Date.now() - tFix);
        await saveCheckpoint(analysisId, { checked: { memo: checked.memo, report: checked.report, docsKey: workKey, final: checked.factChecked !== false, firstIssues } });
      }
    }
    memo = { ...checked.memo, meme: checked.memo.meme ?? draft.memo.meme };
    const report = checked.report;

    // ── Second opinion: when the call is close or rests on weak or contested evidence, an
    // independent assessment that has not seen the memo.
    const savedSecond = draftSource?.secondOpinion?.docsKey === workKey ? draftSource.secondOpinion : undefined;
    let secondOpinion: SecondOpinionRecord | null = savedSecond?.record ?? null;
    const closeCall = secondViewReason(memo, { firstIssues, report });
    if (!savedSecond && closeCall) {
      await setProgress(analysisId, "Getting an independent second assessment", "checking");
      const tSo = Date.now();
      await logStep(analysisId, `A second assessment is needed (${closeCall}); getting one that has not seen the memo`, "start");
      try {
        // Without the earlier versions' calls and scores, so the second view is not anchored on them.
        const base = memoCallArgs({ ...underwriteArgs, prior: [] });
        const last = base.content[base.content.length - 1] as { type: "text"; text: string };
        const { data } = await structuredCall({
          schema: SecondOpinionSchema,
          step: "second opinion",
          effort: env.analysisEffort,
          // JSON mode like the memo, so the cached documents are read rather than sent again.
          mode: "json",
          maxTokens: 16000,
          system: base.system,
          content: [...base.content.slice(0, -1), { type: "text", text: `${last.text}\n\n${SECOND_OPINION_PROMPT}` }],
        });
        secondOpinion = compareOpinion(memo, data, closeCall);
        await logStep(
          analysisId,
          secondOpinion.agrees
            ? `The second assessment agrees: ${RECOMMENDATION_TEXT[data.recommendation]}, score ${data.overallScore} (${fmtElapsed(Date.now() - tSo)})`
            : `The second assessment differs: it ${RECOMMENDATION_TEXT[data.recommendation]}, score ${data.overallScore}, against the memo's ${memo.overallScore}. Both views are shown for the partners (${fmtElapsed(Date.now() - tSo)})`,
          secondOpinion.agrees ? "done" : "warn",
        );
      } catch (err) {
        if (mustStop(err)) throw err;
        console.error("[analyst] second opinion failed", err);
        await logStep(analysisId, `Couldn't get the second assessment; the memo stands on its own (${errorDetail(err).slice(0, 160)})`, "warn");
      }
      await saveCheckpoint(analysisId, { secondOpinion: { docsKey: workKey, record: secondOpinion } });
      await saveTiming(analysisId, "Second assessment", Date.now() - tSo);
    }

    // Gaps the app knows about for certain, added to the ones the memo identified.
    // A memo that names nobody on the team must say so as a gap, never as a finding.
    // How reliable the web sources were, and which key claims rest only on weak ones.
    const sq: SourceQuality = sourceQuality(
      [
        ...sections.map(([label, text]) => ({ label, text })),
        { label: "Competitor sweep", text: competitorNotes },
        { label: "Follow-up checks", text: followNotes },
        { label: "Registry lookups", text: registry },
      ],
      memo.evidence ?? [],
      companyDomain,
      JSON.stringify(memo),
    );
    // Scores stated with more confidence than their evidence supports, and decisive scores on thin evidence.
    const basis = scoreBasis(memo);
    const DECISIVE = new Set(["Science & Technology", "Genesys Strategic Fit"]);
    const thinScores = basis.filter((b) => b.overconfident || (DECISIVE.has(b.dimension) && b.strength === "thin"));
    const noTeam = !(memo.team?.members?.length);
    const teamGapListed = (memo.gaps ?? []).some((g) => /team|founder|management/i.test(`${g.area} ${g.gap}`));
    const systemGaps: Memo["gaps"] = [
      ...(noTeam && !teamGapListed
        ? [{
            area: "Team",
            gap: "The founders and management team could not be identified.",
            whyItIsAGap: "Neither the materials nor public sources named the people running the company, so the team could not be assessed. This is missing information, not evidence that there is no team.",
            howToClose: "Ask the company for the names, roles and CVs of its founders, executives and board, then re-run the analysis with that information.",
            whoCanClose: "FOUNDERS" as const,
            priority: "CRITICAL" as const,
          }]
        : []),
      ...thinScores.map((b) => ({
        area: "Scoring",
        gap: `The ${b.dimension} score (${b.score}/10${b.confidence ? `, stated confidence ${b.confidence.toLowerCase()}` : ""}) rests on thin evidence.`,
        whyItIsAGap: `It cites ${plural(b.cited, "evidence entry", "evidence entries")}, ${b.independent} independently verified. The score could move once the evidence is in.`,
        howToClose: "Check the evidence behind this score, or ask the founders for the data that would confirm it, before relying on it.",
        whoCanClose: "GENESYS_TEAM" as const,
        priority: DECISIVE.has(b.dimension) ? ("IMPORTANT" as const) : ("SUPPLEMENTARY" as const),
      })),
      ...sq.weakClaims.slice(0, 5).map((c) => ({
        area: "Sources",
        gap: `[${c.id}] "${c.claim.slice(0, 160)}" rests only on a weak web source.`,
        whyItIsAGap: `Its only source is ${hostOf(c.url) ?? c.url}, which is not a primary source or established press.`,
        howToClose: "Confirm it from a primary source (registry, regulator, journal, filing) or with the founders.",
        whoCanClose: "GENESYS_TEAM" as const,
        priority: "IMPORTANT" as const,
      })),
      ...failedResearch.map((label) => ({
        area: "Research",
        gap: `The ${label} web research could not be completed.`,
        whyItIsAGap: "The automated search failed or returned nothing usable, so this part of the memo relies on the materials alone.",
        howToClose: "Re-run the analysis, or have someone on the team check this area by hand.",
        whoCanClose: "GENESYS_TEAM" as const,
        priority: "IMPORTANT" as const,
      })),
      ...(!env.webResearchEnabled
        ? [{ area: "Research", gap: "No independent web research was done.", whyItIsAGap: "Web research is switched off for this installation.", howToClose: "Verify the company's claims, founders, patents and competitors by hand.", whoCanClose: "GENESYS_TEAM" as const, priority: "CRITICAL" as const }]
        : []),
      ...prepared.omitted.map((name) => ({
        area: "Materials", gap: `${name} was not read.`, whyItIsAGap: "The submission was too large to read in one analysis.",
        howToClose: "Review this file by hand, or re-submit it on its own as new information.", whoCanClose: "GENESYS_TEAM" as const, priority: "CRITICAL" as const,
      })),
      ...prepared.partial.map((name) => ({
        area: "Materials", gap: `Only part of ${name} was read.`, whyItIsAGap: "The file is too long to read in full alongside the others.",
        howToClose: "Review the rest by hand, or send the key sections as new information.", whoCanClose: "GENESYS_TEAM" as const, priority: "IMPORTANT" as const,
      })),
      ...prepared.textOnly.map((name) => ({
        area: "Materials", gap: `Charts and figures in ${name} were not seen.`, whyItIsAGap: "The file was read as text only because of its size or format.",
        howToClose: "Check its figures by hand, or upload the key pages as a PDF.", whoCanClose: "GENESYS_TEAM" as const, priority: "SUPPLEMENTARY" as const,
      })),
      ...(secondOpinion && !secondOpinion.agrees
        ? [{
            area: "Decision",
            gap: `Two independent assessments disagree: the memo ${RECOMMENDATION_TEXT[memo.recommendation]} (score ${memo.overallScore}); a second assessment ${RECOMMENDATION_TEXT[secondOpinion.recommendation]} (score ${secondOpinion.overallScore}).`,
            whyItIsAGap: `The call needed a second view (${secondOpinion.reason}). The second assessment turns on: ${secondOpinion.decisiveFactors.slice(0, 3).join(" ")}`,
            howToClose: `Weigh both views before deciding. What would change the second assessment: ${secondOpinion.whatWouldChangeIt}`,
            whoCanClose: "GENESYS_TEAM" as const,
            priority: "CRITICAL" as const,
          }]
        : []),
      ...report.issues
        // Items code removed are gone from the memo; anything else serious stays visible, even when the checker said "remove".
        .filter((i) => i.severity === "HIGH" && !(i.origin === "automated" && i.correction === "remove"))
        .map((i) => ({
          area: "Fact-check", gap: `Unresolved: "${i.excerpt.slice(0, 160)}"`, whyItIsAGap: i.explanation,
          howToClose: `Verify this against the source before relying on the memo. ${i.correction}`.trim(), whoCanClose: "GENESYS_TEAM" as const, priority: "CRITICAL" as const,
        })),
    ];
    memo = { ...memo, gaps: [...(memo.gaps ?? []), ...systemGaps] };

    await ensureNotStopped(analysisId);
    const status = STATUS_FOR_RECOMMENDATION[memo.recommendation];
    await db.$transaction([
      db.analysis.update({
        where: { id: analysisId },
        data: {
          status: "COMPLETE",
          progress: null,
          completedAt: new Date(),
          memo: memo as unknown as Prisma.InputJsonValue,
          research,
          competitorNotes,
          competitors: (competitors ?? undefined) as unknown as Prisma.InputJsonValue,
          precedents: precedentsSummary(precedents) as unknown as Prisma.InputJsonValue,
          verification: report as unknown as Prisma.InputJsonValue,
          verificationStatus: report.status,
          sourceQuality: sq as unknown as Prisma.InputJsonValue,
          secondOpinion: (secondOpinion ?? undefined) as unknown as Prisma.InputJsonValue,
          revisions: report.revisions,
          recommendation: memo.recommendation,
          overallScore: memo.overallScore,
          model,
          inputTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
          outputTokens: usage.output_tokens,
        },
      }),
      db.deal.update({
        where: { id: deal.id },
        data: {
          status,
          latestScore: memo.overallScore,
          analysisCount: { increment: 1 },
          keyReason: memo.recommendation === "ADVANCE_TO_DILIGENCE" ? null : (memo.passReasons?.[0]?.reason ?? (memo.recommendation === "REJECT" ? memo.worthOurTime.headline : null)),
          recommendation: memo.recommendation,
          oneLiner: keep(deal.oneLiner, memo.company.oneLiner),
          sector: afterRemoval ? pickSector(null, memo.company.sector) ?? deal.sector : pickSector(deal.sector, memo.company.sector),
          modality: keep(deal.modality, memo.company.modality),
          indication: keep(deal.indication, memo.company.leadIndication),
          stage: keep(deal.stage, memo.company.developmentStage),
          location: keep(deal.location, memo.company.headquarters),
          roundSize: keep(deal.roundSize, memo.company.roundSought),
          website: deal.website ?? memo.company.website,
          contactName: deal.contactName ?? memo.company.founderContactName,
          contactEmail: deal.contactEmail ?? memo.company.founderContactEmail,
          // The name the materials give wins over a placeholder taken from the uploaded file name.
          companyName: companyName === deal.companyName && hasPlaceholderName(deal) ? memo.company.name?.trim() || companyName : companyName,
          autoNamed: false,
        },
      }),
      db.activity.create({
        data: {
          dealId: deal.id,
          type: "analysis.complete",
          message: `GAIA finished version ${analysis.version}: it ${RECOMMENDATION_TEXT[memo.recommendation]} (score ${memo.overallScore}/100). ${report.status === "PASSED" ? "The fact-check passed." : "The fact-check left points to review."} Waiting for someone to review and sign off.`,
        },
      }),
    ]);
    await logStep(analysisId, `Finished: ${RECOMMENDATION_TEXT[memo.recommendation]}. The memo is ready for review and sign-off`, "done");
    // Keep this deal's embedding current for retrieval by meaning (only when a provider is set).
    void refreshEmbeddings().catch((err) => console.error("[analyst] could not refresh embeddings", err));
    const slug = await refreshSlug(deal.id);
    // The finished memo may name the website: check that site (no new web search) if there is still no logo.
    void (async () => {
      const cur = await db.deal.findUnique({ where: { id: deal.id }, select: { logoMime: true, website: true } });
      if (!cur?.logoMime && cur?.website) await logoFromWebsite(deal.id);
    })().catch(() => {});
    await notifyStarter(analysis.createdById, async (to, firstName) =>
      sendAnalysisReady({
        to, firstName, companyName: (await db.deal.findUnique({ where: { id: deal.id }, select: { companyName: true } }))?.companyName ?? deal.companyName,
        version: analysis.version, url: `${env.appUrl}/deals/${slug}`,
        recommendation: REC_LABEL[memo.recommendation], score: memo.overallScore,
        headline: stripTags(memo.worthOurTime.headline),
        summary: clip(stripTags(memo.executiveSummary), 700),
        gaps: (memo.gaps ?? []).map((g) => ({ gap: g.gap, priority: g.priority })),
        factCheck: report.status === "PASSED" ? "Passed" : report.status === "WARNINGS" ? "A few points to review" : "Problems remain; check before relying on it",
      }),
    );
  } catch (err) {
    // Someone pressed Stop: the stop action already recorded it, so just wind down.
    if (err instanceof AnalysisStopped || err instanceof StopRequested) return;
    if (isCreditLimitError(err)) {
      // The person's own allowance is used up (or AI is switched off for them): pause, keeping all work.
      await db.analysis.update({
        where: { id: analysisId },
        data: { status: "PAUSED", pauseReason: "credit_limit", progress: null, error: `Paused: ${err.message}` },
      });
      await logStep(analysisId, `Paused: ${err.message} It carries on from here, with nothing lost, once credit is added.`, "warn");
      await db.activity.create({
        data: { dealId: deal.id, type: "analysis.paused", message: `GAIA paused version ${analysis.version}: ${err.message}` },
      });
      await notifyStarter(analysis.createdById, (to, firstName) =>
        sendAnalysisProblem(to, firstName, deal.companyName, `${env.appUrl}/deals/${deal.slug ?? deal.id}`,
          err.reason === "cut_off"
            ? "It is paused because AI work is switched off for your account. It carries on, with nothing lost, once the administrator turns it back on."
            : "It is paused because your AI credit allowance is used up. It carries on, with nothing lost, once the administrator adds more credit."),
      );
      return;
    }
    if (isCreditError(err)) {
      await recordCreditProblem().catch(() => {});
      await db.analysis.update({
        where: { id: analysisId },
        data: { status: "PAUSED", pauseReason: "anthropic_credit", progress: null, error: "Paused because the Anthropic account behind GAIA has run out of credit." },
      });
      await logStep(analysisId, "Paused: the Anthropic account has run out of credit. Once credit is added, press Resume (or an administrator can check credit on the Administration page, which resumes paused analyses)", "warn");
      await db.activity.create({
        data: { dealId: deal.id, type: "analysis.paused", message: `GAIA paused version ${analysis.version}: the Anthropic account is out of credit.` },
      });
      await notifyStarter(analysis.createdById, (to, firstName) =>
        sendAnalysisProblem(to, firstName, deal.companyName, `${env.appUrl}/deals/${deal.slug ?? deal.id}`,
          "It is paused because the Anthropic account behind GAIA has run out of credit. It resumes once credit is added, and nothing is lost."),
      );
      return;
    }
    const message = describeError(err);
    const detail = errorDetail(err);
    console.error("[analyst] analysis failed", analysisId, err);
    await logStep(analysisId, `Stopped: ${message} Everything finished so far is saved and will be reused when it runs again. (Anthropic said: ${detail.slice(0, 300)})`, "warn");
    await notifyStarter(analysis.createdById, (to, firstName) =>
      sendAnalysisProblem(to, firstName, deal.companyName, `${env.appUrl}/deals/${deal.slug ?? deal.id}`, `${message} You can run it again from the deal page.`),
    );
    await db.analysis.update({
      where: { id: analysisId },
      data: { status: "FAILED", progress: null, error: message.slice(0, 2000), errorDetail: detail.slice(0, 4000), completedAt: new Date() },
    });
    // A later version that fails leaves the deal at the stage its last finished analysis gave it.
    if (analysis.priorDealStatus) await db.deal.update({ where: { id: deal.id }, data: { status: analysis.priorDealStatus } }).catch(() => {});
    await db.activity.create({
      data: { dealId: deal.id, type: "analysis.failed", message: `GAIA could not finish version ${analysis.version}: ${message.slice(0, 300)}` },
    });
  } finally {
    // Remove any large files uploaded to the model provider for this analysis.
    await prepared?.cleanup();
  }
}

export function describeError(err: unknown): string {
  if (isCreditLimitError(err)) return err.message;
  return err instanceof Anthropic.APIError
    ? friendlyApiError(err.status, err)
    : err instanceof Error
      ? err.message
      : String(err);
}

function friendlyApiError(status: number | undefined, err?: unknown): string {
  if (isCreditError(err)) return "The Anthropic account behind GAIA has run out of credit. Add credit, then try again.";
  if (status === 401 || status === 403) return "GAIA's AI service key was rejected. Ask your developer to check the Anthropic API key.";
  if (status === 429) return "The AI service is busy or the account's usage limit was reached. Try again in a few minutes.";
  if (status === 413) return "The request to the AI service was too large, even with the documents sent as plain text. Remove or split the largest files and try again.";
  if (status === 400 || status === 422) return "The AI service turned the request down, even after GAIA retried it in simpler forms. The exact reason is shown below; please pass it to your developer.";
  if (status && status >= 500) return "The AI service had a temporary problem. Try again in a few minutes.";
  return "GAIA couldn't reach the AI service. Check the connection and try again.";
}

/**
 * Called when the server starts. A deploy or restart kills any analysis that was
 * running, so recent ones are started again automatically; very old ones are
 * marked as not finished so they can be re-run by hand.
 */
export async function recoverStaleAnalyses() {
  const cutoff = new Date(Date.now() - 45 * 60 * 1000);
  // Every analysis a restart interrupted resumes straight away, however long ago it began:
  // finished stages are reused from the checkpoint, and a step that was cut off continues
  // from the text it had already written. One that has already been restarted
  // MAX_RESUMES times is stopped instead, so an analysis that keeps crashing the server
  // can't loop forever.
  const interrupted = await db.analysis.findMany({ where: { status: { in: ["RUNNING", "QUEUED"] } }, select: { id: true, checkpoint: true } });
  let resumed = 0;
  for (const { id, checkpoint } of interrupted) {
    const resumes = Number((checkpoint as { resumes?: number } | null)?.resumes ?? 0);
    if (resumes >= MAX_RESUMES) {
      await db.analysis.update({
        where: { id },
        data: { status: "FAILED", progress: null, error: `Stopped after the server restarted ${MAX_RESUMES} times during this analysis. Run it again; finished stages are reused.` },
      });
      continue;
    }
    await db.$executeRaw`UPDATE "Analysis" SET "status" = 'QUEUED', "progress" = 'Restarting after a server update', "checkpoint" = COALESCE("checkpoint", '{}'::jsonb) || jsonb_build_object('resumes', ${resumes + 1}::int) WHERE "id" = ${id}`;
    // Not awaited: startup must not wait for analyses that take many minutes.
    void runAnalysis(id).catch((err) => console.error("[startup] could not resume analysis", id, err));
    resumed++;
  }
  if (resumed) console.log(`[startup] resumed ${resumed} interrupted analys${resumed === 1 ? "is" : "es"}`);
  await db.historicalDeal.updateMany({
    where: { ingestStatus: "PROCESSING", updatedAt: { lt: cutoff } },
    data: { ingestStatus: "FAILED", ingestError: "Interrupted by a server restart. Retry ingestion." },
  });
}

/** How many server restarts one analysis may resume from before it is stopped. */
const MAX_RESUMES = 3;

/** Keep a real sector once known, but never let a placeholder like "Other" block a specific one found later. */
function pickSector(current: string | null, found: string | null | undefined): string | null {
  const vague = (v: string | null | undefined) => !v || /^(other|unknown|n\/?a|tbd|unclear)$/i.test(v.trim());
  if (!vague(current)) return current;
  return vague(found) ? (current ?? found ?? null) : found!;
}

/** What the firm already knows about a portfolio company, framed for a follow-on decision. */
function portfolioBlock(c: PortfolioCompany, files: { filename: string; summary: string | null }[]): string {
  const facts = [
    c.yearInvested ? `Invested: ${c.yearInvested}` : null,
    c.stageAtEntry ? `Stage at entry: ${c.stageAtEntry}` : null,
    c.checkSize ? `Genesys investment: ${c.checkSize}` : null,
    c.roundSize ? `Round at entry: ${c.roundSize}` : null,
    c.entryValuation ? `Valuation at entry: ${c.entryValuation}` : null,
    c.ownership ? `Ownership: ${c.ownership}` : null,
    c.coInvestors ? `Co-investors: ${c.coInvestors}` : null,
    `Status: ${c.outcome.toLowerCase().replaceAll("_", " ")}${c.outcomeNotes ? ` (${c.outcomeNotes})` : ""}`,
    c.exitValue ? `Exit or current value: ${c.exitValue}` : null,
    c.returnMultiple ? `Return so far: ${c.returnMultiple}` : null,
  ].filter(Boolean);
  return `## This is an existing Genesys portfolio company: ${c.name}
Genesys has already invested. Treat these materials as a follow-on decision (a new round, a pro-rata or a bridge), not a first screen:
- Open the executive summary by saying it is an existing portfolio company and what Genesys already holds.
- Judge progress against what was expected at the original investment: milestones hit or missed, cash used, team changes.
- Weigh the follow-on on its merits and on protecting the existing position (pro-rata rights, dilution, signalling to other investors if Genesys does not participate).
- In portfolioFit, describe the existing position; do not list ${c.name} as a comparable investment.
- Do not request information the firm already holds as an investor (board materials, prior financing documents); request only what is new.

What the firm has on record:
${facts.map((f) => `- ${f}`).join("\n")}
- Description: ${c.description}${c.lessons ? `\n- Partner notes: ${c.lessons}` : ""}${files.length ? `\n\nFrom the firm's files on ${c.name}:\n${files.map((f) => `- ${f.filename}: ${f.summary ?? "(no summary)"}`).join("\n")}` : ""}`;
}

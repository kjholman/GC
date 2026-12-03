import { db } from "../db";
import type { Precedents } from "../ai/prompts";
import { cosine, embeddingKey, embeddingProvider } from "../ai/embeddings";

/**
 * Precedent retrieval: ranks the firm's past deals (the Training Studio archive and
 * deals decided on this platform), endorsed example memos and portfolio companies by
 * similarity to a new opportunity. Three signals, added together:
 *
 * 1. Labels: same sector, related modality and indication, shared themes (with
 *    life-science synonyms, so "cancer" matches "oncology").
 * 2. Description: TF-IDF similarity of the AI-written summaries, so two deals that
 *    describe the same biology or business in different words still match.
 * 3. Meaning (optional): cosine similarity of embeddings, when an embedding
 *    provider is configured (src/lib/ai/embeddings.ts).
 *
 * Deterministic and explainable: every match carries a plain "why" naming the
 * signals behind it, so partners can see why a precedent was shown.
 */
export const RETRIEVAL_VERSION = "r2";

type Probe = { sector?: string | null; modality?: string | null; indication?: string | null; tags?: string[]; text?: string | null };

const STOP = new Set(["and", "the", "of", "for", "with", "in", "to", "a", "an", "or", "based", "therapy", "therapeutics"]);

/**
 * Words that mean the same thing in a deck, so "cancer" matches "oncology" and
 * "NASH" matches "MASH". Each word maps to one canonical term.
 */
const SYNONYMS: Record<string, string[]> = {
  oncology: ["cancer", "cancers", "tumor", "tumour", "tumors", "tumours", "carcinoma", "neoplasm", "oncologic", "solid", "leukemia", "leukaemia", "lymphoma", "myeloma"],
  mash: ["nash", "nafld", "masld", "steatohepatitis", "fatty", "liver"],
  cardiovascular: ["cardiac", "heart", "cardio", "cardiology", "vascular", "hypertension", "atherosclerosis", "hfpef", "hfref"],
  neurology: ["neuro", "neurological", "cns", "brain", "neurodegenerative", "neurodegeneration", "alzheimer", "alzheimers", "parkinson", "parkinsons", "als", "epilepsy"],
  psychiatry: ["depression", "mental", "psychiatric", "anxiety", "schizophrenia", "ptsd"],
  antibody: ["antibodies", "mab", "mabs", "monoclonal", "adc", "bispecific"],
  oligonucleotide: ["sirna", "rnai", "antisense", "aso", "oligo", "mrna"],
  gene: ["aav", "lentiviral", "crispr", "editing", "genetic"],
  cell: ["cart", "car", "nk", "stem", "allogeneic", "autologous"],
  device: ["devices", "implant", "implantable", "catheter", "instrument", "surgical", "wearable"],
  diagnostic: ["diagnostics", "dx", "assay", "assays", "biomarker", "screening", "imaging", "liquid", "biopsy"],
  metabolic: ["diabetes", "diabetic", "t2d", "obesity", "obese", "glp", "insulin", "weight"],
  fibrosis: ["fibrotic", "ipf", "scarring"],
  inflammation: ["inflammatory", "autoimmune", "immunology", "immune", "nlrp3", "arthritis", "lupus", "psoriasis", "ibd", "crohn", "colitis"],
  infectious: ["infection", "infections", "antimicrobial", "antibiotic", "antibiotics", "bacterial", "antiviral", "viral", "fungal", "vaccine", "vaccines", "amr"],
  ophthalmology: ["ophthalmic", "eye", "retinal", "retina", "ocular", "macular", "glaucoma"],
  renal: ["kidney", "nephrology", "ckd"],
  respiratory: ["pulmonary", "lung", "lungs", "asthma", "copd"],
  dermatology: ["skin", "dermal", "dermatologic", "topical", "wound"],
  rare: ["orphan", "ultra"],
  radiopharmaceutical: ["radioligand", "radiotherapeutic", "radionuclide", "radiopharma", "theranostic"],
  digital: ["software", "app", "ai", "algorithm", "saas", "platform"],
  pain: ["analgesic", "analgesia", "opioid", "nociception"],
};
const CANON = new Map<string, string>();
for (const [canon, words] of Object.entries(SYNONYMS)) {
  CANON.set(canon, canon);
  for (const w of words) CANON.set(w, canon);
}
const canonical = (t: string) => CANON.get(t) ?? CANON.get(t.replace(/s$/, "")) ?? t.replace(/(ies)$/, "y").replace(/([^s])s$/, "$1");

function tokens(s: string | null | undefined): Set<string> {
  return new Set(
    (s ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !STOP.has(t))
      .map(canonical)
      .filter((t) => t.length > 2 || CANON.has(t)),
  );
}

function overlap(a: Set<string>, b: Set<string>) {
  return [...a].filter((x) => b.has(x));
}

export function similarity(probe: Probe, cand: Probe): { score: number; why: string } {
  const reasons: string[] = [];
  let score = 0;
  const sameSector = (a: string, b: string) => a.toLowerCase() === b.toLowerCase() || [...tokens(a)].sort().join(" ") === [...tokens(b)].sort().join(" ");
  if (probe.sector && cand.sector && sameSector(probe.sector, cand.sector)) {
    score += 3;
    reasons.push(`same sector (${cand.sector})`);
  }
  const mod = overlap(tokens(probe.modality), tokens(cand.modality));
  if (mod.length) {
    score += 2 + mod.length;
    reasons.push(`similar modality (${mod.join(", ")})`);
  }
  const ind = overlap(tokens(probe.indication), tokens(cand.indication));
  if (ind.length) {
    score += 2 + ind.length;
    reasons.push(`related indication (${ind.join(", ")})`);
  }
  const tagSet = new Set((cand.tags ?? []).map((t) => t.toLowerCase()));
  const tagHits = (probe.tags ?? []).map((t) => t.toLowerCase()).filter((t) => tagSet.has(t));
  if (tagHits.length) {
    score += 1.5 * tagHits.length;
    reasons.push(`shared themes (${tagHits.slice(0, 5).join(", ")})`);
  }
  return { score, why: reasons.join("; ") || "general comparison" };
}

// ─── Description similarity (TF-IDF) ────────────────────────────────────────

/** Canonical terms in a text, with counts. */
function termCounts(s: string | null | undefined): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of (s ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOP.has(t) && !COMMON.has(t))
    .map(canonical)) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

/** Words too common in life-science summaries to say anything about similarity. */
const COMMON = new Set([
  "company", "companies", "patients", "patient", "treatment", "development", "clinical", "data", "products", "product", "market", "phase", "stage", "early", "lead",
  "program", "programs", "programme", "approach", "potential", "novel", "first", "team", "founded", "funding", "raise", "raising", "round", "series", "seed", "million",
  "year", "years", "which", "this", "that", "their", "from", "have", "has", "are", "was", "were", "will", "into", "its", "also", "they", "than", "more", "such", "using",
  "used", "use", "new", "can", "may", "not", "but", "all", "per", "via", "deck", "materials", "investors", "investment", "canada", "canadian", "based", "including",
]);

type Vec = { w: Map<string, number>; norm: number };

/** TF-IDF vectors for a probe and its candidates, IDF taken over the candidates. */
export function tfidf(probe: string, docs: string[]): { probe: Vec; docs: Vec[] } {
  const counts = docs.map(termCounts);
  const df = new Map<string, number>();
  for (const c of counts) for (const t of c.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const n = docs.length + 1;
  const vec = (c: Map<string, number>): Vec => {
    const w = new Map<string, number>();
    let sq = 0;
    for (const [t, f] of c) {
      const x = (1 + Math.log(f)) * Math.log(1 + n / (1 + (df.get(t) ?? 0)));
      w.set(t, x);
      sq += x * x;
    }
    return { w, norm: Math.sqrt(sq) };
  };
  return { probe: vec(termCounts(probe)), docs: counts.map(vec) };
}

export function vecCosine(a: Vec, b: Vec): { sim: number; shared: string[] } {
  if (!a.norm || !b.norm) return { sim: 0, shared: [] };
  let dot = 0;
  const contrib: [string, number][] = [];
  for (const [t, x] of a.w) {
    const y = b.w.get(t);
    if (y) {
      dot += x * y;
      contrib.push([t, x * y]);
    }
  }
  return { sim: dot / (a.norm * b.norm), shared: contrib.sort((p, q) => q[1] - p[1]).slice(0, 4).map(([t]) => t) };
}

/** Points added for description and meaning similarity (labels score up to ~15). */
const TEXT_WEIGHT = 8;
const MEANING_WEIGHT = 8;
/** Below this, description similarity is noise. */
const TEXT_FLOOR = 0.08;

type Ranked<T> = T & { score: number; why: string };

/**
 * Scores candidates on all three signals and returns them best first. `textOf` gives each
 * candidate's description; `embeddingOf` its stored embedding (empty if none).
 */
async function rank<T>(
  probe: Probe & { embedding?: number[] },
  cands: T[],
  labelsOf: (c: T) => Probe,
  textOf: (c: T) => string,
  embeddingOf: (c: T) => number[],
): Promise<Ranked<T>[]> {
  const probeText = [probe.sector, probe.modality, probe.indication, ...(probe.tags ?? []), probe.text].filter(Boolean).join(" ");
  const tv = tfidf(probeText, cands.map(textOf));
  return cands.map((c, i) => {
    const base = similarity(probe, labelsOf(c));
    const reasons = base.why === "general comparison" ? [] : [base.why];
    let score = base.score;
    const t = vecCosine(tv.probe, tv.docs[i]);
    if (t.sim >= TEXT_FLOOR && t.shared.length >= 2) {
      score += TEXT_WEIGHT * Math.min(1, t.sim / 0.4);
      reasons.push(`similar description (${t.shared.join(", ")})`);
    }
    const e = embeddingOf(c);
    if (probe.embedding?.length && e.length) {
      const cs = cosine(probe.embedding, e);
      const m = Math.max(0, Math.min(1, (cs - 0.35) / 0.45));
      if (m > 0.2) {
        score += MEANING_WEIGHT * m;
        reasons.push(`close in meaning (${Math.round(cs * 100)}% match)`);
      }
    }
    return { ...c, score, why: reasons.join("; ") || "general comparison" };
  }).sort((a, b) => b.score - a.score);
}

// ─── Profiles and embeddings ────────────────────────────────────────────────

const cut = (s: string | null | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").slice(0, n);

export const profileOf = {
  historical: (h: { companyName: string; sector: string | null; modality: string | null; indication: string | null; tags: string[]; digest: string | null }) =>
    [h.sector, h.modality, h.indication, h.tags.join(", "), cut(h.digest, 3000)].filter(Boolean).join("\n"),
  exemplar: (e: { title: string; sector: string | null; modality: string | null; indication: string | null; tags: string[]; memo: unknown }) => {
    const m = (e.memo ?? {}) as { company?: { oneLiner?: string }; executiveSummary?: string };
    return [e.sector, e.modality, e.indication, e.tags.join(", "), cut(m.company?.oneLiner, 300), cut(m.executiveSummary, 2500)].filter(Boolean).join("\n");
  },
  portfolio: (p: { sector: string; modality: string | null; indication: string | null; description: string }) =>
    [p.sector, p.modality, p.indication, cut(p.description, 3000)].filter(Boolean).join("\n"),
  deal: (d: { sector: string | null; modality: string | null; indication: string | null; tags: string[]; oneLiner?: string | null; researchDossier: string | null }) =>
    [d.sector, d.modality, d.indication, d.tags.join(", "), cut(d.oneLiner, 300), cut(d.researchDossier, 3000)].filter(Boolean).join("\n"),
};

/** Embeds a probe for a search, or returns [] (no provider, or the provider failed). */
export async function embedProbe(text: string): Promise<number[]> {
  const p = embeddingProvider();
  if (!p || !text.trim()) return [];
  try {
    return (await p.embed([text], "query"))[0] ?? [];
  } catch (err) {
    console.error("[retrieval] could not embed the search; matching without embeddings", err);
    return [];
  }
}

/**
 * Fills in missing or out-of-date embeddings on past deals, example memos, portfolio
 * companies and decided deals. Does nothing without a provider. Returns how many it made.
 */
export async function refreshEmbeddings(): Promise<number> {
  const p = embeddingProvider();
  if (!p) return 0;
  const [hist, ex, port, deals] = await Promise.all([
    db.historicalDeal.findMany({ where: { ingestStatus: "READY" }, select: { id: true, companyName: true, sector: true, modality: true, indication: true, tags: true, digest: true, embeddingKey: true } }),
    db.exemplar.findMany({ where: { active: true }, select: { id: true, title: true, sector: true, modality: true, indication: true, tags: true, memo: true, embeddingKey: true } }),
    db.portfolioCompany.findMany({ select: { id: true, sector: true, modality: true, indication: true, description: true, embeddingKey: true } }),
    db.deal.findMany({ where: { researchDossier: { not: null } }, select: { id: true, sector: true, modality: true, indication: true, tags: true, oneLiner: true, researchDossier: true, embeddingKey: true } }),
  ]);
  const jobs: { text: string; key: string; save: (v: number[], key: string) => Promise<unknown> }[] = [];
  const add = (text: string, current: string | null, save: (v: number[], key: string) => Promise<unknown>) => {
    const key = embeddingKey(p.model, text);
    if (text.trim() && key !== current) jobs.push({ text, key, save });
  };
  for (const h of hist) add(profileOf.historical(h), h.embeddingKey, (v, k) => db.historicalDeal.update({ where: { id: h.id }, data: { embedding: v, embeddingKey: k } }));
  for (const e of ex) add(profileOf.exemplar(e), e.embeddingKey, (v, k) => db.exemplar.update({ where: { id: e.id }, data: { embedding: v, embeddingKey: k } }));
  for (const c of port) add(profileOf.portfolio(c), c.embeddingKey, (v, k) => db.portfolioCompany.update({ where: { id: c.id }, data: { embedding: v, embeddingKey: k } }));
  for (const d of deals) add(profileOf.deal(d), d.embeddingKey, (v, k) => db.deal.update({ where: { id: d.id }, data: { embedding: v, embeddingKey: k } }));
  if (!jobs.length) return 0;
  const vectors = await p.embed(jobs.map((j) => j.text), "document");
  for (const [i, j] of jobs.entries()) if (vectors[i]?.length) await j.save(vectors[i], j.key);
  return jobs.length;
}

// ─── Precedents ─────────────────────────────────────────────────────────────

/** A live deal's final decision, in the archive's terms. */
function asHistoricalDecision(finalDecision: string, reachedDiligence: boolean): "INVESTED" | "PASSED_AFTER_DILIGENCE" | "PASSED_AT_SCREENING" | null {
  if (finalDecision === "INVESTED") return "INVESTED";
  if (finalDecision === "PASSED") return reachedDiligence ? "PASSED_AFTER_DILIGENCE" : "PASSED_AT_SCREENING";
  return null;
}

const GAIA_CALL: Record<string, string> = { REJECT: "decline", PENDING_INFO: "request more information", ADVANCE_TO_DILIGENCE: "advance to diligence" };

export async function findPrecedents(
  probe: Probe,
  opts: { excludeHistoricalId?: string; excludeDealId?: string; beforeYear?: number | null; maxHistorical?: number; maxExemplars?: number } = {},
): Promise<Precedents> {
  const [historical, exemplars, decided] = await Promise.all([
    db.historicalDeal.findMany({
      where: {
        ingestStatus: "READY",
        ...(opts.excludeHistoricalId ? { id: { not: opts.excludeHistoricalId } } : {}),
        // In backtests, only show what the firm had decided before the replayed deal.
        ...(opts.beforeYear ? { OR: [{ decisionYear: { lt: opts.beforeYear } }, { decisionYear: null }] } : {}),
      },
      select: {
        id: true, companyName: true, decisionYear: true, decision: true, decisionRationale: true, outcome: true,
        outcomeNotes: true, sector: true, modality: true, indication: true, stage: true, digest: true, tags: true, embedding: true,
      },
    }),
    db.exemplar.findMany({ where: { active: true } }),
    // Deals decided on this platform join the archive automatically. Backtests replay the past, so they skip them.
    opts.beforeYear
      ? Promise.resolve([])
      : db.deal.findMany({
          where: { finalDecision: { in: ["INVESTED", "PASSED"] }, ...(opts.excludeDealId ? { id: { not: opts.excludeDealId } } : {}) },
          select: {
            id: true, companyName: true, decidedAt: true, finalDecision: true, decisionNote: true, keyReason: true, outcome: true, outcomeNotes: true,
            sector: true, modality: true, indication: true, stage: true, tags: true, oneLiner: true, researchDossier: true, embedding: true, recommendation: true,
            analyses: { where: { status: "COMPLETE" }, select: { recommendation: true }, orderBy: { version: "desc" }, take: 1 },
            activities: { where: { type: "deal.status" }, select: { message: true }, take: 50 },
          },
        }),
  ]);
  const probeText = [probe.sector, probe.modality, probe.indication, ...(probe.tags ?? []), probe.text].filter(Boolean).join("\n");
  const embedding = await embedProbe(probeText);
  const p = { ...probe, embedding };

  const portfolio = opts.beforeYear
    ? []
    : await db.portfolioCompany.findMany({ select: { name: true, sector: true, modality: true, indication: true, outcome: true, description: true, embedding: true } });
  const rankedPortfolio = (await rank(p, portfolio, (c) => c, profileOf.portfolio, (c) => c.embedding))
    .filter((c) => c.score >= 4)
    .slice(0, 4);

  // Archive and decided deals are ranked together as one pool of precedents.
  const pool = [
    ...historical.map((h) => ({
      kind: "archive" as const, id: h.id, companyName: h.companyName, decisionYear: h.decisionYear, decision: h.decision, decisionRationale: h.decisionRationale,
      outcome: h.outcome, outcomeNotes: h.outcomeNotes, sector: h.sector, modality: h.modality, indication: h.indication, stage: h.stage, digest: h.digest,
      tags: h.tags, embedding: h.embedding, gaiaCall: null as string | null, text: profileOf.historical(h),
    })),
    ...decided.flatMap((d) => {
      const reachedDiligence = d.recommendation === "ADVANCE_TO_DILIGENCE" || d.activities.some((a) => /diligence/i.test(a.message));
      const decision = asHistoricalDecision(d.finalDecision!, reachedDiligence);
      if (!decision) return [];
      const call = d.analyses[0]?.recommendation;
      return [{
        kind: "deal" as const, id: d.id, companyName: d.companyName, decisionYear: d.decidedAt?.getFullYear() ?? null, decision,
        decisionRationale: d.decisionNote ?? d.keyReason ?? "(no rationale recorded)", outcome: d.outcome ?? "UNKNOWN", outcomeNotes: d.outcomeNotes,
        sector: d.sector, modality: d.modality, indication: d.indication, stage: d.stage, digest: d.researchDossier ? cut(d.researchDossier, 1500) : d.oneLiner,
        tags: d.tags, embedding: d.embedding, gaiaCall: call ? GAIA_CALL[call] ?? call : null, text: profileOf.deal(d),
      }];
    }),
  ];
  const rankedHist = (await rank(p, pool, (h) => h, (h) => h.text, (h) => h.embedding))
    .filter((h) => h.score >= 3)
    .slice(0, opts.maxHistorical ?? 6);

  const rankedEx = (await rank(p, exemplars, (e) => e, profileOf.exemplar, (e) => e.embedding))
    .filter((e) => e.score >= 3)
    .slice(0, opts.maxExemplars ?? 2);

  return {
    historical: rankedHist.map((h) => ({
      id: h.id, companyName: h.companyName, decisionYear: h.decisionYear, decision: h.decision, decisionRationale: h.decisionRationale,
      outcome: h.outcome, outcomeNotes: h.outcomeNotes, sector: h.sector, modality: h.modality, indication: h.indication,
      stage: h.stage, digest: h.digest, why: h.why, source: h.kind, gaiaCall: h.gaiaCall,
    })),
    portfolio: rankedPortfolio.map((c) => ({ name: c.name, outcome: c.outcome, why: c.why })),
    exemplars: rankedEx.map((e) => ({
      id: e.id, title: e.title, recommendation: e.recommendation, overallScore: e.overallScore,
      partnerCommentary: e.partnerCommentary, memo: e.memo, why: e.why,
    })),
  };
}

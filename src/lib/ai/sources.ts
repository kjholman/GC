/**
 * How reliable a web source is, judged by its domain. Used to tell the research
 * passes which sources to prefer, to report the mix of sources behind each
 * analysis, and to flag key claims that rest only on weak sources.
 *
 * Tier 1: primary and authoritative (regulators, registries, patent offices,
 *         peer-reviewed journals, securities filings, universities).
 * Tier 2: established trade and business press, and the company's own site
 *         (reliable for what the company says, not for whether it is true).
 * Tier 3: everything else (blogs, aggregators, press-release wires, forums).
 */
export type SourceTier = 1 | 2 | 3;

const TIER1 = [
  // Regulators and health agencies
  "fda.gov", "accessdata.fda.gov", "canada.ca", "hc-sc.gc.ca", "ema.europa.eu", "europa.eu", "nih.gov", "cdc.gov", "who.int", "cms.gov", "nice.org.uk", "cadth.ca", "cda-amc.ca",
  // Registries and literature databases
  "clinicaltrials.gov", "ncbi.nlm.nih.gov", "pubmed.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov", "clinicaltrialsregister.eu", "isrctn.com", "europepmc.org",
  // Patent offices
  "uspto.gov", "patents.google.com", "worldwide.espacenet.com", "epo.org", "wipo.int", "patentscope.wipo.int", "ic.gc.ca", "ised-isde.canada.ca",
  // Securities filings
  "sec.gov", "sedarplus.ca", "sedar.com",
  // Peer-reviewed publishers
  "nature.com", "science.org", "cell.com", "thelancet.com", "nejm.org", "jamanetwork.com", "bmj.com", "sciencedirect.com", "springer.com", "link.springer.com", "wiley.com",
  "onlinelibrary.wiley.com", "ahajournals.org", "ashpublications.org", "aacrjournals.org", "jci.org", "pnas.org", "plos.org", "journals.plos.org", "elifesciences.org",
  "academic.oup.com", "tandfonline.com", "frontiersin.org", "mdpi.com", "biorxiv.org", "medrxiv.org", "annualreviews.org", "acs.org", "pubs.acs.org", "rsc.org",
  // Grant and funding registries
  "reporter.nih.gov", "cihr-irsc.gc.ca", "nserc-crsng.gc.ca",
];

const TIER2 = [
  "reuters.com", "bloomberg.com", "wsj.com", "ft.com", "nytimes.com", "theglobeandmail.com", "cnbc.com", "forbes.com", "economist.com", "bnnbloomberg.ca", "financialpost.com",
  "statnews.com", "endpts.com", "fiercebiotech.com", "fiercepharma.com", "fiercemedtech.com", "biopharmadive.com", "medtechdive.com", "biospace.com", "evaluate.com",
  "biocentury.com", "pitchbook.com", "crunchbase.com", "cbinsights.com", "genengnews.com", "nature.com/biopharmdeal", "massdevice.com", "mobihealthnews.com",
  "medcitynews.com", "pharmaphorum.com", "scrip.citeline.com", "insights.citeline.com", "linkedin.com", "techcrunch.com", "betakit.com",
];

/** Low-quality or user-generated sites the web search never uses (WEB_RESEARCH_BLOCKED_DOMAINS replaces this list). */
export const DEFAULT_BLOCKED_DOMAINS = [
  "quora.com", "pinterest.com", "facebook.com", "instagram.com", "tiktok.com", "answers.com", "scribd.com", "coursehero.com", "chegg.com", "brainly.com", "slideshare.net",
];

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

const within = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** Tier of one URL; `companyDomain` (the company's own site) counts as tier 2. */
export function tierOf(url: string, companyDomain?: string | null): SourceTier {
  const host = hostOf(url);
  if (!host) return 3;
  if (TIER1.some((d) => within(host, d)) || /\.(gov|gc\.ca|edu|ac\.uk|gouv\.fr|europa\.eu)$/.test(host) || host.endsWith(".nhs.uk")) return 1;
  if (companyDomain && within(host, companyDomain.replace(/^www\./, ""))) return 2;
  if (TIER2.some((d) => within(host, d))) return 2;
  return 3;
}

export const TIER_LABEL: Record<SourceTier, string> = {
  1: "Primary (regulators, registries, journals, filings)",
  2: "Established press and the company's own site",
  3: "Other (blogs, wires, aggregators)",
};

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;
const clean = (u: string) => u.replace(/[.,;]+$/, "");

export type SourceQuality = {
  total: number;
  byTier: Record<"1" | "2" | "3", number>;
  /** Share of distinct sources that are tier 1 or 2. */
  reliableShare: number;
  /** Research areas whose sources are all tier 3. */
  weakAreas: string[];
  /** Key memo claims sourced to the web whose only URLs are tier 3. */
  weakClaims: { id: string; claim: string; url: string }[];
  /**
   * What each research area contributed: distinct sources found, how many of them the
   * final memo cites, and how many are tier 1 or 2. Shows which passes earn their cost.
   */
  byArea?: { label: string; sources: number; cited: number; reliable: number }[];
};

/** Summarises the reliability of the web sources behind an analysis. */
export function sourceQuality(
  areas: { label: string; text: string | null | undefined }[],
  evidence: { id: string; claim: string; sourceType: string; sourceRef: string }[],
  companyDomain?: string | null,
  /** The final memo as text, to find which sources it cites anywhere (ledger, tables, prose). */
  memoText?: string,
): SourceQuality {
  const all = new Set<string>();
  const weakAreas: string[] = [];
  const cited = new Set([...(memoText ?? "").matchAll(URL_RE), ...evidence.flatMap((e) => [...e.sourceRef.matchAll(URL_RE)])].map((m) => clean(m[0])));
  const byArea: NonNullable<SourceQuality["byArea"]> = [];
  for (const a of areas) {
    if (!a.text) continue;
    const urls = [...new Set([...a.text.matchAll(URL_RE)].map((m) => clean(m[0])))];
    urls.forEach((u) => all.add(u));
    if (urls.length >= 2 && urls.every((u) => tierOf(u, companyDomain) === 3)) weakAreas.push(a.label);
    byArea.push({ label: a.label, sources: urls.length, cited: urls.filter((u) => cited.has(u)).length, reliable: urls.filter((u) => tierOf(u, companyDomain) !== 3).length });
  }
  const byTier = { "1": 0, "2": 0, "3": 0 } as Record<"1" | "2" | "3", number>;
  for (const u of all) byTier[String(tierOf(u, companyDomain)) as "1" | "2" | "3"]++;
  const weakClaims = evidence
    .filter((e) => e.sourceType === "RESEARCH_BRIEF" || e.sourceType === "COMPETITOR_SWEEP")
    .flatMap((e) => {
      const urls = [...e.sourceRef.matchAll(URL_RE)].map((m) => clean(m[0]));
      return urls.length && urls.every((u) => tierOf(u, companyDomain) === 3) ? [{ id: e.id, claim: e.claim, url: urls[0] }] : [];
    });
  return { total: all.size, byTier, reliableShare: all.size ? (byTier["1"] + byTier["2"]) / all.size : 0, weakAreas, weakClaims, byArea };
}

/** Guidance on sources, added to every research prompt. */
export const SOURCE_GUIDANCE = `
## Source reliability
Prefer sources in this order, and say which kind each finding rests on:
1. Primary: regulators (FDA, Health Canada, EMA), registries (ClinicalTrials.gov), patent offices, peer-reviewed journals and PubMed, securities filings (SEC, SEDAR+), universities and government grant records.
2. Established trade and business press (Reuters, STAT, Endpoints, Fierce, BioCentury and similar), and the company's own website for what the company says about itself.
3. Anything else (blogs, press-release wires, aggregators): use only when nothing better exists, and label the finding as weakly sourced.
- A claim that decides the investment case (efficacy data, a trial result, a patent's status, a founder's track record, a competitor's outcome) must rest on a primary source where one exists. If you can only find it in tier 3 sources, say so plainly.
- Never treat a company press release, or an article that only repeats one, as independent confirmation of the company's claims.
`.trim();

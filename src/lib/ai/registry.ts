import "server-only";

/**
 * Registry data: structured facts fetched directly from public registries by code,
 * not found by the model's web search. Deterministic, citable and free.
 *
 * - ClinicalTrials.gov (API v2): the company's own registered trials, and the
 *   industry trials active in its lead indication (the clinical competition).
 * - openFDA: approved drug labels for the indication (the standard of care), or
 *   recent 510(k) clearances for devices.
 * - PubMed (NCBI E-utilities): papers naming the company, and recent reviews of
 *   the indication and modality.
 *
 * Only the company name, indication and modality are sent, never the documents.
 * Every item carries its registry URL, so the memo can cite it and the fact-check
 * can trace it. Each lookup is capped at 15 seconds; a registry that fails is
 * skipped and named. Set REGISTRY_LOOKUPS=false to switch this off.
 * On Azure, outbound HTTPS to clinicaltrials.gov, api.fda.gov and
 * eutils.ncbi.nlm.nih.gov must be allowed.
 */

const TIMEOUT_MS = 15_000;
const UA = "GAIA-analyst/1.0 (investment screening; contact via firm)";

export function registryEnabled() {
  return (process.env.REGISTRY_LOOKUPS ?? "true") !== "false";
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json", "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return {} as T; // openFDA answers 404 when nothing matches
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return (await res.json()) as T;
}

const q = encodeURIComponent;
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
/** Short search terms from a free-text field ("Solid tumours (HER2+ breast)" -> "Solid tumours"). */
const term = (s: string | null | undefined, words = 4) => clean(s).split(/[(;,/]/)[0].split(" ").slice(0, words).join(" ").trim();

// ─── ClinicalTrials.gov ─────────────────────────────────────────────────────

type CtStudy = {
  protocolSection?: {
    identificationModule?: { nctId?: string; briefTitle?: string };
    statusModule?: { overallStatus?: string; startDateStruct?: { date?: string }; primaryCompletionDateStruct?: { date?: string } };
    designModule?: { phases?: string[]; enrollmentInfo?: { count?: number } };
    sponsorCollaboratorsModule?: { leadSponsor?: { name?: string; class?: string } };
    conditionsModule?: { conditions?: string[] };
    armsInterventionsModule?: { interventions?: { name?: string }[] };
  };
  hasResults?: boolean;
};

function trialLine(s: CtStudy): string | null {
  const p = s.protocolSection;
  const id = p?.identificationModule?.nctId;
  if (!id) return null;
  const phase = (p?.designModule?.phases ?? []).filter((x) => x !== "NA").map((x) => x.replace("PHASE", "Phase ").replace("EARLY_", "Early ")).join("/") || "phase n/a";
  const status = (p?.statusModule?.overallStatus ?? "unknown").replaceAll("_", " ").toLowerCase();
  const n = p?.designModule?.enrollmentInfo?.count;
  return `- ${id}: ${clean(p?.identificationModule?.briefTitle)}. Sponsor: ${clean(p?.sponsorCollaboratorsModule?.leadSponsor?.name) || "n/a"}; ${phase}; ${status}${n ? `; ${n} participants` : ""}${p?.statusModule?.startDateStruct?.date ? `; started ${p.statusModule.startDateStruct.date}` : ""}${p?.statusModule?.primaryCompletionDateStruct?.date ? `; primary completion ${p.statusModule.primaryCompletionDateStruct.date}` : ""}${s.hasResults ? "; results posted" : ""}. Interventions: ${(p?.armsInterventionsModule?.interventions ?? []).map((i) => clean(i.name)).filter(Boolean).slice(0, 3).join(", ") || "n/a"}. https://clinicaltrials.gov/study/${id}`;
}

const CT = "https://clinicaltrials.gov/api/v2/studies";

async function companyTrials(company: string) {
  const r = await getJson<{ studies?: CtStudy[] }>(`${CT}?query.spons=${q(`"${company}"`)}&pageSize=20&sort=LastUpdatePostDate:desc`);
  return (r.studies ?? []).map(trialLine).filter(Boolean) as string[];
}

async function indicationTrials(indication: string) {
  const active = "RECRUITING,ACTIVE_NOT_RECRUITING,NOT_YET_RECRUITING,ENROLLING_BY_INVITATION";
  const r = await getJson<{ studies?: CtStudy[]; totalCount?: number }>(
    `${CT}?query.cond=${q(indication)}&filter.overallStatus=${active}&aggFilters=${q("funderType:industry")}&countTotal=true&pageSize=12&sort=LastUpdatePostDate:desc`,
  );
  return { total: r.totalCount ?? (r.studies ?? []).length, lines: (r.studies ?? []).map(trialLine).filter(Boolean) as string[] };
}

// ─── openFDA ────────────────────────────────────────────────────────────────

type Label = { openfda?: { brand_name?: string[]; generic_name?: string[]; manufacturer_name?: string[] }; set_id?: string; effective_time?: string };
type Clearance = { k_number?: string; device_name?: string; applicant?: string; decision_date?: string; product_code?: string };

async function approvedForIndication(indication: string) {
  const r = await getJson<{ results?: Label[] }>(`https://api.fda.gov/drug/label.json?search=${q(`indications_and_usage:"${indication}"`)}&limit=12`);
  const seen = new Set<string>();
  return (r.results ?? []).flatMap((l) => {
    const name = clean(l.openfda?.brand_name?.[0] ?? l.openfda?.generic_name?.[0]);
    if (!name || seen.has(name.toLowerCase()) || !l.set_id) return [];
    seen.add(name.toLowerCase());
    return [`- ${name}${l.openfda?.generic_name?.[0] ? ` (${clean(l.openfda.generic_name[0]).toLowerCase()})` : ""}, ${clean(l.openfda?.manufacturer_name?.[0]) || "manufacturer n/a"}. FDA label: https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=${l.set_id}`];
  });
}

async function deviceClearances(device: string) {
  const r = await getJson<{ results?: Clearance[] }>(`https://api.fda.gov/device/510k.json?search=${q(`device_name:"${device}"`)}&sort=decision_date:desc&limit=10`);
  return (r.results ?? []).flatMap((c) =>
    c.k_number ? [`- ${c.k_number}: ${clean(c.device_name)}, ${clean(c.applicant)}, cleared ${c.decision_date ?? "n/a"}. https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=${c.k_number}`] : [],
  );
}

// ─── PubMed ─────────────────────────────────────────────────────────────────

const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
type Summary = { result?: Record<string, { uid?: string; title?: string; fulljournalname?: string; source?: string; pubdate?: string; authors?: { name: string }[] }> & { uids?: string[] } };

async function pubmed(termText: string, max: number) {
  const s = await getJson<{ esearchresult?: { idlist?: string[]; count?: string } }>(`${EUTILS}/esearch.fcgi?db=pubmed&retmode=json&sort=pub_date&retmax=${max}&term=${q(termText)}`);
  const ids = s.esearchresult?.idlist ?? [];
  if (!ids.length) return { count: Number(s.esearchresult?.count ?? 0), lines: [] as string[] };
  const sum = await getJson<Summary>(`${EUTILS}/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(",")}`);
  const lines = ids.flatMap((id) => {
    const r = sum.result?.[id] as { title?: string; fulljournalname?: string; source?: string; pubdate?: string; authors?: { name: string }[] } | undefined;
    if (!r?.title) return [];
    const authors = (r.authors ?? []).slice(0, 3).map((a) => a.name).join(", ");
    return [`- ${clean(r.title)} ${authors ? `${authors}${(r.authors?.length ?? 0) > 3 ? " et al." : "."} ` : ""}${clean(r.fulljournalname ?? r.source)}, ${clean(r.pubdate)}. https://pubmed.ncbi.nlm.nih.gov/${id}/`];
  });
  return { count: Number(s.esearchresult?.count ?? lines.length), lines };
}

// ─── Assembly ───────────────────────────────────────────────────────────────

export type RegistryQuery = { companyName: string; sector: string | null; modality: string | null; indication: string | null };

/**
 * Looks the company and its field up in the registries. Returns a sourced block for
 * the research passes, the memo and the fact-check, or null if nothing was found.
 */
export async function registryLookup(d: RegistryQuery): Promise<{ text: string | null; failed: string[] }> {
  const company = clean(d.companyName).replace(/^Untitled:?\s*/i, "");
  const indication = term(d.indication, 5);
  const modality = term(d.modality, 3);
  const device = /device|diagnostic/i.test(`${d.sector} ${d.modality}`);
  const failed: string[] = [];
  // Which lookups failed, so a registry that did not answer is never reported as "none found".
  const down = new Set<string>();
  const soft = async <T,>(name: string, p: Promise<T>, empty: T, part = name): Promise<T> => {
    try {
      return await p;
    } catch (err) {
      console.warn(`[registry] ${name} lookup failed: ${err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)}`);
      failed.push(name);
      down.add(part);
      return empty;
    }
  };
  const unknown = (name: string) => `Could not be checked: ${name} did not respond this time. This is not evidence that nothing exists; check it directly.`;
  const none = { count: 0, lines: [] as string[] };
  // PubMed allows three requests a second without a key, so its two searches run in turn.
  const pubmedBoth = async () => {
    const papers = company ? await soft("PubMed", pubmed(`"${company}"[Affiliation] OR "${company}"[Title/Abstract]`, 8), none, "papers") : none;
    const reviews = indication ? await soft("PubMed", pubmed(`("${indication}"[Title/Abstract])${modality ? ` AND ("${modality}"[Title/Abstract])` : ""} AND review[Publication Type] AND ("last 3 years"[PDat])`, 5), none) : none;
    return { papers, reviews };
  };
  const [own, field, fda, { papers, reviews }] = await Promise.all([
    company ? soft("ClinicalTrials.gov", companyTrials(company), [] as string[], "own") : Promise.resolve([] as string[]),
    indication ? soft("ClinicalTrials.gov", indicationTrials(indication), { total: 0, lines: [] as string[] }, "field") : Promise.resolve({ total: 0, lines: [] as string[] }),
    device
      ? (modality || indication ? soft("openFDA", deviceClearances(modality || indication), [] as string[]) : Promise.resolve([] as string[]))
      : indication ? soft("openFDA", approvedForIndication(indication), [] as string[]) : Promise.resolve([] as string[]),
    pubmedBoth(),
  ]);
  const sections: string[] = [];
  sections.push(
    `### ClinicalTrials.gov: trials sponsored by ${company || "the company"}\n${own.length ? own.join("\n") : down.has("own") ? unknown("ClinicalTrials.gov") : `No registered trials found with "${company}" as sponsor. This is expected for a preclinical company; for one claiming clinical data, ask which registry the trial is on.`}`,
  );
  if (indication) {
    sections.push(
      `### ClinicalTrials.gov: active industry-sponsored trials in ${indication}\n${field.total ? `${field.total} active industry trial${field.total === 1 ? "" : "s"} in total; the most recently updated:\n${field.lines.join("\n")}` : down.has("field") ? unknown("ClinicalTrials.gov") : "None found."}`,
    );
  }
  if (fda.length || indication || modality) {
    sections.push(device
      ? `### FDA 510(k) clearances for similar devices (most recent first)\n${fda.length ? fda.join("\n") : down.has("openFDA") ? unknown("openFDA") : "None found for this device type."}`
      : `### FDA-approved drugs whose label covers ${indication} (standard of care)\n${fda.length ? fda.join("\n") : down.has("openFDA") ? unknown("openFDA") : "None found."}`);
  }
  sections.push(`### PubMed: papers naming ${company || "the company"}\n${papers.lines.length ? papers.lines.join("\n") : down.has("papers") ? unknown("PubMed") : "None found."}`);
  if (reviews.lines.length) sections.push(`### PubMed: recent reviews of ${[indication, modality].filter(Boolean).join(" and ")}\n${reviews.lines.join("\n")}`);
  const anything = own.length || field.lines.length || fda.length || papers.lines.length || reviews.lines.length;
  if (!anything && failed.length) return { text: null, failed: [...new Set(failed)] };
  return {
    text: `## Registry data (retrieved directly from the registries on ${new Date().toISOString().slice(0, 10)})\nPrimary-source facts looked up by GAIA, not by web search. Cite them by their URL.${failed.length ? ` Not available this time: ${[...new Set(failed)].join(", ")}.` : ""}\n\n${sections.join("\n\n")}`,
    failed: [...new Set(failed)],
  };
}

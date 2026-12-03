import "server-only";
import { db } from "../db";
import { tfidf, vecCosine } from "../training/retrieval";

/**
 * Passages from the firm's own documents, quoted in full.
 *
 * Every analysis already sees a short summary of each firm and portfolio document. The
 * detail behind a summary (a fund's exact mandate wording, an IC memo's reasoning, an LP
 * report's account of a portfolio company) is otherwise lost. Here each document's text
 * is split into passages and the ones most relevant to the deal, plus the ones on the
 * firm's strategy and criteria, are given word for word within a fixed budget.
 * Selection is by shared distinctive terms (TF-IDF), so it is deterministic: the same
 * deal always gets the same passages.
 */

const PASSAGE_CHARS = 1800;
/** What every deal should see: the firm's strategy, mandate and criteria. */
const STRATEGY_QUERY =
  "investment strategy mandate thesis focus criteria screening bar cheque size ownership target reserves follow-on return hurdle fund portfolio construction stage sectors geography exclusions conflicts governance board lessons learned";

export type Passage = { filename: string; part: number; parts: number; text: string };

/** Splits text on paragraph boundaries into passages of about PASSAGE_CHARS. */
export function splitPassages(text: string, size = PASSAGE_CHARS): string[] {
  const paras = text.replace(/\r/g, "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const p of paras) {
    // A single very long paragraph is cut on sentence boundaries.
    const pieces = p.length > size * 1.5 ? p.match(new RegExp(`[\\s\\S]{1,${size}}(?:[.!?](?=\\s)|$)`, "g")) ?? [p] : [p];
    for (const piece of pieces) {
      if (cur && cur.length + piece.length + 2 > size) {
        out.push(cur);
        cur = "";
      }
      cur = cur ? `${cur}\n\n${piece.trim()}` : piece.trim();
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * The passages most relevant to `query` (the deal) and to the firm's strategy, up to
 * `budgetChars`, in document order. Short documents' text is usually covered by their
 * summary, so only documents with more text than a passage are split.
 */
export async function firmPassages(query: string | null, budgetChars: number): Promise<Passage[]> {
  if (budgetChars < PASSAGE_CHARS / 2) return [];
  const files = await db.knowledgeFile.findMany({
    where: { scope: { in: ["FIRM", "PORTFOLIO"] }, status: "READY", extractedText: { not: null } },
    orderBy: { createdAt: "asc" },
    select: { id: true, filename: true, extractedText: true },
  });
  const all = files.flatMap((f) => {
    const parts = splitPassages(f.extractedText ?? "");
    return parts.length > 1 ? parts.map((text, i) => ({ fileId: f.id, filename: f.filename, part: i + 1, parts: parts.length, text })) : [];
  });
  if (!all.length) return [];
  const texts = all.map((p) => p.text);
  const deal = query ? tfidf(query, texts) : null;
  const strategy = tfidf(STRATEGY_QUERY, texts);
  const scored = all.map((p, i) => ({ p, i, s: (deal ? vecCosine(deal.probe, deal.docs[i]).sim : 0) + 0.5 * vecCosine(strategy.probe, strategy.docs[i]).sim }));
  const chosen: typeof scored = [];
  let used = 0;
  for (const x of [...scored].filter((x) => x.s > 0.02).sort((a, b) => b.s - a.s || a.i - b.i)) {
    if (used + x.p.text.length > budgetChars) continue;
    chosen.push(x);
    used += x.p.text.length;
  }
  return chosen.sort((a, b) => a.i - b.i).map(({ p }) => ({ filename: p.filename, part: p.part, parts: p.parts, text: p.text }));
}

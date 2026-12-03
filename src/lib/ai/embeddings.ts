import "server-only";
import { createHash } from "node:crypto";

/**
 * Embeddings for retrieval by meaning (optional).
 *
 * Off unless VOYAGE_API_KEY is set. Voyage AI is the embedding provider Anthropic
 * recommends; turning it on sends short company profiles (sector, modality,
 * indication, themes and the AI-written summary, never the documents themselves)
 * to Voyage to be turned into vectors. That is a second data processor besides
 * Anthropic, so it is a decision for the firm, not a default.
 *
 * Without it, retrieval still matches by meaning on the summaries' text (TF-IDF
 * with life-science synonyms, in src/lib/training/retrieval.ts) as well as on
 * labels, entirely inside GAIA's own database.
 *
 * Vectors are stored on each record (Float[] in PostgreSQL) and compared in the
 * app. At the firm's scale (hundreds to a few thousand records) that takes
 * milliseconds; with tens of thousands, move them to pgvector, which Azure
 * Database for PostgreSQL supports.
 */

export type EmbeddingProvider = { model: string; embed: (texts: string[], kind: "document" | "query") => Promise<number[][]> };

export function embeddingProvider(): EmbeddingProvider | null {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) return null;
  const model = process.env.EMBEDDING_MODEL || "voyage-3.5";
  const base = (process.env.VOYAGE_BASE_URL || "https://api.voyageai.com").replace(/\/$/, "");
  return {
    model,
    embed: async (texts, kind) => {
      const out: number[][] = [];
      // The API takes up to 1,000 inputs per request; 64 keeps each request small.
      for (let i = 0; i < texts.length; i += 64) {
        const res = await fetch(`${base}/v1/embeddings`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body: JSON.stringify({ input: texts.slice(i, i + 64).map((t) => t.slice(0, 12_000)), model, input_type: kind }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`Embedding request failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
        const body = (await res.json()) as { data: { embedding: number[]; index: number }[] };
        for (const d of [...body.data].sort((a, b) => a.index - b.index)) out.push(d.embedding);
      }
      return out;
    },
  };
}

/** Identifies the text and model an embedding was made from, so it is redone only when either changes. */
export function embeddingKey(model: string, text: string) {
  return `${model}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

export function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

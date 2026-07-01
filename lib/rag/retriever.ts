import { readFile } from "node:fs/promises";
import { config, INDEX_PATH } from "../config";
import { embedOne } from "../openai";
import type { IndexFile, IndexedTurn, RetrievedSource } from "../types";

/**
 * In-memory vector retriever over the precomputed index.
 *
 * At demo scale a JSON file + linear cosine scan is more than enough. The public
 * surface (`retrieve`) is intentionally storage-agnostic: swapping this for
 * pgvector / Qdrant / a sharded ANN index is a change here only, not at any
 * call site. That is the "same interfaces at 10^3 and 10^9 messages" principle.
 */
let indexPromise: Promise<IndexFile> | null = null;

function loadIndex(): Promise<IndexFile> {
  if (!indexPromise) {
    indexPromise = readFile(INDEX_PATH, "utf8")
      .then((raw) => JSON.parse(raw) as IndexFile)
      .catch((err) => {
        indexPromise = null;
        throw new Error(
          `Could not load ${INDEX_PATH}. Run \`bun run ingest\` first. (${err.message})`,
        );
      });
  }
  return indexPromise;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Retrieve the most relevant historical turns for a query string. */
export async function retrieve(query: string): Promise<RetrievedSource[]> {
  const index = await loadIndex();
  const queryVec = await embedOne(query);

  const scored = index.turns.map((t: IndexedTurn) => ({
    turn: t,
    score: cosine(queryVec, t.embedding),
  }));
  scored.sort((x, y) => y.score - x.score);

  return scored
    .filter((s) => s.score >= config.retrievalMinScore)
    .slice(0, config.retrievalTopK)
    .map((s, i) => ({
      label: `S${i + 1}`,
      id: s.turn.id,
      threadId: s.turn.threadId,
      subject: s.turn.subject,
      question: s.turn.question,
      answer: s.turn.answer,
      score: Number(s.score.toFixed(4)),
    }));
}

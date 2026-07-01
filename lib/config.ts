/**
 * Centralized runtime configuration. Everything model-related is read from env
 * with sensible defaults so the same code runs in the demo and in production
 * (only the values change, not the wiring).
 */
export const config = {
  embeddingModel: process.env.OPENAI_EMBEDDING_MODEL ?? "text-embedding-3-small",
  generationModel: process.env.OPENAI_GENERATION_MODEL ?? "gpt-4o-mini",
  judgeModel: process.env.OPENAI_JUDGE_MODEL ?? "gpt-4o-mini",
  embeddingDimensions: Number(process.env.OPENAI_EMBEDDING_DIMENSIONS ?? 512),

  /** How many past turns to retrieve as grounding evidence per request. */
  retrievalTopK: 5,
  /** Minimum cosine similarity for a retrieved turn to be considered relevant. */
  retrievalMinScore: 0.2,
  /**
   * Minimum groundedness (cosine between the draft and the retrieved evidence)
   * required by the deterministic half of the validation gate.
   */
  groundednessThreshold: 0.35,
} as const;

/** Location of the precomputed embedding index produced by `bun run ingest`. */
export const INDEX_PATH = "data/index.json";

import OpenAI from "openai";
import { config } from "./config";

/**
 * Single shared OpenAI client. Provider access is centralized here so the rest
 * of the codebase never imports the SDK directly — swapping providers or adding
 * retries/telemetry later is a one-file change.
 */
let client: OpenAI | null = null;

export function openai(): OpenAI {
  if (!client) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set. Copy .env.example to .env.local and add your key.",
      );
    }
    client = new OpenAI({ apiKey });
  }
  return client;
}

/** Embed a batch of texts into fixed-dimension vectors. */
export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const res = await openai().embeddings.create({
    model: config.embeddingModel,
    input: texts,
    dimensions: config.embeddingDimensions,
  });
  return res.data.map((d) => d.embedding);
}

/** Embed a single text into a vector. */
export async function embedOne(text: string): Promise<number[]> {
  const [vec] = await embedBatch([text]);
  return vec;
}

/**
 * Offline ingestion (the "write path"). Run with `bun run ingest`.
 *
 * conversations.json (raw threads) -> cleaned, turn-level Q->A documents
 * -> OpenAI embeddings -> data/index.json (the retrievable knowledge index).
 *
 * This deliberately mirrors the offline/online split from PLAN.md: it runs
 * ahead of time so the request path only ever does a cheap read + cosine search.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { cleanEmailText } from "../lib/ingest/clean";
import { embedBatch } from "../lib/openai";
import { config, INDEX_PATH } from "../lib/config";
import type { IndexFile, IndexedTurn, TurnDoc } from "../lib/types";

interface RawMessage {
  role: "customer" | "agent";
  from: string;
  to: string;
  date: string;
  text: string;
}
interface RawThread {
  threadId: string;
  subject: string;
  customer: string;
  message_count: number;
  messages: RawMessage[];
}

const MAX_FIELD_CHARS = 4000; // keep well under the embedding token limit
const EMBED_BATCH_SIZE = 96;
const MIN_ANSWER_CHARS = 20;

/** Build turn docs by anchoring on each agent message and pairing it with the
 * preceding customer message (the question it answered). The agent answer is the
 * grounding evidence; the question gives it retrievable context. */
function buildTurns(threads: RawThread[]): TurnDoc[] {
  const turns: TurnDoc[] = [];
  threads.forEach((thread, ti) => {
    const msgs = thread.messages ?? [];
    for (let mi = 0; mi < msgs.length; mi++) {
      const msg = msgs[mi];
      if (msg.role !== "agent") continue;

      const answer = cleanEmailText(msg.text).slice(0, MAX_FIELD_CHARS);
      if (answer.length < MIN_ANSWER_CHARS) continue;

      // Nearest preceding customer message = the question this answer addresses.
      let question = "";
      for (let j = mi - 1; j >= 0; j--) {
        if (msgs[j].role === "customer") {
          question = cleanEmailText(msgs[j].text).slice(0, MAX_FIELD_CHARS);
          if (question.length > 0) break;
        }
      }
      if (!question) question = thread.subject ?? "";

      turns.push({
        id: `T${ti}#m${mi}`,
        threadId: thread.threadId,
        subject: thread.subject ?? "",
        question,
        answer,
      });
    }
  });
  return turns;
}

/** Text we actually embed: subject + question + answer, so retrieval can match
 * on the question OR on the answer content. */
function embeddingText(t: TurnDoc): string {
  return `Subject: ${t.subject}\n\nCustomer: ${t.question}\n\nAgent: ${t.answer}`;
}

async function main() {
  console.log("Reading conversations.json ...");
  const raw = await readFile("conversations.json", "utf8");
  const threads = JSON.parse(raw) as RawThread[];
  console.log(`Loaded ${threads.length} threads.`);

  const turns = buildTurns(threads);
  console.log(`Built ${turns.length} turn-level documents (after cleaning).`);

  const indexed: IndexedTurn[] = [];
  for (let i = 0; i < turns.length; i += EMBED_BATCH_SIZE) {
    const batch = turns.slice(i, i + EMBED_BATCH_SIZE);
    const embeddings = await embedBatch(batch.map(embeddingText));
    batch.forEach((t, k) => indexed.push({ ...t, embedding: embeddings[k] }));
    console.log(`Embedded ${Math.min(i + batch.length, turns.length)}/${turns.length}`);
  }

  const indexFile: IndexFile = {
    version: 1,
    embeddingModel: config.embeddingModel,
    embeddingDimensions: config.embeddingDimensions,
    builtAt: new Date().toISOString(),
    turns: indexed,
  };

  await mkdir(dirname(INDEX_PATH), { recursive: true });
  await writeFile(INDEX_PATH, JSON.stringify(indexFile));
  console.log(`Wrote ${indexed.length} vectors to ${INDEX_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

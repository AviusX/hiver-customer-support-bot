# Hiver Support Bot — Grounded RAG Response Engine

A prototype LLM customer-support engine that takes a conversation history and drafts
the next support reply, **grounded** in a dataset of past support conversations
(`conversations.json`) via retrieval-augmented generation (RAG). Every draft passes
through a **validation gate** (deterministic checks + an independent LLM-as-judge)
before it is shown. The reply is streamed live to a minimal chat UI, alongside the
retrieved sources and the validation verdict.

---

## Prerequisites

- [Bun](https://bun.sh) (this repo uses `bun.lock`)
- An OpenAI API key

## Setup & run

```bash
# 1. Install dependencies
bun install

# 2. Configure your OpenAI key
cp .env.example .env.local      # then edit OPENAI_API_KEY

# 3. Build the embedding index from conversations.json (one-time, ~20s)
bun run ingest

# 4. Start the app
bun run dev
```

Open **http://localhost:3000** and press **Send** (a sample question is pre-filled).

> `data/index.json` is produced by step 3. Re-run `bun run ingest` only if you
> change the dataset or the cleaning/chunking logic.

Optional checks: `bun run lint` and `bunx tsc --noEmit`.

---

## How it works

```
conversations.json ──(bun run ingest)──▶ data/index.json        [OFFLINE / write path]
                     clean → chunk → embed

Browser chat UI ──POST /api/generate──▶ retrieve → generate(stream) → validate   [ONLINE / read path]
        ▲                                                        │
        └──────────────── SSE (tokens · sources · verdict) ──────┘
```

- **Ingest (offline):** strips email quote-chains / CSAT footers / signatures, splits
  each thread into turn-level `question → answer` pairs, embeds them, and writes the
  vector index to `data/index.json`.
- **Serve (per request):** embeds the latest customer message, retrieves the top-k
  most similar past turns (cosine similarity), generates a cited reply (streamed),
  validates it, and — if validation fails — regenerates once, then falls back to a
  safe "route to a specialist" template.

## Configuration

Everything is env-driven (see `.env.example`, defaults in `lib/config.ts`):

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | — | **required** |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | ingest + query + groundedness |
| `OPENAI_GENERATION_MODEL` | `gpt-4o-mini` | reply generation |
| `OPENAI_JUDGE_MODEL` | `gpt-4o-mini` | LLM-as-judge validation |
| `OPENAI_EMBEDDING_DIMENSIONS` | `512` | truncated embedding size |

## Project structure

```
app/
  page.tsx              Minimal streaming chat UI
  api/generate/route.ts POST endpoint: orchestrates retrieve → stream → validate (SSE)
lib/
  config.ts             Models + thresholds
  openai.ts             OpenAI client + embedding helpers
  types.ts              Shared types (turns, sources, verdict, stream events)
  ingest/clean.ts       Email quote/footer/signature stripping
  rag/retriever.ts      Load index, embed query, cosine top-k
  rag/generate.ts       Grounded prompt + streaming chat completion
  rag/validate.ts       Deterministic checks + LLM-as-judge
scripts/ingest.ts       Offline index builder (bun run ingest)
data/index.json         Precomputed embedding index (generated)
PLAN.md                 Full production architecture & design rationale
```

## Scope & trade-offs

This prototype implements the **critical spine** — retrieve → grounded generation
(streamed) → validation — deliberately deferring production concerns to keep it
simple and reviewable. Intentionally **out of scope** (each is a documented seam in
`PLAN.md`, additive rather than a rewrite): PII detection/redaction, human-in-the-loop
review, a distilled knowledge-base tier, hybrid/BM25 + reranking retrieval, model
fine-tuning, and a production vector database. At demo scale, an in-memory cosine scan
over a JSON index sits behind a small `retrieve()` interface, so scaling to millions of
threads is a swap to pgvector/Qdrant with no change to the generator, validator, or API.

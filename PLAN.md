# LLM-Based Customer Support Response Engine — Architecture & Design

Status: Design proposal (no implementation in this pass)
Scope: Generic support-conversation engine, validated against the shape of a real sample dataset (`~/Downloads/conversations.json`, 251 threads / 1,093 messages, Gmail-style export)

---

## 1. Problem Recap & Observed Data Shape

**Input:** a list of conversation messages (customer/agent turns with sender, timestamp, subject, body).
**Output:** a new AI-drafted support response.

**Non-negotiable constraints:**

1. **Groundedness** — the answer must be traceable to the support knowledge encoded in historical data, not invented.
2. **Scale** — must work at 251 threads today and be architected for billions of messages tomorrow without redesign.
3. **Continuous learning** — quality should compound as more resolved conversations accumulate.
4. **Guardrails** — every response passes a verification gate before it reaches a customer or agent.

I inspected the sample dataset's structure (read-only, no processing beyond this) to ground the design in reality rather than a purely hypothetical schema. Findings that materially affect the design:

| Observation | Implication for architecture |
|---|---|
| Each `messages[]` entry (`role: customer\|agent`, `from`, `to`, `date`, `text`) contains the **full raw email**, including the entire quoted reply chain below the new content (Gmail "on ... wrote:" trailers) | Ingestion **must** do quote-chain stripping/deduplication, or every downstream chunk/embedding is 5-10x inflated with duplicate text |
| Agent replies embed CSAT survey links/footers (`How satisfied are you...`, feedback token URLs) and signatures (`Support Advisor \| Hiver Support`) | Needs signature/boilerplate stripping + PII/URL redaction before indexing or the model learns to hallucinate feedback links into new answers |
| `message_count` ranges 1→29 per thread (avg 4.35), text length ranges up to 93KB per message | Chunking must be **turn-aware AND length-aware**; can't assume one message = one chunk |
| `customer` is an email address; `from`/`to` are raw email headers | PII is present at multiple levels (body text, headers) — must be handled as a first-class pipeline stage, not an afterthought |
| No explicit "resolution" or "CSAT score" field, only free text | Resolution/outcome labeling must be **derived** (last-agent-message heuristic, embedded satisfaction score in footer, or an LLM labeling pass) rather than assumed to exist as ground truth |
| No product/category/tag metadata | Categorization (intent, product area, sentiment, priority) must be **generated at ingestion time** via a cheap classifier, since we can't rely on the source system providing it |

This tells us the real bottleneck in most support-bot projects isn't the LLM — it's **ingestion/normalization quality**, since raw support exports are messy, redundant, and unlabeled. The architecture below treats ingestion as a first-class subsystem, not a glorified `for` loop.

---

## 2. Design Principles

1. **Separate "knowing" from "saying."** Retrieval/knowledge layers decide *what is true*; the generator only decides *how to phrase it*. The generator is never allowed to be the sole source of a factual claim.
2. **Two knowledge tiers, not one.** Raw historical threads (episodic memory) are noisy and voluminous; they're good for tone/style and precedent but bad for "the answer." A **distilled knowledge base** (KB articles, resolved-issue macros, policies) extracted from clusters of threads is the primary factual source. Retrieval hits both tiers, weighted differently.
3. **Guardrails are a pipeline stage with veto power, not a linter.** The validator can reject, force-regenerate, downgrade to a template, or escalate to a human. It is on the critical path, not a post-hoc audit.
4. **Everything is versioned and replayable.** Embedding model version, index version, prompt version, guardrail version, and the exact retrieved context for every generated response are logged so behavior is debuggable and reproducible — required for both trust and continuous learning.
5. **Design for 10⁹ messages, deploy for 10³.** Same interfaces and data model at demo scale and production scale; only the backing implementation (single Postgres+pgvector vs. sharded vector DB) changes. No architecture rewrite between the two.
6. **Cheap models gate expensive models.** Cascading model tiers (classifiers → small LLM → large LLM → validator LLM) control cost/latency instead of always invoking the biggest model for every step.

---

## 3. End-to-End Architecture

```mermaid
flowchart TB
    subgraph SRC["Sources"]
        A1[Support mailbox / helpdesk exports]
        A2[Live ticket stream - Zendesk/Gmail/Intercom webhook]
        A3[Agent feedback - edits, ratings, escalations]
    end

    subgraph ING["Ingestion & Preprocessing"]
        B1[Parse & normalize<br/>thread/message schema]
        B2[Quote-chain dedup<br/>signature/footer strip]
        B3[PII detection & redaction]
        B4[Language detect / dedup / spam filter]
        B5[Turn-aware chunking]
        B6[Auto-labeling: intent, product,<br/>sentiment, resolution status]
        B1 --> B2 --> B3 --> B4 --> B5 --> B6
    end

    subgraph STORE["Storage Layers"]
        C1[(Raw Lake<br/>immutable, PII-tagged)]
        C2[(Cleaned/Chunked Store<br/>Postgres / object store)]
        C3[(Vector Index<br/>chunk + KB embeddings)]
        C4[(Metadata/Feature Store<br/>labels, entities, outcomes)]
        C5[(Distilled Knowledge Base<br/>macros, policies, FAQs)]
    end

    subgraph DIST["Distillation (batch, async)"]
        D1[Cluster resolved threads<br/>by intent/embedding]
        D2[LLM summarization -><br/>candidate KB articles]
        D3[Human/automated review<br/>-> approved KB]
        D1 --> D2 --> D3
    end

    subgraph SERVE["Online Serving Path (per request)"]
        E0[Incoming conversation]
        E1[Query understanding:<br/>intent, entities, rewrite]
        E2[Hybrid Retrieval:<br/>BM25 + vector + metadata filter]
        E3[Rerank<br/>cross-encoder]
        E4[Context assembly +<br/>few-shot exemplar selection]
        E5[Prompt construction]
        E6[LLM Generation<br/>w/ inline citations]
        E7{Guardrail /<br/>Validation Layer}
        E8[Return response]
        E9[Template fallback /<br/>safe deflection]
        E10[Human-in-the-loop queue]
        E0 --> E1 --> E2 --> E3 --> E4 --> E5 --> E6 --> E7
        E7 -->|pass| E8
        E7 -->|regenerate 1-2x| E5
        E7 -->|low confidence| E9
        E7 -->|policy/risk hit| E10
    end

    subgraph LEARN["Continuous Learning"]
        F1[Feedback capture:<br/>CSAT, agent edits, outcomes]
        F2[Eval harness:<br/>golden set + LLM-judge + human sample]
        F3[Drift monitors:<br/>retrieval quality, topic drift]
        F4[Periodic fine-tune/distill:<br/>SFT, preference tuning, reranker/embedder retrain]
        F1 --> F2 --> F4
        F3 --> F4
    end

    A1 --> B1
    A2 --> B1
    B6 --> C1
    B6 --> C2
    B6 --> C4
    C2 --> C3
    C2 --> D1
    D3 --> C5
    C5 --> C3
    C2 --> E2
    C3 --> E2
    C4 --> E2
    C5 --> E2
    E8 --> A3
    E10 --> A3
    A3 --> F1
    E6 --> F2
    F4 -.-> C3
    F4 -.-> E6
    F4 -.-> E2
```

**Two clocks in this system:**
- **Online path** (top-right, `SERVE`): sub-5s, per-request, read-only against indices.
- **Offline path** (`ING`, `DIST`, `LEARN`): minutes-to-weeks cadence, write path that updates indices, KB, and models. The online path never blocks on the offline path — it always reads the last committed index version.

---

## 4. Data Ingestion & Preprocessing Pipeline

### 4.1 Canonical schema (normalize everything to this, regardless of source connector)

```json
{
  "thread_id": "string",
  "source": "gmail_export | zendesk | intercom | ...",
  "subject": "string",
  "customer_id": "hashed/pseudonymous id",
  "created_at": "ISO-8601",
  "messages": [
    {
      "message_id": "string",
      "thread_id": "string",
      "role": "customer | agent | system",
      "agent_id": "string | null",
      "timestamp": "ISO-8601",
      "raw_text": "string (original, PII-tagged, access-controlled)",
      "clean_text": "string (quote-stripped, signature-stripped, redacted)",
      "language": "ISO 639-1",
      "pii_spans": [{"type": "EMAIL|PHONE|NAME|ADDR", "start": 0, "end": 10}],
      "embedding_ref": "vector id"
    }
  ],
  "labels": {
    "intent": "billing|technical|renewal|...",
    "product_area": "string",
    "sentiment_trajectory": ["neutral", "frustrated", "resolved"],
    "resolution_status": "resolved|unresolved|escalated|unknown",
    "csat": "int|null",
    "resolved_by_agent_id": "string|null"
  },
  "provenance": {"ingested_at": "...", "pipeline_version": "..."}
}
```

Keeping `raw_text` and `clean_text` separate (rather than destructively overwriting) matters for compliance/audit and lets us re-derive `clean_text` if the cleaning logic improves later without re-fetching from source.

### 4.2 Pipeline stages

**1. Parse & normalize.** Connector-specific adapters (mailbox export, Zendesk API, Intercom webhook, live agent-desk plugin) all map into the canonical schema above. This isolates the rest of the system from source format churn — new source = new adapter, zero downstream change.

**2. Quote-chain deduplication.** This is the single highest-leverage cleaning step given the observed data: agent replies re-quote the entire prior thread. Approach:
   - Use a quote-fence heuristic first (lines starting with `>`, `On ... wrote:`, `-----Original Message-----`) via a library like `email-reply-parser` / `talon` (Mailgun's OSS quote-stripper), which handles ~90% of cases cheaply.
   - For the remainder, use near-duplicate detection (shingling + MinHash/SimHash) between a message's text and the concatenation of prior messages in the same thread; strip the overlapping suffix.
   - Keep a `clean_text` that is *only the net-new content of that turn*. This alone can cut token volume 3-8x based on the sample data's text-length distribution (median 2.3KB/message including quotes).

**3. Signature & boilerplate stripping.** Regex + a small classifier (fastText or a fine-tuned tiny BERT) trained to detect "footer-like" lines: signatures, CSAT survey links (`How satisfied are you with our service?`), auto-generated legal disclaimers. These must not leak into embeddings (or the model will start proposing to insert feedback surveys into fresh answers) or into few-shot exemplars.

**4. PII detection & redaction.** Two-tier:
   - Deterministic: regex/NER for emails, phone numbers, credit-card-like patterns, addresses (e.g. Microsoft Presidio, AWS Comprehend PII, or a self-hosted spaCy NER + regex stack).
   - Contextual: a lightweight LLM pass on ambiguous spans (names in free text) for higher recall, run only on a sample or on flagged content to control cost.
   - Redacted tokens (`[CUSTOMER_NAME]`, `[EMAIL]`) replace PII in `clean_text` used for embeddings/training; `raw_text` is retained in a restricted-access store for legal/audit needs with its own retention policy (see §9.3).

**5. Language detection, dedup, spam/noise filtering.** `fastText lid.176` for language ID (route non-English content to language-specific pipelines or translate-then-process). Exact/near-dup thread detection (SimHash on subject+first message) removes bounce-backs, auto-replies, and duplicate tickets that would otherwise bias the KB toward over-represented boilerplate.

**6. Turn-aware, length-aware chunking.** Chunking strategy directly affects both retrieval quality and cost:
   - **Primary chunk unit = one customer-agent exchange pair** (a "turn"), not a fixed token window — this preserves the Q→A semantic unit, which is what we actually want to retrieve ("when a customer asked X, the agent said Y").
   - For long single messages (the dataset has up to 93KB messages, i.e. giant threads pasted in), apply recursive/semantic chunking (split on paragraph boundaries, target ~300-500 tokens/chunk with ~15% overlap) inside the turn.
   - Each chunk retains parent pointers (`thread_id`, `message_id`, position) so a retrieved chunk can be **expanded to full turn or full thread context** at generation time if needed ("small-to-big" retrieval).
   - Whole-thread summaries (see Knowledge tier 2, §5.2) are chunked separately as their own document type.

**7. Auto-labeling.** Since the source data has no intent/category/resolution metadata, generate it at ingestion:
   - Cheap multi-label classifier (distilled/fine-tuned small model, e.g. a fine-tuned DeBERTa or a distilled LLM) for intent/product-area/sentiment — runs on 100% of data, cheap.
   - Resolution-status heuristic + LLM verification: last-agent-message + no further customer reply within N days ⇒ candidate "resolved"; extract CSAT from footer link text/score parameter when present (the sample data embeds a `score=-1/0/1` in feedback URLs — a concrete, minable signal); LLM double-checks a sample for calibration.
   - These labels become **metadata filters** at retrieval time (§5) and **stratification keys** for the eval harness and distillation clustering (§8).

### 4.3 Storage tiers

- **Raw Lake** (object storage, e.g. S3/GCS, partitioned by ingestion date): immutable, append-only, includes PII, restricted access, source of truth for reprocessing when pipeline logic changes.
- **Cleaned/Chunked Store** (Postgres or a document store): `clean_text`, chunk boundaries, labels — the operational dataset the rest of the system reads from.
- **Metadata/Feature Store**: labels, entities, aggregated stats — queried for filtering and for the eval/monitoring dashboards.
- **Vector Index**: embeddings of chunks + KB articles (§5).
- **Distilled Knowledge Base**: curated macros/FAQs/policy docs (§5.2, §7).

Batch vs. stream: at demo scale everything is batch (a nightly/on-demand job). At production scale, ingestion becomes a **streaming pipeline** (Kafka/Kinesis → stream processor → same stages as above, applied per-message) so new tickets are searchable within minutes, with a periodic batch job for reprocessing/backfill and heavier distillation work that doesn't fit a stream processor's latency budget.

---

## 5. Knowledge Representation & Retrieval

### 5.1 Why two knowledge tiers

A pure "embed every historical message, retrieve top-k, stuff into prompt" RAG design is the default junior approach and it **fails at scale and on groundedness** for support data specifically, because:
- Historical threads are conversational and context-dependent — a chunk out of context ("Yes, that should work") is not a usable fact.
- The same question gets answered slightly differently by different agents over time; naive retrieval surfaces stale or contradicted answers.
- At billions of messages, top-k similarity search increasingly returns *plausible-looking but wrong* neighbors (the "needle in a haystack of near-duplicates" problem).

So the design uses two complementary tiers:

**Tier 1 — Episodic / Precedent Retrieval (raw, high-recall, for tone + few-shot + edge cases).**
Chunks from tier-4 preprocessing (turns/threads), embedded and indexed as-is. Used for:
- Few-shot exemplar selection (show the generator *how* similar tickets were phrased/resolved).
- Long-tail/novel questions not yet covered by a distilled KB article.
- Style/tone grounding per brand voice, per support tier, per language.

**Tier 2 — Distilled Knowledge Base (curated, high-precision, the primary factual source).**
Built offline (§6) by clustering resolved threads by topic/intent and using an LLM to synthesize canonical KB articles ("How to handle renewal quote requests," "Steps for account reactivation after trial expiry" — directly mirroring the sample data's actual recurring topics like trial-expiry and renewal). Each KB article stores:
- The canonical answer/procedure.
- Source thread IDs it was distilled from (provenance for the guardrail layer).
- A confidence/support-count score (how many corroborating threads, how consistent were their resolutions).
- Human review status (draft / approved / deprecated) — see §6.3.

Retrieval queries **both tiers**; the generator is instructed to prefer Tier 2 for factual claims and use Tier 1 only for phrasing/tone/context, and the guardrail layer weights Tier 2 evidence more heavily when scoring groundedness.

### 5.2 Embeddings & vector store

| Decision | Choice | Why | Alternative considered |
|---|---|---|---|
| Embedding model | A modern general-purpose embedding model (e.g. OpenAI `text-embedding-3-large`, or a self-hosted `bge-large-en-v1.5` / `e5-mistral-7b-instruct`-class model) | Strong retrieval benchmarks (MTEB), good multilingual variants available, reasonable cost/latency for batch embedding | Fine-tuning a domain-specific embedder on (question, resolved-answer) pairs once enough labeled data exists — planned as a Phase 2 upgrade (§8.4), not a day-1 requirement |
| Vector store (demo scale) | **pgvector on Postgres** (same DB as metadata) | One system to operate, transactional consistency with metadata, HNSW index support is now solid, trivially good enough for ≤ a few million vectors | Standalone vector DB from day one — unnecessary operational overhead at demo/early scale |
| Vector store (production scale) | **Dedicated ANN store** — Milvus, Qdrant, or Vespa (self-hosted) or Pinecone/managed alternative | Horizontal sharding, purpose-built ANN (HNSW/IVF-PQ), tunable recall/latency, supports filtered search at scale, better ingestion throughput for streaming updates | Elasticsearch/OpenSearch with `k-NN` plugin — viable if the team already runs ES for BM25 (see hybrid search below) and wants one system; trade-off is ANN recall/latency tends to lag purpose-built vector DBs at very large scale |
| Sparse/lexical search | BM25 via OpenSearch/Elasticsearch (or `pgvector` + `tsvector` at small scale) | Exact-match strength for error codes, SKU/product names, account numbers — vector search alone is weak here, and support queries are full of exact identifiers | — |
| Hybrid combination | Reciprocal Rank Fusion (RRF) of BM25 + vector results, then rerank | Simple, robust, no learned fusion weights needed to get strong gains | Learned sparse-dense fusion (e.g. a small logistic regression over both scores) — worth adding once enough click/feedback data exists to train it |
| Reranking | Cross-encoder reranker (e.g. `bge-reranker` or Cohere Rerank) on top-30 → top-5 | Bi-encoder retrieval is fast but imprecise on subtle relevance; cross-encoders meaningfully improve precision at low added latency (rerank set is small) | Skip reranking to save latency — acceptable fallback under tight latency SLAs, at a groundedness-quality cost |

### 5.3 Metadata filtering

Every retrieval call combines vector/BM25 search with structured filters from the labels generated in §4.2 step 7: `product_area`, `language`, `intent`, `resolution_status = resolved`, `time_range` (recency-weighted, since policies/pricing change — a 3-year-old renewal-policy thread may be stale), `customer_tier`/`plan` if available. This is what keeps retrieval precise instead of "semantically similar but wrong division/product."

### 5.4 Scaling retrieval to billions of messages

This is the crux of requirement #2. Concretely:

1. **Index only what's worth indexing.** Not every raw message needs a standalone vector: (a) dedup near-identical messages before embedding (auto-replies, "thanks!", boilerplate) — the observed dataset already shows this pattern; (b) prioritize **resolved, high-signal turns** and **KB articles** for the primary index; keep a secondary, cheaper-to-query archive index for the long tail. This alone can cut effective index size by an order of magnitude.
2. **Sharding.** Partition the vector index by `product_area` / `language` / time-bucket. Most queries only need to search 1-2 shards (routed via the metadata filter), turning an O(N) similarity search into O(N/shards).
3. **ANN over exact search**, tuned recall/latency (HNSW `ef_search` or IVF-PQ `nprobe`) — accept ~95-98% recall for 10-50x speedup, which is the right trade-off since the reranker + guardrail layer downstream compensates for the occasional missed top result.
4. **Vector compression** (product quantization / scalar quantization, e.g. Milvus IVF-PQ or OpenAI's Matryoshka-style truncatable embeddings) to keep billions of vectors affordable in RAM/SSD.
5. **Tiered storage.** Hot (last N months, frequently queried products) in memory-backed ANN indices; warm/cold (older, rarely-queried threads) in cheaper disk-backed indices or object storage, only rehydrated on explicit deep-search requests or offline distillation jobs.
6. **Two-stage retrieval by design, not just as an optimization.** Stage 1 hits Tier-2 KB (small: thousands-to-low-millions of curated docs, cheap and fast) first. Only if KB confidence is low does Stage 2 fall back to the much larger Tier-1 episodic index. This means the expensive, huge index is on the **cold path**, not the hot path, for the majority of repeat questions — which is realistic, since support queries follow a long-tail/Zipfian distribution where a small KB covers most volume.
7. **Incremental indexing**, not full rebuilds: new/updated vectors are upserted into the live index (all three candidate vector DBs support this); full re-embedding is only needed when the embedding model itself is upgraded (§8.4), which is an infrequent, versioned, blue/green index rebuild.
8. **Caching.** Query-embedding cache and a semantic cache of (normalized-query → last validated response) for frequently repeated questions (very common in support — "how do I cancel," "reset my password") avoids full pipeline execution entirely for a meaningful fraction of traffic.

---

## 6. Response Generation

### 6.1 Pipeline

1. **Query understanding.** From the input conversation: extract/resolve the customer's current intent (may differ from the thread's original subject as it evolves — visible in the sample data, e.g. a renewal thread drifting into a language-support question), rewrite as a standalone retrieval query (handles pronouns/context — "can you check for us" needs the preceding context to be a retrievable query), extract entities (product, error code, account reference) for metadata filtering. Implemented as a small/fast LLM call (or fine-tuned classifier + extractor) — this step should be cheap, it's on the hot path for every request.
2. **Retrieval** (§5): hybrid search against Tier 2 KB first, Tier 1 episodic as fallback/supplement, filtered by extracted metadata.
3. **Rerank** top candidates with a cross-encoder.
4. **Context assembly**: select top KB article(s) (primary evidence) + top 2-4 episodic exemplars (for phrasing/tone) + conversation history (recent turns, token-budgeted). Apply "small-to-big" expansion: rerank on chunks, but include full parent turn/thread when it fits budget, since generation needs surrounding context to phrase naturally.
5. **Few-shot exemplar selection**: from Tier 1, pick exemplars that match on *both* semantic similarity **and** successful resolution outcome (`resolution_status=resolved`, positive/no negative CSAT) — bad past answers must not be used as style exemplars just because they're topically similar.
6. **Prompt construction** (§6.2).
7. **Generation** with a strong instruction-following LLM, required to emit **inline citation markers** referencing which retrieved source (KB article ID or thread ID) backs each factual claim.
8. **Guardrail validation** (§7) — pass/regenerate/fallback/escalate.
9. Return validated response (+ metadata: sources cited, confidence score, guardrail verdict) to the calling application (agent-assist draft, or direct customer-facing send, depending on deployment mode — see §9.5).

### 6.2 Prompt construction

Structured, not a single blob of prose:

```
SYSTEM:
You are a customer support assistant for {product}. Answer ONLY using the
provided KNOWLEDGE and EXAMPLES. If the knowledge does not cover the
customer's question, say so and do not guess. Every factual claim must
include a citation tag like [KB:123] or [THREAD:abc#msg2] referencing the
source it came from. Match the tone/style shown in EXAMPLES.

KNOWLEDGE (Tier 2 — authoritative):
[KB:123] <title> — <canonical answer text> (support_count=42, last_reviewed=...)
[KB:456] ...

EXAMPLES (Tier 1 — precedent, for tone/phrasing only, not sole factual source):
[THREAD:abc#msg2] Customer: "..." -> Agent: "..." (resolved=true)
...

CONVERSATION SO FAR:
{recent turns, PII-redacted, oldest->newest, token-budgeted}

TASK:
Draft the next agent response. Cite sources. If uncertain or the request is
outside the provided knowledge (e.g. account-specific actions you cannot
verify), say so explicitly and route to a human rather than guessing.
```

Key choices baked into this template:
- **Explicit separation of authoritative vs. precedent evidence** in the prompt itself — this is a groundedness lever, not just a UX nicety, because it changes what the model treats as ground truth vs. style reference.
- **Mandatory inline citations** — this is what makes the guardrail's attribution check (§7.2) tractable; uncited claims are auto-flagged.
- **Explicit permission (instruction) to abstain** — models over-answer by default; instructing (and later fine-tuning, §8.4) the model to say "I don't have enough information, escalating to a specialist" is a core groundedness control, not an edge case.
- **Token budgeting**: retrieved context + history are trimmed by relevance-ranked priority (KB > best exemplar > conversation history > additional exemplars) to fit the model's context window with headroom for the response — this is what makes the design work even as the *dataset* scales to billions of messages while the *context window* stays fixed at a few hundred K tokens at most.

### 6.3 Tone/style grounding

Beyond content correctness, responses must sound like the brand's support team. Approach:
- Maintain a **style profile** per brand/team derived offline from a sample of well-rated agent responses (formality level, greeting/sign-off conventions, use of bullet points, average length) — essentially a lightweight style card injected into the system prompt, refreshed periodically as team norms evolve.
- Few-shot exemplars (§6.1 step 5) are the primary style-grounding mechanism in-context; the style card is a secondary, more stable signal.
- Longer-term, tone consistency improves further via SFT fine-tuning on approved responses (§8.4), which bakes style in rather than relying purely on in-context steering.

---

## 7. Validation / Guardrail Layer (Deep Dive)

This is the layer that makes the difference between "a chatbot" and "a system trustworthy enough to represent a company." It is implemented as a **pipeline of independent checks**, each cheap-to-expensive ordered so we fail fast on cheap checks before paying for expensive ones.

```mermaid
flowchart LR
    G0[Generated response<br/>+ citations] --> G1[1. Structural checks]
    G1 -->|fail| X1[Reject -> regenerate]
    G1 -->|pass| G2[2. Policy / safety / PII scan]
    G2 -->|fail| X2[Reject -> template fallback<br/>or escalate]
    G2 -->|pass| G3[3. Citation / attribution check]
    G3 -->|unsupported claim| X3[Strip claim or<br/>regenerate w/ feedback]
    G3 -->|pass| G4[4. NLI / entailment verification]
    G4 -->|contradicted/not entailed| X4[Reject -> regenerate<br/>w/ correction hint]
    G4 -->|pass| G5[5. Retrieval-overlap /<br/>groundedness score]
    G5 -->|below threshold| X5[Low-confidence path]
    G5 -->|pass| G6[6. Hallucination /<br/>self-consistency check]
    G6 -->|fail| X6[Reject -> regenerate]
    G6 -->|pass| G7[7. Confidence aggregation<br/>+ risk scoring]
    G7 -->|high confidence, low risk| OK[Auto-send / auto-suggest]
    G7 -->|medium| REVIEW[Agent-review-required draft]
    G7 -->|low or high-risk topic| ESC[Human-in-the-loop escalation]
```

### 7.1 Structural checks (cheap, deterministic, milliseconds)
- Response is non-empty, within length bounds, well-formed (no leaked prompt/system text, no broken markdown).
- Every citation tag `[KB:x]`/`[THREAD:x]` references an ID that was actually in the retrieved context passed to the model (catches the model inventing citation IDs — a subtle but real hallucination mode).
- Language matches the conversation's detected language.

### 7.2 Policy / safety / PII scan
- No PII leakage: the response shouldn't surface another customer's data pulled in via a retrieved exemplar (real risk if exemplar text wasn't fully redacted). Run the same PII detector from ingestion (§4.2.4) on the *output*.
- Safety classifier (toxicity, legal-risk phrases like guaranteeing refunds/outcomes the company can't commit to, medical/legal-advice red flags) — small fine-tuned classifier or moderation API.
- Business-policy rules engine: hard-coded constraints that must never be violated regardless of what the LLM/RAG produced (e.g. "never confirm a refund amount without a human," "never share internal escalation contacts") — deterministic allow/deny lists, because some guarantees should not depend on a probabilistic model at all.

### 7.3 Citation / attribution check
For each sentence containing a citation tag, verify the cited source chunk's text actually appears in the context that was fed to the model (not swapped/hallucinated post-hoc) — a fast string/embedding-similarity check between the claim sentence and the cited source. Sentences making factual claims **without** a citation tag are flagged as unsupported and either (a) stripped if non-essential, or (b) trigger a full regeneration with an explicit prompt correction ("the following claim needs a citation or must be removed: ...").

### 7.4 NLI / entailment verification (the core groundedness check)
For each cited (claim, source) pair, run a Natural Language Inference model (e.g. a fine-tuned DeBERTa-NLI model, or an LLM-as-judge prompted specifically for entailment) to classify: **entailment** (source supports the claim), **contradiction** (source explicitly disagrees — e.g. model says "yes we support that" but the KB article says "not supported"), or **neutral** (source doesn't actually address the claim, i.e. a citation that doesn't back what it's attached to). Contradictions are always rejected/regenerated; too many neutral verdicts drag the confidence score down (§7.6).

- Why a dedicated NLI model *and not just re-asking the same LLM "is this true?"*: self-verification by the same model exhibits correlated failure modes (if it hallucinated the claim, it will often also confidently "verify" it). An independently-trained, smaller, cheaper NLI model — or at minimum a *different* LLM — provides a more decorrelated check. This is the standard "judge diversity" mitigation for LLM self-evaluation bias.

### 7.5 Retrieval-overlap / groundedness scoring
A complementary, cheaper-to-compute signal alongside NLI: lexical/semantic overlap between the generated response and the union of retrieved context (e.g. ROUGE/BERTScore-style overlap, or fraction of response n-grams traceable to source text). Low overlap with high claim-density is a strong hallucination signal even before running the heavier NLI pass — used as an early-exit cheap filter, with NLI reserved for borderline cases to control cost.

### 7.6 Hallucination detection / self-consistency
For higher-stakes responses (flagged by the risk classifier in §7.2, or randomly sampled for calibration), generate 2-3 response candidates (different sampling seeds or a paraphrase-and-regenerate pass) and check factual consistency across them — claims that appear in one sample but not others are lower-confidence and flagged (a lightweight version of SelfCheckGPT-style consistency checking). This is deliberately not run on every request (cost), only on the subset the cheaper checks (§7.3-7.5) flag as borderline.

### 7.7 Confidence aggregation & routing
Combine: citation coverage, NLI entailment rate, overlap score, retrieval score of top source, self-consistency (if run), and a topic-risk weight (billing/legal/security topics get a higher bar) into a single confidence score. Three-way routing:
- **High confidence, low risk** → auto-send (fully autonomous mode) or auto-suggest-with-one-click-approve (agent-assist mode), depending on deployment posture (§9.5).
- **Medium confidence** → present as a draft with source citations visible to a human agent, who edits/approves before sending — this state is also the richest source of training signal for continuous learning (§8.1).
- **Low confidence, contradiction detected, or high-risk topic** → escalate to human-in-the-loop queue with the full retrieval context attached (so the human isn't starting from scratch); the AI does not send anything in this case, or sends only a scoped acknowledgment ("A specialist will follow up shortly") if operating in autonomous mode.

### 7.8 What happens on failure — concretely
- **1st failure**: automatic regeneration with the specific failure reason injected into the prompt ("your previous draft claimed X citing [KB:12], but that source says Y — correct this"). This targeted-feedback regeneration (vs. blind retry) meaningfully improves pass rates on retry.
- **2nd failure**: fall back to a safe templated response ("Thanks for reaching out — a specialist will follow up shortly with details on X") plus escalation, rather than looping indefinitely.
- All failures (and their specific failure category) are logged and feed the eval harness (§8.2) and drift monitors (§8.5) — a spike in a particular failure type is an operational signal, not just a per-request nuisance.

### 7.9 Audit trail
Every response, whether auto-sent, human-approved, or escalated, is logged with: full retrieved context, prompt version, model version, all guardrail stage verdicts and scores, final human edit (if any), and downstream outcome (customer reply sentiment, ticket closed/reopened). This audit trail is the backbone of §8 (continuous learning) and is also what makes the system defensible/debuggable to stakeholders and compliance.

---

## 8. Continuous Learning Loop

### 8.1 Feedback capture
Multiple signal sources, in decreasing order of density but also decreasing reliability:
- **Explicit CSAT** (already present in the sample data as embedded feedback-link scores) — sparse but high-value ground truth.
- **Agent edits on medium-confidence drafts** (§7.7) — the richest, densest signal: a diff between AI draft and human-sent version is a natural preference pair (draft = "rejected," edited version = "chosen") usable directly for preference tuning (§8.4).
- **Escalation rate & outcome** — did the human-handled resolution differ substantively from what the AI would have said; did escalated tickets eventually resolve the same way (meaning the AI was overly cautious) or differently (meaning the escalation was warranted).
- **Implicit conversation signal** — did the customer's next message indicate satisfaction, confusion, or repeat the same question (a proxy for "the answer didn't actually help").

### 8.2 Evaluation harness
- **Golden set**: a curated, human-verified set of (conversation, ideal response) pairs, stratified across intents/product areas/difficulty, refreshed quarterly and whenever a new recurring issue type emerges. Small at first (can bootstrap directly from the 251-thread sample by having a human pick/edit ~50-100 representative resolved threads), grows over time.
- **LLM-as-judge** for scalable, cheap-ish scoring (correctness vs. golden answer, groundedness, tone) on every candidate model/prompt/index version — run against the full golden set on every meaningful change (new prompt, new model version, reranker swap, KB update) as a regression gate before rollout.
- **Human review sample**: a statistically sized random sample of live traffic (plus all escalations and all guardrail failures) reviewed weekly by a QA person/team — LLM-judge agreement with human review is itself tracked to catch judge drift/bias.
- **Offline replay**: because every response's full context is logged (§7.9), we can replay historical conversations through a new candidate pipeline version and diff outputs before ever exposing it to real traffic — a form of shadow deployment.

### 8.3 Incremental (re-)indexing
- **Streaming upserts** for new tickets: embed + index within minutes of ticket resolution (or even mid-conversation, for very active threads), so the knowledge base reflects the world within the SLA the business needs, not a nightly-batch delay.
- **Distillation is batch/periodic** (e.g. weekly): re-cluster recently resolved threads, identify (a) genuinely new topics needing a new KB article, (b) drift in an existing topic's correct answer (e.g. a policy changed) needing a KB article update, (c) contradictions between new resolutions and existing KB entries — surfaced to a human reviewer or an LLM-assisted diff-and-merge step before promotion to "approved" KB status.
- **Full re-embedding** only on embedding-model version upgrades — run as a blue/green index build (new index built fully in parallel, validated against the eval harness, then atomically swapped) so there's no online-path disruption or version-skew between old and new vectors.

### 8.4 Distillation / fine-tuning cadence
This is where "the engine gets better as the dataset grows" becomes concrete, in increasing order of sophistication and infrequency:

1. **Prompt/context iteration** (continuous, low cost): improve retrieval filters, few-shot selection heuristics, prompt templates based on eval harness + failure-category logs. This is the fastest feedback loop and should absorb most learning early on.
2. **KB distillation refresh** (weekly/monthly, §8.3): the primary way factual quality improves — more resolved threads → better-supported, more complete, more current KB articles.
3. **Domain embedding model fine-tuning** (quarterly, once enough data exists — realistically once volume is in the hundreds-of-thousands of labeled query→resolution pairs): contrastive fine-tuning (e.g. using resolved (question, correct-answer-chunk) pairs as positives and topically-similar-but-wrong chunks as hard negatives) to sharpen retrieval specifically for this support domain's vocabulary/jargon.
4. **Reranker fine-tuning** (quarterly): using click/approval signal (which retrieved chunk actually ended up cited in an approved response) as training labels — cheaper to retrain than the base embedder and often yields outsized precision gains.
5. **Generator SFT fine-tuning** (monthly/quarterly, once there's a meaningful volume of human-approved-with-edits responses): fine-tune (or LoRA-adapt) the generation model on (context, approved-response) pairs — bakes in tone/style/domain conventions more durably than pure in-context steering, and typically shortens/simplifies the required prompt over time.
6. **Preference tuning (DPO/RLHF-style)** (least frequent, highest lift once mature): use agent-edit diffs (§8.1) as (rejected=draft, chosen=edited) preference pairs to directly optimize for "what humans actually change," which captures subtle quality signal that SFT on approved-only data misses.

At every stage: **the eval harness (§8.2) gates promotion** — no new model/index/prompt version goes live without beating the current production version on the golden set and passing a shadow-traffic comparison; this is what prevents "continuous learning" from silently degrading quality.

### 8.5 Drift monitoring
- **Topic drift**: distribution of intents/product areas over time (new product launch → new question types the KB doesn't cover yet) — triggers prioritized distillation.
- **Retrieval quality decay**: track top-1/top-5 retrieval hit rate against the golden set over time; degradation signals stale embeddings or an index needing a refresh/rebuild.
- **Guardrail failure-rate trends**: a rising rejection/escalation rate for a specific topic is an early warning of a KB gap or a policy change that hasn't propagated into the knowledge base yet.
- **Model/data drift dashboards**: standard production-ML monitoring (input distribution shift, confidence-score distribution shift, CSAT trend) feeding on-call alerts, not just quarterly review.

---

## 9. Scalability, Cost, Latency — Trade-offs

### 9.1 Latency budget (target: interactive agent-assist, ~2-5s end-to-end; autonomous customer-facing can tolerate more)

| Stage | Target latency | Lever if over budget |
|---|---|---|
| Query understanding | ~100-300ms | Use a small/distilled model, not a frontier LLM |
| Hybrid retrieval + filter | ~50-150ms | Sharding, ANN tuning, KB-first cascade (§5.4.6) |
| Rerank | ~50-150ms | Smaller cross-encoder, smaller candidate set |
| Generation | ~1-3s | Streaming output to UI, smaller model for low-risk/simple intents, prompt-length reduction |
| Guardrail checks | ~200-800ms | Parallelize independent checks (7.1-7.3 can run concurrently); reserve expensive checks (self-consistency, 7.6) for flagged/sampled cases only |
| **Total** | **~2-4.5s** | Semantic cache (§5.4.8) short-circuits the whole pipeline for repeat questions |

### 9.2 Cost levers
- **Model tiering**: small/cheap models for query understanding, intent classification, cheap guardrail checks; a mid/frontier model only for the final generation and the NLI/judge step. Most of the pipeline's calls should be to small, cheap, often self-hosted models — the frontier LLM call is one step among many, not the whole system.
- **Caching**: semantic response cache for repeat questions (support traffic is highly repetitive — long-tail-but-Zipfian), embedding cache to avoid re-embedding identical/near-identical queries.
- **Batch embedding** for ingestion (throughput-optimized, not latency-optimized) vs. real-time embedding only for the live query.
- **KB-first cascade** (§5.4.6): most traffic resolved from a small, cheap-to-query KB index; the large episodic index is the expensive fallback path, not the default.
- **Selective heavy guardrails**: run cheap checks (7.1-7.3, 7.5) on 100% of traffic; reserve expensive checks (7.6 self-consistency, deep human sampling) for flagged/high-risk/low-confidence cases (§7.6).

### 9.3 Storage/retention trade-offs
- PII-bearing raw data retention should follow the strictest applicable regulation (GDPR/CCPA-style deletion-on-request) — architecturally this means customer-level deletion must cascade: raw lake record, cleaned chunks, embeddings derived from those chunks, and any KB article whose provenance depended solely on that customer's data (rare, but must be traceable via the `provenance`/`source thread IDs` fields from §5.1). This is a strong argument for keeping chunk-to-source provenance metadata even after chunks are embedded, rather than treating vectors as opaque/anonymous.
- Tiered storage (hot/warm/cold, §5.4.5) trades a small amount of tail latency on rarely-accessed historical data for large savings on the bulk of infrastructure cost at billions-of-messages scale.

### 9.4 Consistency/freshness trade-off
Streaming incremental indexing (§8.3) means the online path may occasionally read a slightly stale KB relative to the very latest resolved ticket — acceptable, since support-knowledge freshness needs are measured in minutes/hours, not milliseconds, and the alternative (synchronous index update in the critical path) would hurt latency for no real benefit.

### 9.5 Deployment posture trade-off
Two viable rollout modes, and the guardrail confidence routing (§7.7) is what makes it safe to run either:
- **Agent-assist mode** (recommended starting posture): AI drafts, human always approves/edits before sending. Lower risk, faster to ship, and the approve/edit signal directly fuels §8.4 fine-tuning — effectively the system "earns" autonomy over time using its own audit trail as evidence.
- **Autonomous mode** (graduated, per-intent): only enabled for intent categories that have sustained high confidence scores and low edit rates over a statistically meaningful period in agent-assist mode; still gated by the same guardrail layer and escalation path.

---

## 10. Technology Choices Summary

| Component | Recommended | Justification | Alternatives |
|---|---|---|---|
| Orchestration | LangGraph / a custom typed pipeline (not a black-box agent framework) | Explicit, debuggable control flow matters more than framework convenience for a guardrail-critical system | LlamaIndex, Haystack — fine if the team already has expertise there |
| Embedding model | `bge-large-en-v1.5` (self-hosted) or `text-embedding-3-large` (API) → later, fine-tuned in-domain model | Strong MTEB scores; self-hosted option avoids per-call API cost/latency/data-residency concerns at scale | Cohere embed, `e5-mistral-7b-instruct` for higher quality at higher cost |
| Vector store (demo) | pgvector | Minimal ops overhead, colocated with metadata | — |
| Vector store (prod) | Milvus or Qdrant (self-hosted) | Purpose-built ANN at scale, filtered search, active OSS ecosystem | Pinecone/managed if the team prefers not to operate infra; Vespa if hybrid dense+sparse+ML-ranking in one system is valued |
| Lexical search | OpenSearch/Elasticsearch | Mature BM25 + filtering + aggregations for metadata-heavy queries and dashboards | Typesense/Meilisearch for simpler ops at smaller scale |
| Reranker | `bge-reranker-large` (self-hosted) or Cohere Rerank (API) | Meaningful precision lift for modest latency cost | Skip if latency-critical and accept lower precision |
| Generation LLM | A frontier instruction-following model (e.g. GPT-4/5-class or Claude-class) initially; move to a fine-tuned mid-size open model (e.g. Llama/Qwen-class) once enough SFT data exists | Best zero/few-shot quality and instruction-following (incl. citation discipline) to start; fine-tuned smaller model reduces cost/latency once distillation data (§8.4) exists | Fully open-source from day one if data-residency/cost dominates over initial quality |
| NLI/entailment | Fine-tuned DeBERTa-v3-NLI (self-hosted, cheap, fast) | Purpose-built, fast, decorrelated from the generator (§7.4 rationale) | A second, different LLM prompted for entailment if a dedicated NLI model underperforms on domain jargon |
| PII detection | Microsoft Presidio (self-hosted) | OSS, extensible recognizers, good default coverage | AWS Comprehend PII / GCP DLP if already on that cloud |
| Streaming/ingestion | Kafka (or cloud-managed equivalent) | Standard, scalable backbone for the streaming ingestion path at production scale | Simple queue (SQS) + batch jobs sufficient at smaller scale |
| Feature/metadata store | Postgres | Transactional, mature, sufficient at nearly any scale for structured metadata with proper indexing/partitioning | A dedicated feature store (Feast) if ML feature reuse across many models becomes a bottleneck |
| Eval/experiment tracking | MLflow or Weights & Biases | Versioning of prompts/models/index versions tied to eval results, needed for the promotion-gating in §8.4/8.5 | Custom-built if requirements are simple enough |

---

## 11. Key Risks & Mitigations

| Risk | Mitigation |
|---|---|
| **Hallucinated or contradicted answers reach a customer** | Multi-stage guardrail (§7) with NLI entailment + citation verification as hard gates; agent-assist-first rollout so a human is always the last check until confidence is earned per-intent |
| **PII leakage** (via training data, retrieved exemplars, or model output) | Redaction at ingestion (§4.2.4) *and* a second PII scan on generated output (§7.2); raw PII store access-controlled and separate from the operational store |
| **KB goes stale as policies/products change** (old renewal-policy thread cited as current truth) | Recency weighting in retrieval scoring (§5.3); KB articles carry `last_reviewed` and are periodically re-validated during distillation refresh (§8.3); NLI contradiction detection (§7.4) catches when a new thread's resolution conflicts with an old KB article, flagging it for review rather than silently trusting either |
| **Feedback loop reinforces bad patterns** (bad historical agent responses get treated as "precedent") | Exemplar selection filters on resolution outcome/CSAT, not just topical similarity (§6.1); distillation clustering weights by outcome quality, not just frequency; human review gate before any candidate KB article is "approved" (§6/§8.3) |
| **Retrieval degrades silently as data scales** (more data ≠ automatically better retrieval; near-duplicate noise can hurt precision) | Dedup at ingestion (§4.2.5); recall/precision tracked continuously via the golden-set eval harness (§8.2), not assumed to just improve with volume |
| **LLM self-evaluation bias** (model marks its own hallucinations as valid) | Decorrelated verification: dedicated NLI model or a different LLM for judging (§7.4); human sampling to calibrate judge agreement (§8.2) |
| **Cost/latency blowup at scale** | Model tiering, KB-first cascade, semantic caching, selective heavy-guardrail invocation (§9.2) |
| **Cold start** (demo-scale 251 threads is too little data for meaningful distillation/fine-tuning) | Lean harder on Tier-1 episodic retrieval + strong prompting + a frontier off-the-shelf LLM initially; explicitly gate fine-tuning stages (§8.4 items 3-6) behind minimum data-volume thresholds rather than attempting them prematurely; human-in-the-loop rate will naturally be higher early on, which is expected and by design, not a failure state |
| **Vendor/model lock-in** | Abstract the generation/embedding/rerank calls behind internal interfaces (not tied to one provider's SDK), keep prompt templates and evaluation harness provider-agnostic so swapping models is a config change validated by the existing eval gate, not a rewrite |
| **Compliance/deletion requests** | Provenance tracking from raw record → chunk → embedding → KB article (§9.3) makes cascading deletion tractable instead of "vectors are an unauditable black box" |

---

## 12. Phased Rollout

1. **Phase 0 (demo/prototype, current dataset scale)**: Postgres + pgvector, batch ingestion script, frontier LLM for generation, basic guardrails (7.1-7.5, skip 7.6 self-consistency), agent-assist only, manually curated seed KB (a human distills the first ~20-30 KB articles from the 251-thread sample to bootstrap Tier 2 rather than waiting for automated distillation to have enough volume). Goal: validate the pipeline shape and guardrail effectiveness end-to-end on real (if small) data.
2. **Phase 1 (production pilot, single product line)**: streaming ingestion, dedicated vector store, automated distillation pipeline with human review, full guardrail stack including self-consistency sampling, eval harness with a real golden set, still agent-assist-only.
3. **Phase 2 (scale-out)**: sharded/multi-tenant vector index, domain-fine-tuned embedder/reranker, SFT-fine-tuned generator, per-intent graduation to autonomous mode based on sustained confidence/edit-rate metrics, full drift monitoring in production.
4. **Phase 3 (maturity)**: preference-tuning loop from agent edits, cross-product/cross-language KB, cost optimization via model distillation into smaller in-house models for the highest-volume intents.

---

## Appendix A: Core Interfaces (illustrative, language-agnostic)

```
POST /v1/support-response
Request:
{
  "conversation": [ {role, sender, timestamp, subject, body}, ... ],
  "metadata": { "customer_id": "...", "product": "...", "language": "en" },
  "mode": "assist" | "autonomous"
}

Response:
{
  "draft": "string",
  "citations": [ {"type": "kb"|"thread", "id": "...", "excerpt": "..."} ],
  "confidence": 0.0-1.0,
  "guardrail_verdict": "pass" | "escalated" | "fallback",
  "guardrail_detail": { "citation_coverage": ..., "nli_pass_rate": ..., "overlap_score": ... },
  "escalation_reason": "string|null"
}
```

## Appendix B: Golden-set eval record (illustrative)

```
{
  "conversation_id": "...",
  "ideal_response_summary": "...",
  "must_cite": ["KB:..."],
  "must_not_claim": ["specific refund amounts without human approval"],
  "category": "billing|technical|renewal|...",
  "difficulty": "easy|medium|hard|adversarial"
}
```


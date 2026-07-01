/** A single turn in the conversation the client sends to /api/generate. */
export interface Message {
  role: "customer" | "agent";
  text: string;
}

/**
 * A "turn" document: one customer question paired with the agent's answer,
 * distilled from a historical thread. This is the unit we embed and retrieve —
 * it captures the "when a customer asked X, support said Y" semantic pair.
 */
export interface TurnDoc {
  /** Stable source id, e.g. "T3#m2" (thread index + message index). */
  id: string;
  threadId: string;
  subject: string;
  question: string;
  answer: string;
}

/** A TurnDoc plus its embedding, as persisted in data/index.json. */
export interface IndexedTurn extends TurnDoc {
  embedding: number[];
}

/** Metadata written alongside the index for provenance/debuggability. */
export interface IndexFile {
  version: number;
  embeddingModel: string;
  embeddingDimensions: number;
  builtAt: string;
  turns: IndexedTurn[];
}

/** A retrieved source surfaced to the model and cited as [S1], [S2], ... */
export interface RetrievedSource {
  /** 1-based citation label the model uses: [S1], [S2], ... */
  label: string;
  id: string;
  threadId: string;
  subject: string;
  question: string;
  answer: string;
  score: number;
}

/** Outcome of the validation gate. */
export interface Verdict {
  /** Whether the draft passed and is safe to present. */
  passed: boolean;
  action: "accepted" | "regenerated" | "fallback";
  /** Deterministic checks. */
  deterministic: {
    nonEmpty: boolean;
    citationsValid: boolean;
    /** cosine(draft, retrieved evidence). */
    groundednessScore: number;
    groundednessPass: boolean;
    invalidCitations: string[];
  };
  /** Independent LLM-as-judge check. */
  judge: {
    grounded: boolean;
    unsupportedClaims: string[];
    reasoning: string;
  };
}

/** Server-sent event payloads streamed to the frontend. */
export type StreamEvent =
  | { type: "status"; stage: "retrieving" | "generating" | "validating" | "regenerating"; attempt?: number }
  | { type: "sources"; sources: RetrievedSource[] }
  | { type: "token"; text: string }
  | { type: "reset" } // clear the current draft (used before a regeneration)
  | { type: "verdict"; verdict: Verdict; finalText: string }
  | { type: "error"; message: string }
  | { type: "done" };
